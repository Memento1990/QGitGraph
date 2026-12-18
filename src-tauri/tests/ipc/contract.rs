//! No app, AppState, filesystem, Git process or Tauri runtime. The Node driver sends
//! the real DesktopHost wire payloads on stdin and checks the typed replies on stdout.
use crate::{
    error::{AppError, Result},
    git::{actions, parse, read, GitService},
    model::*,
    performance::{ActiveSpan, PerformanceData, SpanData},
    settings,
    state::{self, RepositorySummary},
};
use serde::Deserialize;
use serde_json::{json, Value};

#[path = "samples.rs"]
mod samples;
use samples::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    name: String,
    args: Value,
    case: String,
}

// The driver compares every signature below to the actual #[tauri::command]
// (excluding injected State/AppHandle). Only the outer invoke envelope is new:
// nested DTOs, validators, error and success serialization are the production ones.
fn reply(call: Call) -> Result<Value> {
    let case = call.case.as_str();
    macro_rules! contracts {
        ($($cmd:ident($($field:ident: $ty:ty),* $(,)?) -> $out:ty $body:block)*) => {
            match call.name.as_str() {
                $(stringify!($cmd) => {
                    #[derive(Deserialize)]
                    #[serde(rename_all="camelCase", deny_unknown_fields)]
                    struct Args { $($field: $ty),* }
                    let Args { $($field),* } = serde_json::from_value::<Args>(call.args)
                        .map_err(|err| AppError::new("INVALID_ARGS", err.to_string()))?;
                    Ok(serde_json::to_value::<&$out>(&$body).unwrap())
                })*
                _ => panic!("missing contract for {}",call.name),
            }
        };
    }
    contracts! {
        diagnostics() -> Diagnostics {
            Diagnostics {
                app_version: env!("CARGO_PKG_VERSION").into(),
                git_version: None,
                git_path: None,
                platform: "contract".into(),
                config_directory: None,
                warnings: vec![],
                performance_enabled: false,
            }
        }
        get_performance_data(clear: Option<bool>) -> PerformanceData {
            assert_eq!(clear, Some(false));
            performance()
        }
        load_state() -> PersistedState {
            settings::migrate(PersistedState::default())?
        }
        save_state(value: PersistedState) -> () {
            let migrated = settings::migrate(value)?;
            assert_eq!(migrated.settings["language"], "system");
        }
        pick_repository(purpose: Option<RepositoryPickerPurpose>) -> Option<String> {
            match purpose.unwrap() {
                RepositoryPickerPurpose::Directory => Some(ROOT.into()),
                RepositoryPickerPurpose::Repository => None,
            }
        }
        open_repository(
            path: String,
            request_id: Option<String>,
            scope_root: Option<String>,
        ) -> Repository {
            assert_eq!(path, REPO);
            assert_eq!(scope_root.as_deref(), Some(ROOT));
            assert_eq!(request_id.as_deref(), Some(ID));
            repo()
        }
        probe_repository(
            candidate: RepositoryCandidate,
            scope_root: String,
            request_id: String,
        ) -> RepositorySummary {
            assert_eq!(scope_root, ROOT);
            assert_eq!(request_id, ID);
            assert_eq!(candidate.path, REPO);
            assert_eq!(candidate.components, ["demo"]);
            assert_eq!(candidate.marker, RepositoryMarker::GitFile);
            state::repository_summary(&repo(), false, None)
        }
        deactivate_repository(request_id: Option<String>) -> () {
            assert!(request_id.is_none());
        }
        trust_repository(repo_id: String, trusted: bool) -> () {
            assert_eq!(repo_id, REPO);
            assert!(!trusted);
        }
        get_trust_state(repo_id: Option<String>) -> NativeTrustState {
            assert!(repo_id.is_none());
            trust()
        }
        set_directory_trust(path: String, trusted: bool) -> NativeTrustState {
            assert_eq!(path, ROOT);
            assert!(!trusted);
            trust()
        }
        set_repository_trust(
            repo_id: String,
            decision: RepositoryTrustDecision,
        ) -> NativeTrustState {
            assert_eq!(repo_id, REPO);
            assert_eq!(decision, RepositoryTrustDecision::Deny);
            trust()
        }
        discover_repositories(
            path: String,
            depth: usize,
            request_id: Option<String>,
        ) -> RepositoryDiscovery {
            assert_eq!(path, ROOT);
            assert_eq!(depth, 2);
            assert_eq!(request_id.as_deref(), Some(ID));
            RepositoryDiscovery {
                root: path,
                repositories: vec![RepositoryCandidate {
                    path: REPO.into(),
                    components: vec!["demo".into()],
                    marker: RepositoryMarker::GitFile,
                }],
                complete: false,
                limit: Some("entries".into()),
                warnings: vec![DiscoveryWarning {
                    code: "LIMIT".into(),
                    count: 1,
                }],
                directories: 1,
                entries: 2,
            }
        }
        get_refs(repo_id: String, request_id: String) -> Vec<GitRef> {
            ids(&repo_id, &request_id);
            refs()
        }
        get_history(query: HistoryQuery) -> HistoryPage {
            if case == "cancelled" {
                let service = GitService::new(Some("never-executed".into()));
                service.cancel(&query.request_id);
                let _guard = service.begin_request(&query.request_id)?;
            }
            history(query)?
        }
        get_working_state(repo_id: String, request_id: String) -> WorkingState {
            ids(&repo_id, &request_id);
            working("normal")
        }
        get_commit_detail(
            repo_id: String,
            oid: String,
            request_id: String,
            parent: Option<String>,
        ) -> CommitDetail {
            ids(&repo_id, &request_id);
            assert_eq!(oid, oid_a());
            assert_eq!(parent, Some(oid_b()));
            CommitDetail {
                commit: commits().remove(0),
                body: "多行\nbody".into(),
                committer: "C".into(),
                committer_email: String::new(),
                signature: signature(),
                files: files(),
                base: parent,
            }
        }
        compare_commits(query: ComparisonQuery) -> Vec<ChangedFile> {
            ids(&query.repo_id, &query.request_id);
            assert!(query.base.is_none());
            read::validate_revision(&query.target)?;
            files()
        }
        get_diff(query: DiffQuery) -> DiffResult {
            diff(query, None, case)?
        }
        get_diff_patch(query: DiffQuery) -> DiffResult {
            diff(query, None, case)?
        }
        get_file_content(query: DiffQuery, side: String) -> DiffResult {
            diff(query, Some(side), case)?
        }
        get_stashes(repo_id: String, request_id: String) -> Vec<Stash> {
            ids(&repo_id, &request_id);
            vec![stash()]
        }
        get_remotes(repo_id: String, request_id: String) -> Vec<Remote> {
            ids(&repo_id, &request_id);
            vec![remote()]
        }
        get_repo_config(repo_id: String, request_id: String) -> RepoConfig {
            ids(&repo_id, &request_id);
            RepoConfig {
                user_name: "A".into(),
                user_email: String::new(),
                global_user_name: String::new(),
                global_user_email: String::new(),
                signing_key: String::new(),
                sign_commits: false,
            }
        }
        git_action(action: GitAction) -> ActionResult {
            action_result(action, case)?
        }
        cancel_request(request_id: String) -> () {
            assert_eq!(request_id, ID);
        }
        open_terminal(repo_id: String) -> () {
            assert_eq!(repo_id, REPO);
        }
        open_editor(repo_id: String, path: String) -> () {
            assert_eq!(repo_id, REPO);
            read::validate_path(&path)?;
        }
        external_diff(query: DiffQuery) -> () {
            check_diff(&query)?;
        }
        open_url(url: String) -> () {
            assert_eq!(url, "https://example.invalid/");
        }
        copy_text(text: String) -> () {
            assert_eq!(text, "中文\n\t");
        }
        export_config(repo_id: Option<String>) -> bool {
            assert!(repo_id.is_none());
            false
        }
        import_config() -> Option<ConfigImport> {
            if case == "empty" {
                None
            } else {
                let (settings, warnings) = settings::shared_settings(&json!({"theme":"light"}))?;
                Some(ConfigImport {
                    version: 2,
                    settings,
                    warnings,
                })
            }
        }
        get_snapshot(repo_id: String, request_id: String) -> RepositorySnapshot {
            ids(&repo_id, &request_id);
            snapshot(case)?
        }
        get_tag_detail(repo_id: String, target: String, request_id: String) -> TagDetail {
            ids(&repo_id, &request_id);
            assert_eq!(target, "refs/tags/v1");
            TagDetail {
                name: "v1".into(),
                r#ref: target,
                oid: oid_b(),
                target_oid: oid_a(),
                target_type: "commit".into(),
                annotated: true,
                tagger: "T".into(),
                email: String::new(),
                timestamp: None,
                message: "tag".into(),
                signature: signature(),
            }
        }
        get_stash_detail(
            repo_id: String,
            selector: String,
            request_id: String,
        ) -> StashDetail {
            ids(&repo_id, &request_id);
            assert_eq!(selector, stash().selector);
            StashDetail {
                selector,
                oid: oid_a(),
                base: oid_b(),
                index: oid_c(),
                untracked: None,
                message: "stash".into(),
                timestamp: 1,
            }
        }
        get_containment(repo_id: String, oid: String, request_id: String) -> Containment {
            ids(&repo_id, &request_id);
            assert_eq!(oid, oid_a());
            Containment {
                oid,
                head: true,
                refs: refs(),
            }
        }
        get_submodules(repo_id: String, request_id: String) -> Vec<SubmoduleInfo> {
            ids(&repo_id, &request_id);
            vec![SubmoduleInfo {
                path: "module".into(),
                name: "module".into(),
                url: String::new(),
                initialized: false,
                head: None,
                index_oid: Some(oid_a()),
                modified: false,
                untracked: false,
            }]
        }
        verify_signature(query: VerifyQuery) -> VerificationResult {
            ids(&query.repo_id, &query.request_id);
            assert_eq!(query.kind, "commit");
            assert_eq!(query.target, oid_a());
            VerificationResult {
                kind: query.kind,
                oid: query.target,
                status: "unsigned".into(),
                signer: String::new(),
                key: String::new(),
                output: String::new(),
            }
        }
        archive_ref(query: ArchiveQuery) -> bool {
            ids(&query.repo_id, &query.request_id);
            assert_eq!(query.format, "zip");
            assert_eq!(query.prefix.as_deref(), Some("demo/"));
            assert_eq!(query.target, oid_a());
            false
        }
        open_snapshot(query: DiffQuery, side: String) -> () {
            check_diff(&query)?;
            assert_eq!(side, "new");
        }
    }
}

