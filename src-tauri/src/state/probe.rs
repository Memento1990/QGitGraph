//! Read-only candidate probes have their own bounded lifetime; no activation or preferences.
use super::{
    absolute_git_path, args, display_path, git_output_lines, parse_repository_discovery,
    repository_output_error, AppState,
};
use crate::{
    error::{AppError, Result},
    git::{supported_git, GitService},
    model::{Repository, RepositoryCandidate, RepositoryMarker, WorkingState},
};
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::{self, File, Metadata},
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::sync::OwnedSemaphorePermit;

pub(super) const MAX_REPOSITORY_PROBES: usize = 3;
pub(super) const REPOSITORY_PROBE_BUDGET: Duration = Duration::from_secs(30);
const MAX_PROBE_MARKER_BYTES: usize = 32768 + 16;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositorySummary {
    pub path: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub bare: bool,
    pub trusted: bool,
    pub changes: Option<usize>,
    pub staged: Option<usize>,
    pub unstaged: Option<usize>,
    pub untracked: Option<usize>,
    pub ahead: Option<usize>,
    pub behind: Option<usize>,
    pub upstream: Option<String>,
}

pub(super) struct ProbeRequest {
    pub(super) git: GitService,
    pub(super) request_id: String,
    pub(super) started: Instant,
    pub(super) timed_out: AtomicBool,
    pub(super) _request: crate::git::RequestGuard,
    pub(super) _slot: OwnedSemaphorePermit,
}

impl ProbeRequest {
    fn check(&self) -> Result<()> {
        if self.timed_out.load(Ordering::Acquire)
            || self.started.elapsed() >= REPOSITORY_PROBE_BUDGET
        {
            return Err(AppError::new(
                "TIMEOUT",
                "Repository probe time budget reached.",
            ));
        }
        self.git.check_request(&self.request_id)
    }
}

#[derive(Debug, PartialEq, Eq)]
struct ProbeIdentity {
    path: PathBuf,
    volume: u64,
    file: u64,
}

pub(super) struct ProbeSelection {
    directory: crate::discovery::SelectedDirectory,
    scope: PathBuf,
    identities: Vec<ProbeIdentity>,
    gitfile: Option<Vec<u8>>,
    _pins: Vec<File>,
}

impl AppState {
    pub async fn probe_repository(
        &self,
        candidate: RepositoryCandidate,
        scope_root: String,
        request_id: String,
    ) -> Result<RepositorySummary> {
        // A probe owns a normal cancellation token but never starts activation,
        // registers a repository, persists navigation/trust, or builds a watcher.
        let registered = self.git.begin_request(&request_id)?;
        let slot = self
            .probe_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| AppError::new("BUSY", "Too many repository probes are running."))?;
        let request = Arc::new(ProbeRequest {
            git: self.git.clone(),
            request_id,
            started: Instant::now(),
            timed_out: AtomicBool::new(false),
            _request: registered,
            _slot: slot,
        });
        let trust_rules = self.trust_rules.clone();
        let trust_changes = self.trust_changes.clone();
        // Detaching an IPC awaiter cannot free a slot/request while a filesystem
        // worker or Git process is still alive. The actual task owns both and
        // cancels then joins its read-only work when the budget expires.
        tokio::spawn(async move {
            let read = probe_repository_read(
                candidate,
                scope_root,
                trust_rules,
                trust_changes,
                request.clone(),
            );
            tokio::pin!(read);
            tokio::select! { biased;
                result = &mut read => result,
                _ = tokio::time::sleep(REPOSITORY_PROBE_BUDGET) => {
                    request.timed_out.store(true, Ordering::Release);
                    request.git.cancel(&request.request_id);
                    let _ = read.await;
                    request.check()?;
                    unreachable!("expired probe budget must return an error")
                }
            }
        })
        .await
        .map_err(AppError::io)?
    }
}

fn probe_candidate_error() -> AppError {
    AppError::new(
        "REPOSITORY_SCOPE",
        "The repository candidate changed or is outside the selected directory scope. Refresh the directory tree.",
    )
}

fn probe_io<T>(
    request: &ProbeRequest,
    operation: impl FnOnce() -> std::io::Result<T>,
) -> Result<T> {
    request.check()?;
    let value = operation();
    request.check()?;
    value.map_err(AppError::io)
}

pub(super) fn probe_is_link(metadata: &Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    false
}

