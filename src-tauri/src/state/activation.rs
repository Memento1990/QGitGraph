//! A pending open owns its request until the watcher worker either publishes or drops it.
use super::{
    absolute_git_path, args, display_path, git_output_lines, parse_repository_discovery,
    repository_output_error, AppState,
};
use crate::{
    error::{AppError, Result},
    git::{supported_git, GitService},
    model::Repository,
};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter};

#[derive(Default)]
pub(super) struct ActivationState {
    pub(super) generation: u64,
    pub(super) pending_request: Option<String>,
    pub(super) active_repository: Option<String>,
    pub(super) watcher: Option<ActiveWatcher>,
}

pub(super) struct ActiveWatcher {
    pub(super) _watcher: Option<RecommendedWatcher>,
    pub(super) live: Arc<AtomicBool>,
}

impl Drop for ActiveWatcher {
    fn drop(&mut self) {
        self.live.store(false, Ordering::Release);
    }
}

pub(super) struct ActivationRequest {
    activation: Arc<Mutex<ActivationState>>,
    git: GitService,
    pub(super) generation: u64,
    request_id: String,
    _request: crate::git::RequestGuard,
    trust_rules: Arc<crate::trust::TrustService>,
    trust_changes: Arc<Mutex<()>>,
}

impl Drop for ActivationRequest {
    fn drop(&mut self) {
        let mut activation = self.activation.lock().unwrap();
        if activation.generation == self.generation
            && activation.pending_request.as_deref() == Some(&self.request_id)
        {
            activation.pending_request = None;
            self.git.cancel(&self.request_id);
        }
    }
}

fn stale_activation() -> AppError {
    AppError::new(
        "CANCELLED",
        "Repository activation was superseded or cancelled.",
    )
}

fn check_activation(activation: &ActivationState, request: &ActivationRequest) -> Result<()> {
    request.git.check_request(&request.request_id)?;
    if activation.generation != request.generation
        || activation.pending_request.as_deref() != Some(&request.request_id)
    {
        return Err(stale_activation());
    }
    Ok(())
}

pub(super) fn publish_repository(
    request: &ActivationRequest,
    repositories: &Mutex<HashMap<String, Repository>>,
    mut repo: Repository,
    watcher: Option<ActiveWatcher>,
) -> Result<Repository> {
    let _trust_change = request.trust_changes.lock().unwrap();
    let identity = if repo.git_dir.is_empty() {
        None
    } else {
        Some(crate::authority::RepositoryIdentity::capture(&repo)?.0)
    };
    let mut activation = request.activation.lock().unwrap();
    check_activation(&activation, request)?;
    let mut records = repositories.lock().unwrap();
    repo.trusted = request.trust_rules.decision(&repo).0;
    request.git.publish_native_repository(&repo, identity);
    records.insert(repo.id.clone(), repo.clone());
    activation.active_repository = Some(repo.id.clone());
    if let Some(watcher) = watcher.as_ref() {
        watcher.live.store(true, Ordering::Release);
    }
    activation.watcher = watcher;
    activation.pending_request = None;
    Ok(repo)
}

impl AppState {
    pub(super) fn begin_activation(&self, request_id: Option<&str>) -> Result<ActivationRequest> {
        let request_id = request_id
            .map(str::to_owned)
            .unwrap_or_else(|| self.next_id("open"));
        // Register before any filesystem, version or Git probe. A renderer
        // cancellation that arrived first must consume its tombstone here.
        let request = self.git.begin_request(&request_id)?;
        let mut activation = self.activation.lock().unwrap();
        self.git.check_request(&request_id)?;
        if let Some(previous) = activation.pending_request.replace(request_id.clone()) {
            self.git.cancel(&previous);
        }
        activation.generation = activation.generation.wrapping_add(1);
        // Keep the current view usable while the candidate is being probed.
        // Only successful publication replaces its watcher; failed/cancelled
        // navigation leaves the active repository intact until deactivation.
        Ok(ActivationRequest {
            activation: self.activation.clone(),
            git: self.git.clone(),
            generation: activation.generation,
            request_id,
            _request: request,
            trust_rules: self.trust_rules.clone(),
            trust_changes: self.trust_changes.clone(),
        })
    }

    pub fn deactivate(&self, request_id: Option<&str>) -> Result<()> {
        let request_id = request_id
            .map(str::to_owned)
            .unwrap_or_else(|| self.next_id("deactivate"));
        let _request = self.git.begin_request(&request_id)?;
        let mut activation = self.activation.lock().unwrap();
        self.git.check_request(&request_id)?;
        activation.generation = activation.generation.wrapping_add(1);
        if let Some(pending) = activation.pending_request.take() {
            self.git.cancel(&pending);
        }
        activation.watcher = None;
        activation.active_repository = None;
        Ok(())
    }