#[tokio::test]
#[ignore = "stdin protocol: use node scripts/ipc-contract.mjs"]
async fn desktop_wire() {
    check_scheduler().await;
    let calls: Vec<Call> = serde_json::from_reader(std::io::stdin().lock()).unwrap();
    assert_eq!(
        calls
            .iter()
            .map(|call| &call.name)
            .collect::<std::collections::HashSet<_>>()
            .len(),
        41
    );
    let replies: Vec<_> = calls
        .into_iter()
        .map(|call| {
            let name = call.name.clone();
            let result = reply(call);
            json!({"name":name,"result":result})
        })
        .collect();
    println!("IPC_JSON:{}", serde_json::to_string(&replies).unwrap());
}

// No timers or workers. Poll the real transactions once before cancellation so
// this fails if worktree writes stop sharing a common-dir gate.
async fn check_scheduler() {
    let service = GitService::new(Some("never-executed".into()));
    let primary = repo();
    let linked = Repository {
        id: "linked".into(),
        ..repo()
    };
    let other = Repository {
        id: "independent".into(),
        common_dir: "other".into(),
        ..repo()
    };
    let _writer = service.begin_request("writer").unwrap();
    let lock = service
        .repository_transaction(&primary, "writer")
        .await
        .unwrap();
    let owner = service.begin_request("waiting").unwrap();
    let waiting = service.repository_transaction(&linked, "waiting");
    tokio::pin!(waiting);
    tokio::select! { biased;
        _ = &mut waiting => panic!("shared write was not queued"),
        _ = std::future::ready(()) => {}
    }
    let _independent = service.begin_request("independent").unwrap();
    tokio::select! { biased;
        result = service.repository_transaction(&other, "independent") => drop(result.unwrap()),
        _ = std::future::ready(()) => panic!("unrelated write blocked"),
    }
    service.cancel("waiting");
    tokio::select! { biased;
        result = &mut waiting => assert_eq!(result.unwrap_err().code, "CANCELLED"),
        _ = std::future::ready(()) => panic!("cancelled request remained queued"),
    }
    drop(owner);
    assert!(!service.request_cancelled("waiting"));
    service.check_request("writer").unwrap();
    drop(lock);
    let _retry = service.begin_request("waiting").unwrap();
    tokio::select! { biased;
        result = service.repository_transaction(&linked, "waiting") => drop(result.unwrap()),
        _ = std::future::ready(()) => panic!("transaction gate was not released"),
    }
}