fn pin_probe_path(
    path: &Path,
    directory: bool,
    request: &ProbeRequest,
) -> Result<(File, ProbeIdentity)> {
    let metadata = probe_io(request, || fs::symlink_metadata(path))?;
    if probe_is_link(&metadata)
        || (directory && !metadata.is_dir())
        || (!directory && (!metadata.is_file() || metadata.len() > MAX_PROBE_MARKER_BYTES as u64))
    {
        return Err(probe_candidate_error());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            FILE_SHARE_WRITE,
        };
        // Pin the scope/descendant chain and exact markers without allowing a
        // rename/delete/reparse swap while a read-only Git process uses its cwd.
        options
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = probe_io(request, || options.open(path))?;
    let metadata = probe_io(request, || file.metadata())?;
    if probe_is_link(&metadata)
        || (directory && !metadata.is_dir())
        || (!directory && (!metadata.is_file() || metadata.len() > MAX_PROBE_MARKER_BYTES as u64))
    {
        return Err(probe_candidate_error());
    }
    let canonical = probe_io(request, || fs::canonicalize(path))?;
    if canonical != path {
        return Err(probe_candidate_error());
    }
    #[cfg(windows)]
    let (volume, identity) = {
        use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, GetFinalPathNameByHandleW, BY_HANDLE_FILE_INFORMATION,
            FILE_NAME_NORMALIZED, VOLUME_NAME_DOS,
        };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        probe_io(request, || {
            if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut info) } == 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        })?;
        let mut buffer = vec![0_u16; 32768];
        let length = probe_io(request, || {
            let length = unsafe {
                GetFinalPathNameByHandleW(
                    file.as_raw_handle() as _,
                    buffer.as_mut_ptr(),
                    buffer.len() as u32,
                    FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
                )
            } as usize;
            if length == 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(length)
            }
        })?;
        if length >= buffer.len()
            || std::ffi::OsString::from_wide(&buffer[..length]) != canonical.as_os_str()
        {
            return Err(probe_candidate_error());
        }
        (
            u64::from(info.dwVolumeSerialNumber),
            (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        )
    };
    #[cfg(unix)]
    let (volume, identity) = {
        use std::os::unix::fs::MetadataExt;
        (metadata.dev(), metadata.ino())
    };
    #[cfg(not(any(windows, unix)))]
    let (volume, identity) = (0, 0);
    request.check()?;
    Ok((
        file,
        ProbeIdentity {
            path: canonical,
            volume,
            file: identity,
        },
    ))
}

pub(super) fn select_probe_candidate(
    candidate: &RepositoryCandidate,
    scope_root: &str,
    request: &ProbeRequest,
) -> Result<ProbeSelection> {
    request.check()?;
    crate::discovery::validate_native_path(&candidate.path)?;
    crate::discovery::validate_native_path(scope_root)?;
    if candidate.components.len() > 5
        || candidate.components.iter().any(|name| {
            name.is_empty()
                || name == "."
                || name == ".."
                || name.len() > 32768
                || name.contains(['/', '\\', ':'])
                || name.chars().any(char::is_control)
        })
    {
        return Err(probe_candidate_error());
    }
    let directory =
        crate::discovery::select_directory(&candidate.path, Some(scope_root), &mut || {
            request.check()
        })?;
    let scope = probe_io(request, || fs::canonicalize(scope_root))?;
    let components: Vec<_> = directory
        .path
        .strip_prefix(&scope)
        .map_err(|_| probe_candidate_error())?
        .components()
        .map(|part| part.as_os_str().to_str().ok_or_else(probe_candidate_error))
        .collect::<Result<_>>()?;
    if components != candidate.components {
        return Err(probe_candidate_error());
    }
    let mut identities = Vec::new();
    let mut pins = Vec::new();
    let mut current = scope.clone();
    let (pin, identity) = pin_probe_path(&current, true, request)?;
    pins.push(pin);
    identities.push(identity);
    for component in components {
        current.push(component);
        let (pin, identity) = pin_probe_path(&current, true, request)?;
        pins.push(pin);
        identities.push(identity);
    }
    let markers: &[(&str, bool)] = match candidate.marker {
        RepositoryMarker::GitDirectory => &[(".git", true)],
        RepositoryMarker::GitFile => &[(".git", false)],
        RepositoryMarker::Bare => &[("HEAD", false), ("objects", true), ("refs", true)],
    };
    if candidate.marker == RepositoryMarker::Bare {
        request.check()?;
        let marker = fs::symlink_metadata(directory.path.join(".git"));
        request.check()?;
        match marker {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(AppError::io(error)),
            Ok(_) => return Err(probe_candidate_error()),
        }
    }
    let mut gitfile = None;
    for (name, is_directory) in markers {
        let (mut pin, identity) =
            pin_probe_path(&directory.path.join(name), *is_directory, request)?;
        if candidate.marker == RepositoryMarker::GitFile {
            let mut bytes = Vec::new();
            probe_io(request, || {
                (&mut pin)
                    .take((MAX_PROBE_MARKER_BYTES + 1) as u64)
                    .read_to_end(&mut bytes)
            })?;
            if bytes.len() > MAX_PROBE_MARKER_BYTES {
                return Err(probe_candidate_error());
            }
            gitfile = Some(bytes);
        }
        pins.push(pin);
        identities.push(identity);
    }
    // Repeat the no-reparse/containment checks after obtaining the handles.
    let verified =
        crate::discovery::select_directory(&candidate.path, Some(scope_root), &mut || {
            request.check()
        })?;
    if verified.path != directory.path {
        return Err(probe_candidate_error());
    }
    Ok(ProbeSelection {
        directory,
        scope,
        identities,
        gitfile,
        _pins: pins,
    })
}

