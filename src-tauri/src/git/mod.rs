pub mod actions;
mod authorization;
pub mod parse;
#[cfg(not(windows))]
mod process;
pub mod read;
mod scheduler;
#[cfg(windows)]
mod windows_process;

use crate::{
    error::{AppError, Result},
    model::Repository,
    performance::{self, Span},
};
use authorization::{same_repository, NativeAuthorization};
#[cfg(not(windows))]
use process::ProcessTree;
use scheduler::cancelled_error;
pub use scheduler::RequestGuard;
#[cfg(test)]
use scheduler::CANCEL_TTL;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};
#[cfg(not(windows))]
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

const MAX_OUTPUT: usize = 32 * 1024 * 1024;
const MAX_INPUT: usize = 8 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
struct ExecutableIdentity {
    path: PathBuf,
    modified: SystemTime,
    size: u64,
}

impl ExecutableIdentity {
    fn read(path: PathBuf) -> Result<Self> {
        let metadata = std::fs::metadata(&path).map_err(|error| {
            AppError::new("GIT_UNAVAILABLE", format!("Could not inspect Git: {error}"))
        })?;
        if !path.is_absolute() || !metadata.is_file() {
            return Err(AppError::new(
                "GIT_UNAVAILABLE",
                "Git must be an existing absolute executable path.",
            ));
        }
        Ok(Self {
            path,
            modified: metadata.modified().map_err(AppError::io)?,
            size: metadata.len(),
        })
    }
}

struct CachedVersion {
    executable: ExecutableIdentity,
    version: String,
}

#[derive(Clone)]
pub struct GitService {
    executable: Arc<Mutex<PathBuf>>,
    tasks: Arc<Mutex<HashMap<String, CancellationToken>>>,
    cancelled: Arc<Mutex<VecDeque<(String, Instant)>>>,
    transactions: Arc<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    slots: Arc<Semaphore>,
    isolated_home: Option<PathBuf>,
    observers: Arc<Mutex<HashMap<String, HashSet<u32>>>>,
    version_cache: Arc<Mutex<Option<CachedVersion>>>,
    authorization: Arc<Mutex<NativeAuthorization>>,
    parent_authorization: Option<Arc<(GitService, String)>>,
    clean_previews: Arc<Mutex<actions::clean::CleanStore>>,
}

#[derive(Debug)]
pub struct ProcessOutput {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

struct ProcessGuard {
    id: String,
    pid: u32,
    processes: Arc<Mutex<HashMap<String, HashSet<u32>>>>,
}
impl Drop for ProcessGuard {
    fn drop(&mut self) {
        if let Ok(mut processes) = self.processes.lock() {
            if let Some(pids) = processes.get_mut(&self.id) {
                pids.remove(&self.pid);
                if pids.is_empty() {
                    processes.remove(&self.id);
                }
            }
        }
    }
}

impl GitService {
    pub fn new(path: Option<PathBuf>) -> Self {
        Self {
            executable: Arc::new(Mutex::new(path.unwrap_or_else(find_git))),
            tasks: Arc::new(Mutex::new(HashMap::new())),
            cancelled: Arc::new(Mutex::new(VecDeque::new())),
            transactions: Arc::new(Mutex::new(HashMap::new())),
            slots: Arc::new(Semaphore::new(6)),
            isolated_home: None,
            observers: Arc::new(Mutex::new(HashMap::new())),
            version_cache: Arc::new(Mutex::new(None)),
            authorization: Arc::new(Mutex::new(NativeAuthorization::default())),
            parent_authorization: None,
            clean_previews: Arc::new(Mutex::new(actions::clean::CleanStore::default())),
        }
    }
    pub fn isolated(path: Option<PathBuf>, home: PathBuf) -> Self {
        let mut service = Self::new(path);
        service.isolated_home = Some(home);
        service
    }