    pub fn cancel_request(&self, request_id: &str) {
        let mut activation = self.activation.lock().unwrap();
        self.git.cancel(request_id);
        if activation.pending_request.as_deref() == Some(request_id) {
            activation.generation = activation.generation.wrapping_add(1);
            activation.pending_request = None;
        }
    }

    pub async fn open(
        &self,
        path: &str,
        request_id: Option<&str>,
        scope_root: Option<&str>,
        app: &AppHandle,
    ) -> Result<Repository> {
        let app = app.clone();
        let warnings = self.warnings.clone();
        self.open_with_watcher(path, request_id, scope_root, move |repo, live| {
            Some(build_watcher(&app, repo, warnings, live))
        })
        .await
    }

    pub(super) async fn open_with_watcher(
        &self,
        path: &str,
        request_id: Option<&str>,
        scope_root: Option<&str>,
        watcher_factory: impl FnOnce(&Repository, Arc<AtomicBool>) -> Option<ActiveWatcher>
            + Send
            + 'static,
    ) -> Result<Repository> {
        let activation = self.begin_activation(request_id)?;
        let request = activation.request_id.clone();
        let selected = {
            let path = path.to_owned();
            let scope = scope_root.map(str::to_owned);
            let git = self.git.clone();
            let request = request.clone();
            tokio::task::spawn_blocking(move || {
                crate::discovery::select_directory(&path, scope.as_deref(), &mut || {
                    git.check_request(&request)
                })
            })
            .await
            .map_err(AppError::io)??
        };
        self.git.check_request(&request)?;
        let provisional = Repository {
            id: String::new(),
            path: display_path(&selected.path),
            name: String::new(),
            git_dir: String::new(),
            common_dir: String::new(),
            head: None,
            branch: None,
            trusted: false,
            bare: false,
        };
        let version = self.git.version(&provisional, &request).await?;
        if !supported_git(&version) {
            return Err(AppError::new("GIT_VERSION", "QGitGraph requires Git 2.38 or later. Update Git for Windows or configure a newer git.exe."));
        }
        let discovery = self
            .git
            .run_bytes(
                &provisional,
                &request,
                args(&[
                    "rev-parse",
                    "--path-format=absolute",
                    "--absolute-git-dir",
                    "--git-common-dir",
                    "--is-bare-repository",
                ]),
                false,
            )
            .await?;
        let (git_dir, common_dir, bare) = parse_repository_discovery(&discovery)?;
        let root = if bare {
            // rev-parse can discover a bare repository from one of its own
            // subdirectories too; its administrative root is the repository.
            git_dir.clone()
        } else {
            let output = self
                .git
                .run_bytes(
                    &provisional,
                    &request,
                    args(&["rev-parse", "--show-toplevel"]),
                    false,
                )
                .await?;
            let lines = git_output_lines(&output)?;
            if lines.len() != 1 {
                return Err(repository_output_error());
            }
            absolute_git_path(lines[0])?
        };
        let canonical = {
            let selected = selected.clone();
            let path = path.to_owned();
            let scope = scope_root.map(str::to_owned);
            let root = root.clone();
            let git = self.git.clone();
            let request = request.clone();
            tokio::task::spawn_blocking(move || {
                crate::discovery::validate_repository_root(
                    &selected,
                    &path,
                    scope.as_deref(),
                    &root,
                    bare,
                    &mut || git.check_request(&request),
                )
            })
            .await
            .map_err(AppError::io)??
        };
        let root = display_path(&canonical);
        let mut repo = Repository {
            // 发布前的只读探测不持有任何原生授权。
            id: String::new(),
            path: root.clone(),
            name: canonical
                .file_name()
                .unwrap_or(canonical.as_os_str())
                .to_string_lossy()
                .into_owned(),
            git_dir,
            common_dir,
            head: None,
            branch: None,
            trusted: false,
            bare,
        };
        repo.head = self
            .git
            .run(
                &repo,
                &request,
                args(&["rev-parse", "--verify", "HEAD"]),
                false,
            )
            .await
            .ok()
            .map(|s| s.trim().to_owned());
        repo.branch = self
            .git
            .run(
                &repo,
                &request,
                args(&["symbolic-ref", "--quiet", "--short", "HEAD"]),
                false,
            )
            .await
            .ok()
            .map(|s| s.trim().to_owned());
        self.git.check_request(&request)?;
        repo.id = root.clone();
        let repositories = self.repositories.clone();
        let replacement = self.watcher_replacement.clone();
        let path = path.to_owned();
        let scope = scope_root.map(str::to_owned);
        // Move activation (including request ownership) into the actual watcher
        // worker. Detached/aborted awaiters cannot revive a stale activation.
        tokio::task::spawn_blocking(move || {
            let _replacement = replacement.lock().unwrap();
            {
                let current = activation.activation.lock().unwrap();
                check_activation(&current, &activation)?;
            }
            let live = Arc::new(AtomicBool::new(false));
            let watcher = watcher_factory(&repo, live);
            // Revalidate the exact scoped marker after Git and watcher probes,
            // just before the generation-guarded publication.
            crate::discovery::validate_repository_root(
                &selected,
                &path,
                scope.as_deref(),
                &root,
                bare,
                &mut || activation.git.check_request(&activation.request_id),
            )?;
            // Opening is read-only navigation. The renderer alone maintains
            // recents/lastRepo; native trust stays authoritative.
            publish_repository(&activation, &repositories, repo, watcher)
        })
        .await
        .map_err(AppError::io)?
    }