pub(super) fn validate_probe_candidate(
    selected: &ProbeSelection,
    candidate: &RepositoryCandidate,
    scope_root: &str,
    root: Option<&str>,
    bare: bool,
    request: &ProbeRequest,
) -> Result<()> {
    let current = select_probe_candidate(candidate, scope_root, request)?;
    if current.scope != selected.scope
        || current.identities != selected.identities
        || current.gitfile != selected.gitfile
        || bare != (candidate.marker == RepositoryMarker::Bare)
    {
        return Err(probe_candidate_error());
    }
    if let Some(root) = root {
        crate::discovery::validate_repository_root(
            &selected.directory,
            &candidate.path,
            Some(scope_root),
            root,
            bare,
            &mut || request.check(),
        )?;
    }
    request.check()
}

async fn check_probe_candidate(
    selected: Arc<ProbeSelection>,
    candidate: RepositoryCandidate,
    scope_root: String,
    root: Option<String>,
    bare: bool,
    request: Arc<ProbeRequest>,
) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        validate_probe_candidate(
            &selected,
            &candidate,
            &scope_root,
            root.as_deref(),
            bare,
            &request,
        )
    })
    .await
    .map_err(AppError::io)?
}

async fn probe_repository_read(
    candidate: RepositoryCandidate,
    scope_root: String,
    trust_rules: Arc<crate::trust::TrustService>,
    trust_changes: Arc<Mutex<()>>,
    request: Arc<ProbeRequest>,
) -> Result<RepositorySummary> {
    let selected = {
        let candidate = candidate.clone();
        let scope = scope_root.clone();
        let request = request.clone();
        Arc::new(
            tokio::task::spawn_blocking(move || {
                select_probe_candidate(&candidate, &scope, &request)
            })
            .await
            .map_err(AppError::io)??,
        )
    };
    let git = &request.git;
    let id = &request.request_id;
    let provisional = Repository {
        id: String::new(),
        path: display_path(&selected.directory.path),
        name: String::new(),
        git_dir: String::new(),
        common_dir: String::new(),
        head: None,
        branch: None,
        trusted: false,
        bare: candidate.marker == RepositoryMarker::Bare,
    };
    let version = git.version(&provisional, id).await?;
    if !supported_git(&version) {
        return Err(AppError::new("GIT_VERSION", "QGitGraph requires Git 2.38 or later. Update Git for Windows or configure a newer git.exe."));
    }
    check_probe_candidate(
        selected.clone(),
        candidate.clone(),
        scope_root.clone(),
        None,
        provisional.bare,
        request.clone(),
    )
    .await?;
    let discovery = git
        .run_bytes(
            &provisional,
            id,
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
    if bare != provisional.bare {
        return Err(probe_candidate_error());
    }
    check_probe_candidate(
        selected.clone(),
        candidate.clone(),
        scope_root.clone(),
        None,
        bare,
        request.clone(),
    )
    .await?;
    let root = if bare {
        git_dir.clone()
    } else {
        let output = git
            .run_bytes(
                &provisional,
                id,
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
    check_probe_candidate(
        selected.clone(),
        candidate.clone(),
        scope_root.clone(),
        Some(root.clone()),
        bare,
        request.clone(),
    )
    .await?;
    let mut repo = Repository {
        git_dir,
        common_dir,
        bare,
        ..provisional
    };
    // Even read-only status may run attributes' clean/process filters while
    // comparing worktree contents. Until the runner isolates all such helpers,
    // only native-authorized trust may permit a non-bare working-state probe.
    // The untrusted path is strictly rev-parse/symbolic-ref and leaves every
    // worktree/tracking count unknown; renderer settings cannot grant trust.
    let status_authorized = {
        let _change = trust_changes.lock().unwrap();
        let authorized = trust_rules.decision(&repo).0;
        repo.id = repo.path.clone();
        repo.trusted = authorized;
        let identity = crate::authority::RepositoryIdentity::capture(&repo)?.0;
        git.publish_native_repository(&repo, Some(identity));
        git.bind_repository_request(&repo, id, false)?;
        authorized
    };
    let working = if status_authorized && !bare {
        match git.working_state(&repo, id).await {
            Ok(working) => Some(working),
            Err(error) if matches!(error.code.as_str(), "CANCELLED" | "TIMEOUT") => {
                return Err(error)
            }
            Err(_) => None,
        }
    } else {
        match probe_head(&repo, &request).await {
            Ok((branch, head)) => {
                repo.branch = branch;
                repo.head = head;
            }
            Err(error) if matches!(error.code.as_str(), "CANCELLED" | "TIMEOUT") => {
                return Err(error)
            }
            Err(_) => {}
        }
        None
    };
    check_probe_candidate(
        selected,
        candidate,
        scope_root,
        Some(root),
        bare,
        request.clone(),
    )
    .await?;
    request.check()?;
    let trusted = trust_rules.decision(&repo).0;
    let working = working.as_ref().filter(|_| trusted);
    Ok(repository_summary(&repo, trusted, working))
}

async fn probe_head(
    repo: &Repository,
    request: &ProbeRequest,
) -> Result<(Option<String>, Option<String>)> {
    request.check()?;
    let output = request
        .git
        .run_output(
            repo,
            &request.request_id,
            args(&["symbolic-ref", "--quiet", "HEAD"]),
            None,
            false,
        )
        .await?;
    let branch = match output.code {
        0 => {
            let lines = git_output_lines(&output.stdout)?;
            if lines.len() != 1 {
                return Err(repository_output_error());
            }
            crate::git::read::validate_revision(lines[0])?;
            lines[0].strip_prefix("refs/heads/").map(str::to_owned)
        }
        1 => None,
        _ => return Err(AppError::git(String::from_utf8_lossy(&output.stderr))),
    };
    request.check()?;
    let output = request
        .git
        .run_output(
            repo,
            &request.request_id,
            args(&[
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                "HEAD^{commit}",
            ]),
            None,
            false,
        )
        .await?;
    let head = match output.code {
        0 => {
            let lines = git_output_lines(&output.stdout)?;
            if lines.len() != 1 || !crate::git::parse::is_full_oid(lines[0]) {
                return Err(repository_output_error());
            }
            Some(lines[0].to_owned())
        }
        1 if output.stdout.is_empty() && output.stderr.is_empty() => {
            let output = request
                .git
                .run_output(
                    repo,
                    &request.request_id,
                    args(&["rev-parse", "--revs-only", "--end-of-options", "HEAD"]),
                    None,
                    false,
                )
                .await?;
            if branch.is_none()
                || output.code != 0
                || !output.stdout.is_empty()
                || !output.stderr.is_empty()
            {
                return Err(AppError::git("HEAD does not resolve to an existing commit"));
            }
            None
        }
        _ => return Err(AppError::git(String::from_utf8_lossy(&output.stderr))),
    };
    request.check()?;
    Ok((branch, head))
}

pub(crate) fn repository_summary(
    repo: &Repository,
    trusted: bool,
    working: Option<&WorkingState>,
) -> RepositorySummary {
    let mut summary = RepositorySummary {
        path: repo.path.clone(),
        branch: working.map_or_else(|| repo.branch.clone(), |state| state.branch.clone()),
        head: working.map_or_else(|| repo.head.clone(), |state| state.head.clone()),
        bare: repo.bare,
        trusted,
        changes: None,
        staged: None,
        unstaged: None,
        untracked: None,
        ahead: None,
        behind: None,
        upstream: None,
    };
    let Some(working) = working.filter(|_| !repo.bare) else {
        return summary;
    };
    let mut files: HashMap<&str, (bool, bool, bool, bool)> = HashMap::new();
    for file in &working.files {
        if matches!(file.status.as_str(), "!" | "!!") {
            continue;
        }
        let flags = files.entry(&file.path).or_default();
        flags.0 |= file.staged;
        flags.1 |= file.unstaged
            || file
                .submodule
                .as_ref()
                .is_some_and(|sub| sub.modified || sub.untracked);
        flags.2 |= matches!(file.status.as_str(), "?" | "??");
        flags.3 |= file.status.contains('U') || matches!(file.status.as_str(), "DD" | "AA");
    }
    summary.changes = Some(files.len());
    let (mut staged, mut unstaged, mut untracked) = (0, 0, 0);
    for (is_staged, is_unstaged, is_untracked, conflict) in files.into_values() {
        if conflict {
            continue;
        }
        if is_untracked {
            untracked += 1;
        } else {
            staged += usize::from(is_staged);
            unstaged += usize::from(is_unstaged);
        }
    }
    summary.staged = Some(staged);
    summary.unstaged = Some(unstaged);
    summary.untracked = Some(untracked);
    summary.upstream = working.upstream.clone();
    if working.tracking_known && working.upstream.is_some() && working.branch.is_some() {
        summary.ahead = Some(working.ahead);
        summary.behind = Some(working.behind);
    }
    summary
}