    pub fn git_path(&self) -> PathBuf {
        self.executable.lock().unwrap().clone()
    }
    pub fn isolated_home(&self) -> Option<&Path> {
        self.isolated_home.as_deref()
    }
    pub fn active_process(&self, request_id: &str) -> Option<u32> {
        self.active_processes(request_id).into_iter().next()
    }
    pub fn active_processes(&self, request_id: &str) -> Vec<u32> {
        let mut pids: Vec<_> = self
            .observers
            .lock()
            .unwrap()
            .get(request_id)
            .into_iter()
            .flatten()
            .copied()
            .collect();
        pids.sort_unstable();
        pids
    }
    /// Successful supported versions are cached only while the selected file's
    /// path, modification time and size still match. Unsupported Git is returned
    /// uncached so diagnostics can display it; repository open still rejects it.
    pub async fn version(&self, repo: &Repository, request_id: &str) -> Result<String> {
        let _request = self.request_scope(request_id)?;
        self.check_request(request_id)?;
        let identity = ExecutableIdentity::read(self.git_path())?;
        {
            let mut cache = self.version_cache.lock().unwrap();
            if let Some(cached) = cache.as_ref() {
                if cached.executable == identity && supported_git(&cached.version) {
                    return Ok(cached.version.clone());
                }
            }
            *cache = None;
        }
        let output = self
            .run_output_at(
                repo,
                request_id,
                vec!["--version".into()],
                None,
                false,
                identity.path.clone(),
            )
            .await?;
        let version = String::from_utf8_lossy(&successful_bytes(output, false)?).into_owned();
        self.check_request(request_id)?;
        // Recheck after the process: an installer or a settings change can have
        // replaced Git while --version was running. Never cache that stale result.
        if supported_git(&version)
            && ExecutableIdentity::read(identity.path.clone())
                .ok()
                .as_ref()
                == Some(&identity)
        {
            let executable = self.executable.lock().unwrap();
            if *executable == identity.path {
                *self.version_cache.lock().unwrap() = Some(CachedVersion {
                    executable: identity,
                    version: version.clone(),
                });
            }
        }
        Ok(version)
    }
    pub fn set_git_path(&self, path: &str) -> Result<()> {
        let value = if path.trim().is_empty() {
            find_git()
        } else {
            let p = PathBuf::from(path);
            if !p.is_absolute() || !p.is_file() {
                return Err(AppError::new(
                    "GIT_PATH",
                    "Git must be an existing absolute executable path.",
                ));
            }
            #[cfg(windows)]
            if !p.extension().is_some_and(|v| v.eq_ignore_ascii_case("exe")) {
                return Err(AppError::new(
                    "GIT_PATH",
                    "Select the trusted git.exe executable, not a script.",
                ));
            }
            p
        };
        if !value.is_absolute() || !value.is_file() {
            return Err(AppError::new(
                "GIT_UNAVAILABLE",
                "Git was not found. Install Git for Windows or configure an absolute git.exe path.",
            ));
        }
        let mut executable = self.executable.lock().unwrap();
        if *executable != value {
            *executable = value;
            *self.version_cache.lock().unwrap() = None;
        }
        Ok(())
    }
    pub async fn run(
        &self,
        repo: &Repository,
        request_id: &str,
        args: Vec<String>,
        write: bool,
    ) -> Result<String> {
        Ok(
            String::from_utf8_lossy(&self.run_bytes(repo, request_id, args, write).await?)
                .into_owned(),
        )
    }
    pub async fn run_bytes(
        &self,
        repo: &Repository,
        request_id: &str,
        args: Vec<String>,
        write: bool,
    ) -> Result<Vec<u8>> {
        let output = self.run_output(repo, request_id, args, None, write).await?;
        successful_bytes(output, write)
    }
    pub async fn run_with_input(
        &self,
        repo: &Repository,
        request_id: &str,
        args: Vec<String>,
        input: Vec<u8>,
        write: bool,
    ) -> Result<Vec<u8>> {
        if input.len() > MAX_INPUT {
            return Err(AppError::new(
                "INPUT_LIMIT",
                "Internal Git input exceeds 8 MiB.",
            ));
        }
        let output = self
            .run_output(repo, request_id, args, Some(input), write)
            .await?;
        successful_bytes(output, write)
    }
    pub async fn run_output(
        &self,
        repo: &Repository,
        request_id: &str,
        args: Vec<String>,
        input: Option<Vec<u8>>,
        write: bool,
    ) -> Result<ProcessOutput> {
        self.run_output_at(repo, request_id, args, input, write, self.git_path())
            .await
    }
    async fn run_output_at(
        &self,
        repo: &Repository,
        request_id: &str,
        args: Vec<String>,
        input: Option<Vec<u8>>,
        write: bool,
        executable: PathBuf,
    ) -> Result<ProcessOutput> {
        let verb = if performance::enabled() {
            performance::git_verb(&args)
        } else {
            "other"
        };
        let mut total_span = Span::begin(request_id, "git", verb);
        if write && !repo.trusted {
            return Err(AppError::new("UNTRUSTED", "Trust this repository before running Git write operations, hooks or remote helpers."));
        }
        if !executable.is_absolute() || !executable.is_file() {
            return Err(AppError::new("GIT_UNAVAILABLE", "Git is not available. Install Git for Windows or configure a trusted absolute git.exe path."));
        }
        if input.as_ref().is_some_and(|bytes| bytes.len() > MAX_INPUT) {
            return Err(AppError::new(
                "INPUT_LIMIT",
                "Internal Git input exceeds 8 MiB.",
            ));
        }
        let (token, _guard) = self.register_request(request_id, true)?;
        self.bind_repository_request(repo, request_id, write)?;
        let _permit = self
            .acquire_slot(&token, request_id, verb, &mut total_span)
            .await?;
        self.check_repository_authorization(repo, request_id, write)?;
        let _repository_pins = self.repository_pins(repo, request_id)?;
        if args.iter().any(|a| a.contains('\0')) {
            return Err(AppError::new(
                "ARGUMENT",
                "A Git argument contains a NUL byte.",
            ));
        }
        let command = self.command(&executable, repo, &args, write);
        if token.is_cancelled() {
            total_span.outcome("cancelled");
            return Err(cancelled_error());
        }
        #[cfg(windows)]
        {
            let child = self.with_repository_authorization(repo, request_id, write, || {
                windows_process::NativeChild::spawn(
                    command.as_std(),
                    input.is_some(),
                    request_id,
                    verb,
                )
            })?;
            let pid = child.pid;
            self.observers
                .lock()
                .unwrap()
                .entry(request_id.to_owned())
                .or_default()
                .insert(pid);
            let _process = ProcessGuard {
                id: request_id.to_owned(),
                pid,
                processes: self.observers.clone(),
            };
            let result = child
                .collect(
                    input,
                    token,
                    Duration::from_secs(if write { 900 } else { 120 }),
                    request_id,
                    verb,
                )
                .await;
            match &result {
                Ok(output) => {
                    total_span.output(
                        Some(output.stdout.len()),
                        Some(output.stderr.len()),
                        Some(output.code),
                    );
                    total_span.outcome(if output.code == 0 { "ok" } else { "exit" });
                }
                Err(error) => total_span.outcome(match error.code.as_str() {
                    "CANCELLED" => "cancelled",
                    "TIMEOUT" => "timeout",
                    "OUTPUT_LIMIT" => "output-limit",
                    _ => "error",
                }),
            }
            result
        }
        #[cfg(not(windows))]
        {
            let mut command = command;
            if input.is_some() {
                command.stdin(Stdio::piped());
            }
            let mut job_span = Span::begin(request_id, "job-create", verb);
            let tree = ProcessTree::new()?;
            job_span.complete();
            drop(job_span);
            if token.is_cancelled() {
                total_span.outcome("cancelled");
                return Err(cancelled_error());
            }
            let mut spawn_span = Span::begin(request_id, "spawn", verb);
            let mut child = self.with_repository_authorization(repo, request_id, write, || {
                command.spawn().map_err(|e| {
                    AppError::new(
                        "GIT_UNAVAILABLE",
                        format!("Could not start Git at {}: {e}", executable.display()),
                    )
                })
            })?;
            spawn_span.complete();
            drop(spawn_span);
            let pid = match child.id() {
                Some(pid) => pid,
                None => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    return Err(AppError::new(
                        "PROCESS",
                        "Git exited before its process could be tracked.",
                    ));
                }
            };
            if let Err(error) = tree.attach_and_resume(pid, request_id, verb) {
                tree.terminate();
                let _ = child.kill().await;
                let _ = child.wait().await;
                return Err(error);
            }
            let mut execution_span = Span::begin(request_id, "execution", verb);
            self.observers
                .lock()
                .unwrap()
                .entry(request_id.to_owned())
                .or_default()
                .insert(pid);
            let _process = ProcessGuard {
                id: request_id.to_owned(),
                pid,
                processes: self.observers.clone(),
            };
            let stdin = child.stdin.take();
            let writer = tokio::spawn(async move {
                if let (Some(mut stdin), Some(input)) = (stdin, input) {
                    stdin.write_all(&input).await.map_err(AppError::io)?;
                    stdin.shutdown().await.map_err(AppError::io)?;
                }
                Ok::<(), AppError>(())
            });
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| AppError::new("PROCESS", "Missing Git output pipe."))?;
            let stderr = child
                .stderr
                .take()
                .ok_or_else(|| AppError::new("PROCESS", "Missing Git error pipe."))?;
            let out_tree = tree.clone();
            let err_tree = tree.clone();
            let out = tokio::spawn(async move { read_limited(stdout, out_tree).await });
            let err = tokio::spawn(async move { read_limited(stderr, err_tree).await });
            let timeout = Duration::from_secs(if write { 900 } else { 120 });
            let status = tokio::select! { biased;
                _ = token.cancelled() => { execution_span.outcome("cancelled"); total_span.outcome("cancelled"); tree.terminate(); let _ = child.kill().await; let _ = child.wait().await; Err(cancelled_error()) },
                status = child.wait() => status.map_err(AppError::io),
                _ = tokio::time::sleep(timeout) => { execution_span.outcome("timeout"); total_span.outcome("timeout"); tree.terminate(); let _ = child.kill().await; let _ = child.wait().await; Err(AppError::new("TIMEOUT", "Git timed out. Check authentication, signing tools and repository state before retrying.")) },
            };
            if let Ok(status) = &status {
                execution_span.output(None, None, status.code());
                execution_span.outcome(if status.success() { "ok" } else { "exit" });
            }
            drop(execution_span);
            let mut drain_span = Span::begin(request_id, "drain", verb);
            tree.terminate();
            let output = out.await.map_err(AppError::io)?;
            let errors = err.await.map_err(AppError::io)?;
            let written = writer.await.map_err(AppError::io)?;
            let stdout_bytes = output.as_ref().ok().map(Vec::len);
            let stderr_bytes = errors.as_ref().ok().map(Vec::len);
            let code = status.as_ref().ok().and_then(|status| status.code());
            drain_span.output(stdout_bytes, stderr_bytes, code);
            total_span.output(stdout_bytes, stderr_bytes, code);
            drain_span.complete();
            drop(drain_span);
            let status = status?;
            let stdout = output?;
            let stderr = errors?;
            if status.success() {
                written?;
            }
            total_span.outcome(if status.success() { "ok" } else { "exit" });
            Ok(ProcessOutput {
                code: status.code().unwrap_or(-1),
                stdout,
                stderr,
            })
        }
    }
    fn command(
        &self,
        executable: &Path,
        repo: &Repository,
        args: &[String],
        write: bool,
    ) -> tokio::process::Command {
        let mut command = tokio::process::Command::new(executable);
        command
            .current_dir(&repo.path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        sanitize_environment(
            command.as_std_mut(),
            write && repo.trusted,
            false,
            self.isolated_home.as_deref(),
        );
        command
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_PAGER", "cat")
            .env("GIT_EDITOR", "true")
            .env("GIT_SEQUENCE_EDITOR", "false")
            .env("GIT_MERGE_AUTOEDIT", "no")
            .env("GIT_OPTIONAL_LOCKS", if write { "1" } else { "0" });
        if !write {
            command.env("GIT_LITERAL_PATHSPECS", "1");
        }
        command.args([
            "--no-pager",
            "-c",
            "color.ui=false",
            "-c",
            "core.quotepath=false",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "diff.external=",
            "-c",
            "log.showSignature=false",
        ]);
        command.args(args);
        #[cfg(windows)]
        command.creation_flags(0x08000000 | 0x00000004);
        command
    }
}

