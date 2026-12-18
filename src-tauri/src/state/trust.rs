//! Serialize rule changes with publication and invalidate old native grants before returning.
use super::AppState;
use crate::{
    error::{AppError, Result},
    model::Repository,
};

impl AppState {
    pub(crate) fn repository_for_request(
        &self,
        id: &str,
        request_id: &str,
        requires_trust: bool,
    ) -> Result<Repository> {
        let repo = self.repository(id)?;
        self.git
            .bind_repository_request(&repo, request_id, requires_trust)?;
        self.git.check_request(request_id)?;
        Ok(repo)
    }

    pub fn trust(&self, repo_id: &str, trusted: bool) -> Result<()> {
        self.set_repository_trust(
            repo_id,
            if trusted {
                crate::model::RepositoryTrustDecision::Allow
            } else {
                crate::model::RepositoryTrustDecision::Deny
            },
        )
        .map(|_| ())
    }

    fn refresh_native_trust(&self) {
        let mut records = self.repositories.lock().unwrap();
        let mut repositories = self.git.native_repositories();
        for repo in records.values() {
            if !repositories.iter().any(|entry| entry.id == repo.id) {
                repositories.push(repo.clone());
            }
        }
        for mut repo in repositories {
            let unchanged_identity = self.git.validate_native_repository_identity(&repo).is_ok();
            repo.trusted = unchanged_identity && self.trust_rules.decision(&repo).0;
            let identity = crate::authority::RepositoryIdentity::capture(&repo)
                .ok()
                .map(|value| value.0);
            if identity.is_none() {
                repo.trusted = false;
            }
            self.git
                .publish_native_repository(&repo, if unchanged_identity { identity } else { None });
            if let Some(record) = records.get_mut(&repo.id) {
                record.trusted = repo.trusted;
            }
        }
    }

    pub fn get_trust_state(&self, repo_id: Option<&str>) -> Result<crate::model::NativeTrustState> {
        let mut repositories = Vec::new();
        for repo in self.repositories.lock().unwrap().values() {
            if repo_id.is_some_and(|id| id != repo.id) {
                continue;
            }
            let (trusted, source, rule_path) = self.trust_rules.decision(repo);
            let trusted = trusted
                && repo.trusted
                && self.git.validate_native_repository_identity(repo).is_ok();
            repositories.push(crate::model::RepositoryTrust {
                repo_id: repo.id.clone(),
                path: repo.path.clone(),
                trusted,
                source: source.into(),
                rule_path,
                epoch: self.git.native_epoch(&repo.id),
            });
        }
        if repo_id.is_some() && repositories.is_empty() {
            return Err(AppError::new("REPOSITORY", "Repository is not open."));
        }
        repositories.sort_by(|a, b| a.repo_id.cmp(&b.repo_id));
        Ok(self.trust_rules.snapshot(repositories))
    }

    pub fn set_repository_trust(
        &self,
        repo_id: &str,
        decision: crate::model::RepositoryTrustDecision,
    ) -> Result<crate::model::NativeTrustState> {
        let _change = self.trust_changes.lock().unwrap();
        let repo = self.repository(repo_id)?;
        self.git.validate_native_repository_identity(&repo)?;
        let identity = crate::authority::RepositoryIdentity::capture(&repo)?.0;
        let _pins = identity.validate(&repo)?;
        self.trust_rules.repository_rule(&repo, decision)?;
        self.refresh_native_trust();
        // trusted 仅保留旧版兼容镜像；原生规则文件一旦存在就不再二次迁移。
        {
            let mut persisted = self.persisted.lock().unwrap();
            persisted.trusted.retain(|path| path != &repo.path);
            if decision == crate::model::RepositoryTrustDecision::Allow {
                persisted.trusted.push(repo.path.clone());
            }
        }
        self.persist()?;
        self.get_trust_state(None)
    }

    pub fn set_directory_trust(
        &self,
        path: &str,
        trusted: bool,
    ) -> Result<crate::model::NativeTrustState> {
        let _change = self.trust_changes.lock().unwrap();
        self.trust_rules.directory_rule(path, trusted)?;
        self.refresh_native_trust();
        self.get_trust_state(None)
    }
}
