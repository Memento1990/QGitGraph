//! Native identity, trust and epoch checks. Never accept a renderer-supplied grant.
use super::{cancelled_error, scheduler::valid_request, GitService};
use crate::{
    error::{AppError, Result},
    model::Repository,
};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
struct NativeRepository {
    repo: Repository,
    epoch: u64,
    identity: Option<crate::authority::RepositoryIdentity>,
}

#[derive(Clone)]
struct RequestBinding {
    repository: NativeRepository,
    token: CancellationToken,
    requires_trust: bool,
}

#[derive(Default)]
pub(super) struct NativeAuthorization {
    required: bool,
    sequence: u64,
    repositories: HashMap<String, NativeRepository>,
    bindings: HashMap<String, RequestBinding>,
    trust_policy: Option<Arc<crate::trust::TrustService>>,
}

impl NativeAuthorization {
    pub(super) fn release(&mut self, request_id: &str) {
        self.bindings.remove(request_id);
    }
}

impl GitService {
    pub(super) fn nested_probe_service(&self, request_id: &str) -> Result<GitService> {
        self.check_request(request_id)?;
        let mut service = self.clone();
        service.authorization = Arc::new(Mutex::new(NativeAuthorization::default()));
        service.parent_authorization = Some(Arc::new((self.clone(), request_id.to_owned())));
        Ok(service)
    }

    pub(super) fn nested_read_service(
        &self,
        repo: &Repository,
        request_id: &str,
    ) -> Result<GitService> {
        let service = self.nested_probe_service(request_id)?;
        service.require_native_authorization();
        let identity = crate::authority::RepositoryIdentity::capture(repo)?.0;
        service.publish_native_repository(repo, Some(identity));
        service.bind_repository_request(repo, request_id, false)?;
        Ok(service)
    }

    pub(crate) fn require_native_authorization(&self) {
        self.authorization.lock().unwrap().required = true;
    }

    pub(crate) fn set_trust_policy(&self, policy: Arc<crate::trust::TrustService>) {
        self.authorization.lock().unwrap().trust_policy = Some(policy);
    }

    pub(crate) fn publish_native_repository(
        &self,
        repo: &Repository,
        identity: Option<crate::authority::RepositoryIdentity>,
    ) -> u64 {
        let mut authorization = self.authorization.lock().unwrap();
        authorization.required = true;
        if let Some(previous) = authorization.repositories.get(&repo.id) {
            if same_repository(&previous.repo, repo)
                && previous.repo.trusted == repo.trusted
                && previous.identity == identity
            {
                return previous.epoch;
            }
        }
        self.invalidate_clean_repository(&repo.id);
        authorization.sequence += 1;
        let epoch = authorization.sequence;
        // 只取消该仓库旧 epoch 的请求，不取消共享 common-dir 的其他 worktree。
        for binding in authorization.bindings.values() {
            if binding.repository.repo.id == repo.id {
                binding.token.cancel();
            }
        }
        authorization.repositories.insert(
            repo.id.clone(),
            NativeRepository {
                repo: repo.clone(),
                epoch,
                identity,
            },
        );
        epoch
    }

    pub(crate) fn validate_native_repository_identity(&self, repo: &Repository) -> Result<()> {
        let current = self
            .authorization
            .lock()
            .unwrap()
            .repositories
            .get(&repo.id)
            .cloned()
            .ok_or_else(authorization_error)?;
        if !same_repository(&current.repo, repo) {
            return Err(authorization_error());
        }
        current
            .identity
            .ok_or_else(authorization_error)?
            .validate(repo)?;
        Ok(())
    }

    pub(crate) fn native_repositories(&self) -> Vec<Repository> {
        self.authorization
            .lock()
            .unwrap()
            .repositories
            .values()
            .map(|entry| entry.repo.clone())
            .collect()
    }

    pub(crate) fn native_epoch(&self, repo_id: &str) -> u64 {
        self.authorization
            .lock()
            .unwrap()
            .repositories
            .get(repo_id)
            .map_or(0, |repo| repo.epoch)
    }

    pub(crate) fn bind_repository_request(
        &self,
        repo: &Repository,
        request_id: &str,
        requires_trust: bool,
    ) -> Result<()> {
        self.check_request(request_id)?;
        let tasks = self.tasks.lock().unwrap();
        let token = tasks
            .get(request_id)
            .ok_or_else(|| AppError::new("REQUEST", "The request has not been registered."))?;
        if token.is_cancelled() {
            return Err(cancelled_error());
        }
        let mut authorization = self.authorization.lock().unwrap();
        if let Some(binding) = authorization.bindings.get_mut(request_id) {
            if !same_repository(&binding.repository.repo, repo)
                || binding.repository.repo.trusted != repo.trusted
            {
                return Err(authorization_error());
            }
            binding.requires_trust |= requires_trust;
            return validate_binding(&authorization, request_id);
        }
        let Some(current) = authorization.repositories.get(&repo.id).cloned() else {
            // 独立 Rust GitService 测试仍可显式传可信 fixture；正式 AppState
            // 从创建起强制原生发布，renderer JSON 无法构造 authority。
            if authorization.required && (requires_trust || repo.trusted || !repo.id.is_empty()) {
                return Err(authorization_error());
            }
            if requires_trust && !repo.trusted {
                return Err(untrusted_error());
            }
            return Ok(());
        };
        if !same_repository(&current.repo, repo) || current.repo.trusted != repo.trusted {
            return Err(authorization_error());
        }
        if authorization.required && current.identity.is_none() {
            return Err(authorization_error());
        }
        if requires_trust && !current.repo.trusted {
            return Err(untrusted_error());
        }
        authorization.bindings.insert(
            request_id.to_owned(),
            RequestBinding {
                repository: current,
                token: token.clone(),
                requires_trust,
            },
        );
        Ok(())
    }