pub(crate) fn supported_git(version: &str) -> bool {
    let Some(version) = version.strip_prefix("git version ") else {
        return false;
    };
    let mut parts = version.split('.');
    let major = parts.next().and_then(|part| part.parse::<u32>().ok());
    let minor = parts.next().and_then(|part| part.parse::<u32>().ok());
    matches!((major, minor), (Some(major), Some(minor)) if major > 2 || major == 2 && minor >= 38)
}

pub fn sanitize_environment(
    command: &mut std::process::Command,
    trusted: bool,
    interactive: bool,
    isolated_home: Option<&Path>,
) {
    for (key, value) in std::env::vars_os() {
        let name = key.to_string_lossy().to_ascii_uppercase();
        if name.starts_with("GIT_") {
            command.env_remove(&key);
            let auth = matches!(
                name.as_str(),
                "GIT_ASKPASS" | "GIT_SSH" | "GIT_SSH_COMMAND" | "GIT_SSH_VARIANT"
            );
            let editor = matches!(name.as_str(), "GIT_EDITOR" | "GIT_SEQUENCE_EDITOR");
            if trusted && isolated_home.is_none() && (auth || interactive && editor) {
                command.env(name, value);
            }
        }
    }
    if let Some(home) = isolated_home {
        command
            .env("HOME", home)
            .env("USERPROFILE", home)
            .env("XDG_CONFIG_HOME", home.join(".config"))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", home.join(".gitconfig"))
            .env("GCM_INTERACTIVE", "Never");
    }
}

