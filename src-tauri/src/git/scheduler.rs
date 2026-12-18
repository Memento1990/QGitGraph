//! Request ownership, pre-registration cancellation, common-directory writes and process slots.
use super::{authorization::NativeAuthorization, GitService};
use crate::{
    error::{AppError, Result},
    model::Repository,
    performance::Span,
};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{OwnedMutexGuard, SemaphorePermit};
use tokio_util::sync::CancellationToken;

pub(super) const CANCEL_TTL: Duration = Duration::from_secs(30);

pub struct RequestGuard {
    id: String,
    tasks: Arc<Mutex<HashMap<String, CancellationToken>>>,
    authorization: Arc<Mutex<NativeAuthorization>>,
}
impl Drop for RequestGuard {
    fn drop(&mut self) {
        // 注册与释放的锁顺序一致；旧 owner 不能留下可借用的授权绑定。
        if let Ok(mut tasks) = self.tasks.lock() {
            tasks.remove(&self.id);
            self.authorization.lock().unwrap().release(&self.id);
        }
    }
}

impl GitService {
    pub fn begin_request(&self, request_id: &str) -> Result<RequestGuard> {
        self.register_request(request_id, false)?
            .1
            .ok_or_else(|| AppError::new("REQUEST", "The request is already running."))
    }
    /// A public query may be invoked directly by Rust callers or inside an IPC
    /// request. Keep one owner around an entire joined query, borrowing an
    /// already registered token rather than letting its first child remove it.
    pub(crate) fn request_scope(&self, request_id: &str) -> Result<Option<RequestGuard>> {
        self.register_request(request_id, true)
            .map(|(_, guard)| guard)
    }
    pub(super) fn register_request(
        &self,
        request_id: &str,
        allow_existing: bool,
    ) -> Result<(CancellationToken, Option<RequestGuard>)> {
        valid_request(request_id)?;
        let mut tasks = self.tasks.lock().unwrap();
        if let Some(token) = tasks.get(request_id) {
            return if allow_existing && !token.is_cancelled() {
                Ok((token.clone(), None))
            } else if allow_existing {
                Err(cancelled_error())
            } else {
                Err(AppError::new("REQUEST", "The request is already running."))
            };
        }
        if tasks.len() >= 128 {
            return Err(AppError::new("BUSY", "Too many pending requests."));
        }
        let mut cancelled = self.cancelled.lock().unwrap();
        trim_cancelled(&mut cancelled);
        if let Some(index) = cancelled.iter().position(|(id, _)| id == request_id) {
            cancelled.remove(index);
            return Err(cancelled_error());
        }
        let token = CancellationToken::new();
        tasks.insert(request_id.to_owned(), token.clone());
        Ok((
            token,
            Some(RequestGuard {
                id: request_id.to_owned(),
                tasks: self.tasks.clone(),
                authorization: self.authorization.clone(),
            }),
        ))
    }
    pub fn cancel(&self, request_id: &str) {
        if valid_request(request_id).is_err() {
            return;
        }
        self.invalidate_clean_request(request_id);
        let tasks = self.tasks.lock().unwrap();
        if let Some(token) = tasks.get(request_id) {
            token.cancel();
            return;
        }
        let mut pending = self.cancelled.lock().unwrap();
        trim_cancelled(&mut pending);
        pending.retain(|(id, _)| id != request_id);
        if pending.len() >= 256 {
            pending.pop_front();
        }
        pending.push_back((request_id.to_owned(), Instant::now()));
    }
    /// Also observes a cancel that arrived before registration, without consuming
    /// its tombstone. CPU-only loops can use check_request between batches.
    pub fn request_cancelled(&self, request_id: &str) -> bool {
        let tasks = self.tasks.lock().unwrap();
        if let Some(token) = tasks.get(request_id) {
            return token.is_cancelled();
        }
        let mut cancelled = self.cancelled.lock().unwrap();
        trim_cancelled(&mut cancelled);
        cancelled.iter().any(|(id, _)| id == request_id)
    }
    pub fn cancel_all(&self) {
        self.invalidate_all_clean_previews();
        for token in self.tasks.lock().unwrap().values() {
            token.cancel();
        }
    }
    pub async fn transaction_for(
        &self,
        repo_id: &str,
        request_id: &str,
    ) -> Result<OwnedMutexGuard<()>> {
        let token = self
            .tasks
            .lock()
            .unwrap()
            .get(request_id)
            .cloned()
            .ok_or_else(|| AppError::new("REQUEST", "The request has not been registered."))?;
        let mutex = self.transaction_mutex(repo_id);
        let guard = tokio::select! { biased;
            _ = token.cancelled() => return Err(cancelled_error()),
            guard = mutex.lock_owned() => guard,
        };
        self.check_request(request_id)?;
        Ok(guard)
    }
    fn transaction_mutex(&self, repo_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.transactions
            .lock()
            .unwrap()
            .entry(repo_id.to_owned())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }
    pub async fn transaction(&self, repo_id: &str) -> OwnedMutexGuard<()> {
        self.transaction_mutex(repo_id).lock_owned().await
    }
    pub async fn repository_transaction(
        &self,
        repo: &Repository,
        request_id: &str,
    ) -> Result<OwnedMutexGuard<()>> {
        self.bind_repository_request(repo, request_id, false)?;
        let guard = self.transaction_for(&repo.common_dir, request_id).await?;
        self.check_repository_authorization(repo, request_id, false)?;
        Ok(guard)
    }

    pub(super) async fn acquire_slot(
        &self,
        token: &CancellationToken,
        request_id: &str,
        verb: &'static str,
        total_span: &mut Span,
    ) -> Result<SemaphorePermit<'_>> {
        let mut queue_span = Span::begin(request_id, "queue", verb);
        let permit = tokio::select! { biased;
            _ = token.cancelled() => { queue_span.outcome("cancelled"); total_span.outcome("cancelled"); return Err(cancelled_error()); },
            permit = self.slots.acquire() => permit.map_err(|_| AppError::new("CLOSED", "Application is closing."))?,
        };
        queue_span.complete();
        drop(queue_span);
        if token.is_cancelled() {
            total_span.outcome("cancelled");
            return Err(cancelled_error());
        }
        Ok(permit)
    }
}

pub(super) fn valid_request(id: &str) -> Result<()> {
    if id.is_empty() || id.len() > 128 || id.chars().any(char::is_control) {
        Err(AppError::new("REQUEST", "Invalid request identifier."))
    } else {
        Ok(())
    }
}
fn trim_cancelled(values: &mut VecDeque<(String, Instant)>) {
    while values
        .front()
        .is_some_and(|(_, at)| at.elapsed() > CANCEL_TTL)
    {
        values.pop_front();
    }
}
pub(super) fn cancelled_error() -> AppError {
    AppError::new("CANCELLED", "Operation cancelled. Writes are not rolled back; refresh and inspect the repository before continuing.")
}