    pub(crate) fn check_repository_authorization(
        &self,
        repo: &Repository,
        request_id: &str,
        requires_trust: bool,
    ) -> Result<()> {
        self.bind_repository_request(repo, request_id, requires_trust)?;
        self.check_request(request_id)
    }

    pub(crate) fn with_repository_authorization<T>(
        &self,
        repo: &Repository,
        request_id: &str,
        requires_trust: bool,
        operation: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        self.check_repository_authorization(repo, request_id, requires_trust)?;
        if let Some(parent) = &self.parent_authorization {
            return parent.0.with_parent_authorization(&parent.1, || {
                self.with_local_repository_authorization(repo, request_id, operation)
            });
        }
        self.with_local_repository_authorization(repo, request_id, operation)
    }

    fn with_parent_authorization<T>(
        &self,
        request_id: &str,
        operation: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        self.check_request(request_id)?;
        let authorization = self.authorization.lock().unwrap();
        validate_binding(&authorization, request_id)?;
        operation()
    }

    fn with_local_repository_authorization<T>(
        &self,
        repo: &Repository,
        request_id: &str,
        operation: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        let binding = self
            .authorization
            .lock()
            .unwrap()
            .bindings
            .get(request_id)
            .cloned();
        // 句柄保持到 spawn 完成（进程路径另持有到收集结束），epoch 锁封住
        // 最后一次复核与启动之间的撤销窗口，已启动外部 console 不强杀。
        let _pins = binding
            .as_ref()
            .and_then(|binding| binding.repository.identity.as_ref())
            .map(|identity| identity.validate(repo))
            .transpose()?;
        let authorization = self.authorization.lock().unwrap();
        validate_binding(&authorization, request_id)?;
        operation()
    }

    pub(super) fn repository_pins(
        &self,
        repo: &Repository,
        request_id: &str,
    ) -> Result<Option<crate::authority::RepositoryPins>> {
        let binding = self
            .authorization
            .lock()
            .unwrap()
            .bindings
            .get(request_id)
            .cloned();
        binding
            .and_then(|binding| binding.repository.identity)
            .map(|identity| identity.validate(repo))
            .transpose()
    }

    pub fn check_request(&self, request_id: &str) -> Result<()> {
        valid_request(request_id)?;
        if let Some(parent) = &self.parent_authorization {
            parent.0.check_request(&parent.1)?;
        }
        if self.request_cancelled(request_id) {
            return Err(cancelled_error());
        }
        let binding = {
            let authorization = self.authorization.lock().unwrap();
            validate_binding(&authorization, request_id)?;
            authorization.bindings.get(request_id).cloned()
        };
        if let Some(binding) = binding {
            if let Some(identity) = &binding.repository.identity {
                identity.validate(&binding.repository.repo)?;
            }
        }
        Ok(())
    }
}

pub(super) fn same_repository(left: &Repository, right: &Repository) -> bool {
    left.id == right.id
        && left.path == right.path
        && left.git_dir == right.git_dir
        && left.common_dir == right.common_dir
        && left.bare == right.bare
}

fn authorization_error() -> AppError {
    AppError::new("AUTHORIZATION_CHANGED", "Native repository authorization changed or the request belongs to a different repository. Reopen and review trust before retrying. Writes are not rolled back.")
}

fn untrusted_error() -> AppError {
    AppError::new(
        "UNTRUSTED",
        "Trust this repository before running Git write operations, hooks or remote helpers.",
    )
}

fn validate_binding(authorization: &NativeAuthorization, request_id: &str) -> Result<()> {
    let Some(binding) = authorization.bindings.get(request_id) else {
        return Ok(());
    };
    if binding.token.is_cancelled() {
        return Err(cancelled_error());
    }
    let current = authorization
        .repositories
        .get(&binding.repository.repo.id)
        .ok_or_else(authorization_error)?;
    if current.epoch != binding.repository.epoch
        || !same_repository(&current.repo, &binding.repository.repo)
        || current.repo.trusted != binding.repository.repo.trusted
    {
        return Err(authorization_error());
    }
    if binding.requires_trust && !current.repo.trusted {
        return Err(untrusted_error());
    }
    if current.repo.trusted
        && authorization
            .trust_policy
            .as_ref()
            .is_some_and(|policy| !policy.decision(&current.repo).0)
    {
        binding.token.cancel();
        return Err(authorization_error());
    }
    Ok(())
}