    #[cfg(test)]
    pub(super) async fn open_unwatched(
        &self,
        path: &str,
        request_id: Option<&str>,
        scope_root: Option<&str>,
        _: Option<()>,
    ) -> Result<Repository> {
        self.open_with_watcher(path, request_id, scope_root, |_, _| None)
            .await
    }
}

fn build_watcher(
    app: &AppHandle,
    repo: &Repository,
    warnings: Arc<Mutex<Vec<String>>>,
    live: Arc<AtomicBool>,
) -> ActiveWatcher {
    let pending = Arc::new(AtomicBool::new(false));
    let app = app.clone();
    let callback_warnings = warnings.clone();
    let callback_live = live.clone();
    let root = PathBuf::from(&repo.path);
    let git_dir = PathBuf::from(&repo.git_dir);
    let common_dir = PathBuf::from(&repo.common_dir);
    let id = repo.id.clone();
    let callback = move |event: std::result::Result<notify::Event, notify::Error>| {
        if !callback_live.load(Ordering::Acquire) {
            return;
        }
        let event = match event {
            Ok(event) => Some(event),
            Err(error) => {
                let mut warnings = callback_warnings.lock().unwrap();
                // Backend errors can arrive in bursts. Keep one actionable
                // warning and use the same debounce gate as file events.
                if warnings.len() < 30
                    && !warnings
                        .iter()
                        .any(|warning| warning.starts_with("Repository watcher:"))
                {
                    warnings.push(format!(
                        "Repository watcher: {error}. Refresh manually if updates are missed."
                    ));
                }
                None
            }
        };
        if let Some(event) = event {
            if matches!(event.kind, notify::EventKind::Access(_)) {
                return;
            }
            if !event
                .paths
                .iter()
                .any(|path| relevant_change(path, &root, &git_dir, &common_dir))
            {
                return;
            }
        }
        if pending.swap(true, Ordering::Relaxed) {
            return;
        }
        let pending = pending.clone();
        let app = app.clone();
        let id = id.clone();
        let live = callback_live.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(500)).await;
            pending.store(false, Ordering::Relaxed);
            if live.load(Ordering::Acquire) {
                let _ = app.emit("repository-changed", id);
            }
        });
    };
    let watcher = match notify::recommended_watcher(callback) {
        Ok(mut watcher) => {
            let mut paths = vec![PathBuf::from(&repo.path)];
            if !Path::new(&repo.git_dir).starts_with(&repo.path) {
                paths.push(PathBuf::from(&repo.git_dir));
            }
            if repo.common_dir != repo.git_dir
                && !Path::new(&repo.common_dir).starts_with(&repo.path)
            {
                paths.push(PathBuf::from(&repo.common_dir));
            }
            for path in paths {
                if let Err(error) = watcher.watch(&path, RecursiveMode::Recursive) {
                    let mut warnings = warnings.lock().unwrap();
                    if warnings.len() < 30 {
                        warnings.push(format!(
                            "Cannot watch {}: {error}. Focus or refresh to update.",
                            path.display()
                        ));
                    }
                }
            }
            Some(watcher)
        }
        Err(error) => {
            let mut warnings = warnings.lock().unwrap();
            if warnings.len() < 30 {
                warnings.push(format!(
                    "Repository watcher unavailable: {error}. Use refresh."
                ));
            }
            None
        }
    };
    ActiveWatcher {
        _watcher: watcher,
        live,
    }
}

pub(super) fn relevant_change(path: &Path, root: &Path, git_dir: &Path, common_dir: &Path) -> bool {
    for git in [git_dir, common_dir] {
        if let Ok(relative) = path.strip_prefix(git) {
            let components: Vec<_> = relative
                .components()
                .filter_map(|part| part.as_os_str().to_str())
                .collect();
            if components.is_empty() {
                return true;
            }
            if components.iter().any(|name| name.ends_with(".lock")) {
                return false;
            }
            return matches!(
                components[0],
                "HEAD"
                    | "ORIG_HEAD"
                    | "FETCH_HEAD"
                    | "MERGE_HEAD"
                    | "CHERRY_PICK_HEAD"
                    | "REVERT_HEAD"
                    | "index"
                    | "packed-refs"
                    | "config"
                    | "config.worktree"
                    | "refs"
                    | "rebase-merge"
                    | "rebase-apply"
                    | "sequencer"
                    | "shallow"
            );
        }
    }
    path.starts_with(root)
}
