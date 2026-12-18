mod activation;
mod persistence;
mod probe;
#[cfg(test)]
mod tests;
mod trust;

use crate::{
    error::{AppError, Result},
    git::GitService,
    model::{PersistedState, Repository},
};
use activation::ActivationState;
use persistence::test_home;
#[cfg(test)]
pub(crate) use probe::repository_summary;
pub use probe::RepositorySummary;
use probe::MAX_REPOSITORY_PROBES;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use tokio::sync::Semaphore;

pub struct AppState {
    pub git: GitService,
    pub repositories: Arc<Mutex<HashMap<String, Repository>>>,
    pub persisted: Arc<Mutex<PersistedState>>,
    pub(crate) discovery: crate::discovery::DiscoveryService,
    trust_rules: Arc<crate::trust::TrustService>,
    trust_changes: Arc<Mutex<()>>,
    probe_slots: Arc<Semaphore>,
    pub state_file: PathBuf,
    pub profile_directory: PathBuf,
    pub warnings: Arc<Mutex<Vec<String>>>,
    persistence_lock: Mutex<()>,
    activation: Arc<Mutex<ActivationState>>,
    watcher_replacement: Arc<Mutex<()>>,
    sequence: AtomicU64,
}

impl AppState {
    pub fn new(directory: PathBuf) -> Self {
        let mut warnings = Vec::new();
        let (state_file, persisted) = persistence::load(&directory, &mut warnings);
        let git = if let Some(home) = test_home(&directory, &mut warnings) {
            GitService::isolated(None, home)
        } else {
            GitService::new(None)
        };
        if let Some(path) = persisted.settings.get("gitPath").and_then(|v| v.as_str()) {
            if let Err(error) = git.set_git_path(path) {
                warnings.push(error.to_string());
            }
        }
        let trust_rules = Arc::new(crate::trust::TrustService::load(
            &directory,
            &persisted.trusted,
            &mut warnings,
        ));
        git.require_native_authorization();
        git.set_trust_policy(trust_rules.clone());
        Self {
            git,
            state_file,
            profile_directory: directory,
            warnings: Arc::new(Mutex::new(warnings)),
            persisted: Arc::new(Mutex::new(persisted)),
            repositories: Arc::new(Mutex::new(HashMap::new())),
            discovery: crate::discovery::DiscoveryService::default(),
            trust_rules,
            trust_changes: Arc::new(Mutex::new(())),
            probe_slots: Arc::new(Semaphore::new(MAX_REPOSITORY_PROBES)),
            activation: Arc::new(Mutex::new(ActivationState::default())),
            watcher_replacement: Arc::new(Mutex::new(())),
            persistence_lock: Mutex::new(()),
            sequence: AtomicU64::new(1),
        }
    }

    pub fn profile_directory(&self) -> PathBuf {
        self.profile_directory.clone()
    }

    pub fn next_id(&self, prefix: &str) -> String {
        format!("{prefix}-{}", self.sequence.fetch_add(1, Ordering::Relaxed))
    }

    pub fn repository(&self, id: &str) -> Result<Repository> {
        self.repositories
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| {
                AppError::new(
                    "REPOSITORY",
                    "Repository is not open. Open it again before continuing.",
                )
            })
    }
}

fn repository_output_error() -> AppError {
    AppError::new(
        "GIT_PARSE",
        "Git returned invalid repository discovery output.",
    )
}

/// rev-parse writes LF on Git for Windows too, but accept CRLF from supported
/// installations. Preserve spaces in paths and reject extra/empty records.
fn git_output_lines(output: &[u8]) -> Result<Vec<&str>> {
    let text = std::str::from_utf8(output).map_err(|_| repository_output_error())?;
    let text = text.strip_suffix('\n').unwrap_or(text);
    text.split('\n')
        .map(|line| {
            let line = line.strip_suffix('\r').unwrap_or(line);
            if line.is_empty() || line.contains(['\0', '\r']) {
                Err(repository_output_error())
            } else {
                Ok(line)
            }
        })
        .collect()
}

fn absolute_git_path(path: &str) -> Result<String> {
    if !Path::new(path).is_absolute() || path.len() > 32768 {
        return Err(repository_output_error());
    }
    Ok(path.to_owned())
}

fn parse_repository_discovery(output: &[u8]) -> Result<(String, String, bool)> {
    let lines = git_output_lines(output)?;
    let [git_dir, common_dir, bare] = lines.as_slice() else {
        return Err(repository_output_error());
    };
    let bare = match *bare {
        "true" => true,
        "false" => false,
        _ => return Err(repository_output_error()),
    };
    Ok((
        absolute_git_path(git_dir)?,
        absolute_git_path(common_dir)?,
        bare,
    ))
}

pub fn args(values: &[&str]) -> Vec<String> {
    values.iter().map(|s| (*s).to_owned()).collect()
}

pub fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    if let Some(unc) = text.strip_prefix("\\\\?\\UNC\\") {
        format!("\\\\{unc}")
    } else {
        text.strip_prefix("\\\\?\\").unwrap_or(&text).to_owned()
    }
}