pub fn redact(text: &str) -> String {
    let mut output = text.to_owned();
    for prefix in ["https://", "http://", "ssh://"] {
        let mut offset = 0;
        while let Some(found) = output[offset..].find(prefix) {
            let start = offset + found + prefix.len();
            let end = output[start..]
                .find(['/', '\n', '\r', ' ', '\t'])
                .map(|v| start + v)
                .unwrap_or(output.len());
            if let Some(at) = output[start..end].find('@') {
                output.replace_range(start..start + at, "[redacted]");
                offset = start + "[redacted]@".len();
            } else {
                offset = end;
            }
            if offset >= output.len() {
                break;
            }
        }
    }
    output
}
fn successful_bytes(output: ProcessOutput, write: bool) -> Result<Vec<u8>> {
    if output.code != 0 {
        let detail = String::from_utf8_lossy(if output.stderr.is_empty() {
            &output.stdout
        } else {
            &output.stderr
        });
        return Err(AppError::git(if detail.trim().is_empty() {
            format!("Git exited with code {}.", output.code)
        } else {
            redact(&detail)
        }));
    }
    if write && !output.stderr.is_empty() {
        let mut bytes = output.stdout;
        if !bytes.is_empty() {
            bytes.push(b'\n');
        }
        bytes.extend(output.stderr);
        Ok(redact(&String::from_utf8_lossy(&bytes)).into_bytes())
    } else {
        Ok(output.stdout)
    }
}
#[cfg(not(windows))]
async fn read_limited<R: AsyncRead + Unpin>(mut reader: R, tree: ProcessTree) -> Result<Vec<u8>> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 32768];
    loop {
        let read = reader.read(&mut chunk).await.map_err(AppError::io)?;
        if read == 0 {
            break;
        }
        if buffer.len() + read > MAX_OUTPUT {
            tree.terminate();
            return Err(AppError::new(
                "OUTPUT_LIMIT",
                "Git output exceeds 32 MiB. Narrow the query or select a smaller file.",
            ));
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
    Ok(buffer)
}

pub fn find_git() -> PathBuf {
    #[cfg(windows)]
    for base in [
        std::env::var_os("ProgramFiles"),
        std::env::var_os("ProgramFiles(x86)"),
    ]
    .into_iter()
    .flatten()
    {
        for relative in [
            "Git/cmd/git.exe",
            "Git/bin/git.exe",
            "Git/mingw64/bin/git.exe",
        ] {
            let path = Path::new(&base).join(relative);
            if path.is_absolute() && path.is_file() {
                return path;
            }
        }
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for directory in std::env::split_paths(&paths) {
            if !directory.is_absolute() {
                continue;
            }
            let path = directory.join(if cfg!(windows) { "git.exe" } else { "git" });
            if path.is_file() {
                return path;
            }
        }
    }
    std::env::temp_dir()
        .join("qgitgraph-missing-git")
        .join(if cfg!(windows) { "git.exe" } else { "git" })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cancellation_can_arrive_before_registration_and_is_bounded() {
        let service = GitService::new(None);
        service.cancel("before");
        assert_eq!(
            service.begin_request("before").err().unwrap().code,
            "CANCELLED"
        );
        assert!(service.begin_request("before").is_ok());
        for n in 0..1000 {
            service.cancel(&format!("pending-{n}"));
        }
        assert!(service.cancelled.lock().unwrap().len() <= 256);
    }
    #[test]
    fn process_guards_remove_only_their_own_pid_and_keep_order_deterministic() {
        let service = GitService::new(None);
        service
            .observers
            .lock()
            .unwrap()
            .insert("parallel".into(), HashSet::from([41, 12]));
        let first = ProcessGuard {
            id: "parallel".into(),
            pid: 12,
            processes: service.observers.clone(),
        };
        let second = ProcessGuard {
            id: "parallel".into(),
            pid: 41,
            processes: service.observers.clone(),
        };
        assert_eq!(service.active_processes("parallel"), vec![12, 41]);
        assert_eq!(service.active_process("parallel"), Some(12));
        drop(first);
        assert_eq!(service.active_processes("parallel"), vec![41]);
        drop(second);
        assert!(service.active_processes("parallel").is_empty());
        assert!(!service.observers.lock().unwrap().contains_key("parallel"));
    }
    #[test]
    fn nested_request_scopes_borrow_tokens_and_preserve_pending_cancellation() {
        let service = GitService::new(None);
        let owner = service.request_scope("nested").unwrap().unwrap();
        assert!(service.request_scope("nested").unwrap().is_none());
        assert_eq!(
            service.begin_request("nested").err().unwrap().code,
            "REQUEST"
        );
        service.cancel("nested");
        assert!(service.request_cancelled("nested"));
        assert_eq!(
            service.request_scope("nested").err().unwrap().code,
            "CANCELLED"
        );
        drop(owner);
        assert!(!service.request_cancelled("nested"));
        service.cancel("before-scope");
        assert!(service.request_cancelled("before-scope"));
        assert_eq!(
            service.check_request("before-scope").unwrap_err().code,
            "CANCELLED"
        );
        assert_eq!(
            service.request_scope("before-scope").err().unwrap().code,
            "CANCELLED"
        );
        assert!(!service.request_cancelled("before-scope"));
        assert!(service.request_scope("before-scope").unwrap().is_some());
        service.cancelled.lock().unwrap().push_back((
            "expired".into(),
            Instant::now() - CANCEL_TTL - Duration::from_secs(1),
        ));
        assert!(!service.request_cancelled("expired"));
    }
    #[tokio::test]
    async fn version_cache_checks_executable_metadata_and_preserves_unchanged_settings() {
        let directory = tempfile::tempdir().unwrap();
        let executable = directory
            .path()
            .join(if cfg!(windows) { "git.exe" } else { "git" });
        let other = directory
            .path()
            .join(if cfg!(windows) { "other.exe" } else { "other" });
        std::fs::write(&executable, b"not executable").unwrap();
        std::fs::write(&other, b"not executable").unwrap();
        let service = GitService::new(Some(executable.clone()));
        let repo = Repository {
            id: String::new(),
            path: directory.path().to_string_lossy().into_owned(),
            name: String::new(),
            git_dir: String::new(),
            common_dir: String::new(),
            head: None,
            branch: None,
            trusted: false,
            bare: false,
        };
        *service.version_cache.lock().unwrap() = Some(CachedVersion {
            executable: ExecutableIdentity::read(executable.clone()).unwrap(),
            version: "git version 2.47.0.windows.2\n".into(),
        });
        service.set_git_path(executable.to_str().unwrap()).unwrap();
        assert!(service.version_cache.lock().unwrap().is_some());
        assert!(service
            .version(&repo, "warm-version")
            .await
            .unwrap()
            .starts_with("git version "));
        let request = service.begin_request("cancel-warm-version").unwrap();
        service.cancel("cancel-warm-version");
        assert_eq!(
            service
                .version(&repo, "cancel-warm-version")
                .await
                .unwrap_err()
                .code,
            "CANCELLED"
        );
        drop(request);
        // Same path, changed size: a cached answer must not mask launch failure.
        std::fs::write(&executable, b"changed invalid executable size").unwrap();
        assert!(service.version(&repo, "changed-version").await.is_err());
        assert!(service.version_cache.lock().unwrap().is_none());
        *service.version_cache.lock().unwrap() = Some(CachedVersion {
            executable: ExecutableIdentity::read(executable.clone()).unwrap(),
            version: "git version 2.38.0\n".into(),
        });
        service.set_git_path(other.to_str().unwrap()).unwrap();
        assert!(service.version_cache.lock().unwrap().is_none());
    }
    async fn native_fixture() -> (tempfile::TempDir, GitService, Repository) {
        let directory = tempfile::tempdir_in(crate::sandbox::scratch()).unwrap();
        let home = directory.path().join("home");
        let root = directory.path().join("repository 中文 with spaces");
        std::fs::create_dir(&home).unwrap();
        std::fs::create_dir(&root).unwrap();
        std::fs::write(home.join(".gitconfig"), b"").unwrap();
        let service = GitService::isolated(None, home);
        let path = crate::state::display_path(&std::fs::canonicalize(&root).unwrap());
        let repo = Repository {
            id: path.clone(),
            path: path.clone(),
            name: "Native authorization fixture".into(),
            git_dir: Path::new(&path).join(".git").to_string_lossy().into_owned(),
            common_dir: Path::new(&path).join(".git").to_string_lossy().into_owned(),
            head: None,
            branch: Some("main".into()),
            trusted: true,
            bare: false,
        };
        for args in [
            vec!["init", "--quiet", "--initial-branch=main", "--template="],
            vec![
                "-c",
                "user.name=Native Fixture",
                "-c",
                "user.email=native@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--quiet",
                "--allow-empty",
                "--message=fixture",
            ],
        ] {
            service
                .run(
                    &repo,
                    "prepare-native-fixture",
                    crate::state::args(&args),
                    true,
                )
                .await
                .unwrap();
        }
        (directory, service, repo)
    }

    fn publish(service: &GitService, repo: &Repository) -> u64 {
        service.publish_native_repository(
            repo,
            Some(
                crate::authority::RepositoryIdentity::capture(repo)
                    .unwrap()
                    .0,
            ),
        )
    }

    #[tokio::test]
    async fn native_binding_rejects_json_authority_and_repo_or_common_directory_substitution() {
        let (_fixture, service, repo) = native_fixture().await;
        service.require_native_authorization();
        let json = serde_json::json!({"id":repo.id,"path":repo.path,"name":"forged", "gitDir":repo.git_dir,"commonDir":repo.common_dir,"head":null,"branch":null,"trusted":true,"bare":false,"epoch":999999});
        let forged: Repository = serde_json::from_value(json).unwrap();
        assert_eq!(
            service
                .run(
                    &forged,
                    "json-authority",
                    crate::state::args(&["update-ref", "refs/heads/forged", "HEAD"]),
                    true
                )
                .await
                .unwrap_err()
                .code,
            "AUTHORIZATION_CHANGED"
        );
        publish(&service, &repo);
        let _owner = service.begin_request("repo-bound").unwrap();
        service
            .bind_repository_request(&repo, "repo-bound", true)
            .unwrap();
        let mut wrong_common = repo.clone();
        wrong_common.common_dir = repo.path.clone();
        let mut wrong_repo = repo.clone();
        wrong_repo.id.push_str("-other");
        let mut wrong_git = repo.clone();
        wrong_git.git_dir = repo.path.clone();
        for replacement in [wrong_common, wrong_repo, wrong_git] {
            assert_eq!(
                service
                    .run(
                        &replacement,
                        "repo-bound",
                        crate::state::args(&["update-ref", "refs/heads/forged", "HEAD"]),
                        true
                    )
                    .await
                    .unwrap_err()
                    .code,
                "AUTHORIZATION_CHANGED"
            );
            assert!(service.active_processes("repo-bound").is_empty());
        }
        assert!(!Path::new(&repo.git_dir).join("refs/heads/forged").exists());
    }

    #[tokio::test]
    async fn native_revoke_stops_transaction_queue_and_regrant_never_revives_old_request() {
        let (_fixture, service, repo) = native_fixture().await;
        let epoch = publish(&service, &repo);
        let _owner = service.begin_request("queued-native-transaction").unwrap();
        service
            .bind_repository_request(&repo, "queued-native-transaction", true)
            .unwrap();
        let blocker = service.transaction(&repo.common_dir).await;
        let queued = service.repository_transaction(&repo, "queued-native-transaction");
        tokio::pin!(queued);
        tokio::select! {
            _ = &mut queued => panic!("transaction must still be queued"),
            _ = tokio::time::sleep(Duration::from_millis(25)) => {},
        }
        let mut revoked = repo.clone();
        revoked.trusted = false;
        assert!(publish(&service, &revoked) > epoch);
        assert!(publish(&service, &repo) > epoch);
        drop(blocker);
        assert_eq!(queued.await.err().unwrap().code, "CANCELLED");
        assert!(service
            .active_processes("queued-native-transaction")
            .is_empty());
        assert_eq!(
            service
                .run(
                    &repo,
                    "queued-native-transaction",
                    crate::state::args(&["update-ref", "refs/heads/late", "HEAD"]),
                    true
                )
                .await
                .unwrap_err()
                .code,
            "CANCELLED"
        );
        assert!(!Path::new(&repo.git_dir).join("refs/heads/late").exists());
        service
            .run(
                &repo,
                "new-native-epoch",
                crate::state::args(&["update-ref", "refs/heads/new-epoch", "HEAD"]),
                true,
            )
            .await
            .unwrap();
        assert!(Path::new(&repo.git_dir)
            .join("refs/heads/new-epoch")
            .exists());
    }

    #[tokio::test]
    async fn native_revoke_stops_process_slot_queue_and_later_steps_without_rollback() {
        let (_fixture, service, repo) = native_fixture().await;
        publish(&service, &repo);
        let _owner = service.begin_request("native-multi-step").unwrap();
        service
            .bind_repository_request(&repo, "native-multi-step", true)
            .unwrap();
        service
            .run(
                &repo,
                "native-multi-step",
                crate::state::args(&["update-ref", "refs/heads/first-step", "HEAD"]),
                true,
            )
            .await
            .unwrap();
        let slots = service.slots.clone().acquire_many_owned(6).await.unwrap();
        let queued = service.run(
            &repo,
            "native-multi-step",
            crate::state::args(&["update-ref", "refs/heads/second-step", "HEAD"]),
            true,
        );
        tokio::pin!(queued);
        tokio::select! {
            _ = &mut queued => panic!("child must wait for a process slot"),
            _ = tokio::time::sleep(Duration::from_millis(25)) => {},
        }
        let mut revoked = repo.clone();
        revoked.trusted = false;
        publish(&service, &revoked);
        publish(&service, &repo);
        drop(slots);
        assert_eq!(queued.await.unwrap_err().code, "CANCELLED");
        assert!(Path::new(&repo.git_dir)
            .join("refs/heads/first-step")
            .exists());
        assert!(!Path::new(&repo.git_dir)
            .join("refs/heads/second-step")
            .exists());
        assert!(service.active_processes("native-multi-step").is_empty());
    }

    #[tokio::test]
    async fn native_revoke_cancels_only_bound_repo_not_sibling_worktree_with_same_common_dir() {
        let (fixture, service, repo) = native_fixture().await;
        let linked_path = fixture.path().join("linked worktree");
        service
            .run(
                &repo,
                "prepare-native-linked",
                vec![
                    "worktree".into(),
                    "add".into(),
                    "--quiet".into(),
                    "-b".into(),
                    "linked".into(),
                    linked_path.to_string_lossy().into_owned(),
                ],
                true,
            )
            .await
            .unwrap();
        let mut linked = repo.clone();
        linked.path = crate::state::display_path(&std::fs::canonicalize(&linked_path).unwrap());
        linked.id = linked.path.clone();
        let output = service
            .run(
                &linked,
                "discover-native-linked",
                crate::state::args(&[
                    "rev-parse",
                    "--path-format=absolute",
                    "--absolute-git-dir",
                    "--git-common-dir",
                ]),
                false,
            )
            .await
            .unwrap();
        let directories: Vec<_> = output.lines().collect();
        linked.git_dir = directories[0].into();
        linked.common_dir = directories[1].into();
        assert_eq!(
            std::fs::canonicalize(&linked.common_dir).unwrap(),
            std::fs::canonicalize(&repo.common_dir).unwrap()
        );
        publish(&service, &repo);
        publish(&service, &linked);
        let _first = service.begin_request("revoke-first-worktree").unwrap();
        let _second = service.begin_request("preserve-linked-worktree").unwrap();
        service
            .bind_repository_request(&repo, "revoke-first-worktree", true)
            .unwrap();
        service
            .bind_repository_request(&linked, "preserve-linked-worktree", true)
            .unwrap();
        let mut revoked = repo.clone();
        revoked.trusted = false;
        publish(&service, &revoked);
        assert!(service.request_cancelled("revoke-first-worktree"));
        assert!(!service.request_cancelled("preserve-linked-worktree"));
        service.check_request("preserve-linked-worktree").unwrap();
        service
            .run(
                &linked,
                "preserve-linked-worktree",
                crate::state::args(&["update-ref", "refs/heads/linked-still-authorized", "HEAD"]),
                true,
            )
            .await
            .unwrap();
        assert!(Path::new(&repo.git_dir)
            .join("refs/heads/linked-still-authorized")
            .exists());
    }

    #[tokio::test]
    async fn native_identity_recheck_rejects_replaced_administration_before_next_child() {
        let (_fixture, service, repo) = native_fixture().await;
        publish(&service, &repo);
        let _owner = service.begin_request("native-identity-recheck").unwrap();
        service
            .bind_repository_request(&repo, "native-identity-recheck", true)
            .unwrap();
        let original = Path::new(&repo.path).join("original-git");
        std::fs::rename(&repo.git_dir, &original).unwrap();
        std::fs::create_dir(&repo.git_dir).unwrap();
        assert_eq!(
            service
                .run(
                    &repo,
                    "native-identity-recheck",
                    crate::state::args(&["update-ref", "refs/heads/replaced", "HEAD"]),
                    true
                )
                .await
                .unwrap_err()
                .code,
            "AUTHORIZATION_CHANGED"
        );
        assert!(service
            .active_processes("native-identity-recheck")
            .is_empty());
        std::fs::remove_dir(&repo.git_dir).unwrap();
        std::fs::rename(original, &repo.git_dir).unwrap();
    }

    async fn wait_for_native_marker(path: &Path) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while !path.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("Git fixture must enter the gated phase");
    }

    fn native_hook(repo: &Repository, name: &str, script: &str) {
        let path = Path::new(&repo.git_dir).join("hooks").join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[tokio::test]
    async fn native_revoke_terminates_only_its_running_managed_child_and_preserves_other_requests()
    {
        let (_fixture, service, repo) = native_fixture().await;
        let ready = Path::new(&repo.path).join("managed-ready");
        native_hook(&repo, "pre-commit", "#!/bin/sh\nprintf ready > managed-ready\nwhile ! test -f managed-release; do sleep 0.02; done\n");
        publish(&service, &repo);
        let _owner = service.begin_request("native-running-child").unwrap();
        service
            .bind_repository_request(&repo, "native-running-child", true)
            .unwrap();
        let independent = service.begin_request("native-unrelated-request").unwrap();
        let running_service = service.clone();
        let running_repo = repo.clone();
        let running = tokio::spawn(async move {
            running_service
                .run(
                    &running_repo,
                    "native-running-child",
                    crate::state::args(&[
                        "-c",
                        "user.name=Native Fixture",
                        "-c",
                        "user.email=native@example.invalid",
                        "-c",
                        "commit.gpgsign=false",
                        "commit",
                        "--quiet",
                        "--allow-empty",
                        "--message=must stop",
                    ]),
                    true,
                )
                .await
        });
        wait_for_native_marker(&ready).await;
        assert!(!service.active_processes("native-running-child").is_empty());
        let mut revoked = repo.clone();
        revoked.trusted = false;
        publish(&service, &revoked);
        let error = tokio::time::timeout(Duration::from_secs(5), running)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert_eq!(error.code, "CANCELLED");
        assert!(service.active_processes("native-running-child").is_empty());
        assert!(!service.request_cancelled("native-unrelated-request"));
        std::fs::write(Path::new(&repo.path).join("managed-release"), b"release").unwrap();
        drop(independent);
    }

    #[tokio::test]
    async fn native_revoke_does_not_force_kill_an_authorized_detached_external_process() {
        let (fixture, service, repo) = native_fixture().await;
        publish(&service, &repo);
        let _owner = service.begin_request("native-external-handoff").unwrap();
        service
            .bind_repository_request(&repo, "native-external-handoff", true)
            .unwrap();
        let ready = fixture.path().join("external-ready");
        let release = fixture.path().join("external-release");
        #[cfg(windows)]
        let mut command = {
            let executable = PathBuf::from(std::env::var_os("WINDIR").unwrap())
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe");
            let mut command = std::process::Command::new(executable);
            command.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"])
                .arg(format!("[IO.File]::WriteAllText('{}','ready'); while (-not (Test-Path -LiteralPath '{}')) {{ Start-Sleep -Milliseconds 20 }}", ready.display(), release.display()));
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
            command
        };
        #[cfg(not(windows))]
        let mut command = {
            let mut command = std::process::Command::new("/bin/sh");
            command
                .args([
                    "-c",
                    "printf ready > \"$1\"; while ! test -f \"$2\"; do sleep 0.02; done",
                    "external-fixture",
                ])
                .arg(&ready)
                .arg(&release);
            command
        };
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = service
            .with_repository_authorization(&repo, "native-external-handoff", true, || {
                command.spawn().map_err(AppError::io)
            })
            .unwrap();
        wait_for_native_marker(&ready).await;
        assert!(service
            .active_processes("native-external-handoff")
            .is_empty());
        let mut revoked = repo.clone();
        revoked.trusted = false;
        publish(&service, &revoked);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            child.try_wait().unwrap().is_none(),
            "external user-controlled processes must not be killed by revocation"
        );
        std::fs::write(release, b"user finished").unwrap();
        assert!(child.wait().unwrap().success());
    }

    #[tokio::test]
    async fn native_directory_grant_identity_is_rechecked_even_when_repository_itself_is_unchanged()
    {
        let (fixture, service, repo) = native_fixture().await;
        let scope = fixture.path().join("scope");
        std::fs::create_dir(&scope).unwrap();
        let nested = scope.join("nested");
        std::fs::create_dir(&nested).unwrap();
        let policy = Arc::new(crate::trust::TrustService::load(
            &fixture.path().join("policy"),
            &[],
            &mut Vec::new(),
        ));
        policy
            .directory_rule(scope.to_str().unwrap(), true)
            .unwrap();
        let moved = scope.join("repository");
        std::fs::rename(&repo.path, &moved).unwrap();
        let mut current = repo.clone();
        current.path = crate::state::display_path(&std::fs::canonicalize(&moved).unwrap());
        current.id = current.path.clone();
        current.git_dir = moved.join(".git").to_string_lossy().into_owned();
        current.common_dir = current.git_dir.clone();
        service.set_trust_policy(policy);
        publish(&service, &current);
        let _owner = service.begin_request("native-parent-identity").unwrap();
        service
            .bind_repository_request(&current, "native-parent-identity", true)
            .unwrap();
        service.check_request("native-parent-identity").unwrap();
        let previous_scope = fixture.path().join("previous-scope");
        std::fs::rename(&scope, &previous_scope).unwrap();
        std::fs::create_dir(&scope).unwrap();
        std::fs::rename(previous_scope.join("repository"), &moved).unwrap();
        assert_eq!(
            service
                .check_request("native-parent-identity")
                .unwrap_err()
                .code,
            "AUTHORIZATION_CHANGED"
        );
        assert!(service.request_cancelled("native-parent-identity"));
    }

    #[test]
    fn redacts_url_credentials_without_corrupting_non_ascii_text() {
        assert_eq!(
            redact("失败 https://user:secret@example.com/repo"),
            "失败 https://[redacted]@example.com/repo"
        );
        assert_eq!(
            redact("ssh://person@host/repo"),
            "ssh://[redacted]@host/repo"
        );
    }
}
