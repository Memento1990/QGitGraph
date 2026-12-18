use super::*;

pub(super) const ROOT: &str = "contract";
pub(super) const REPO: &str = "contract/demo";
pub(super) const ID: &str = "ipc-01";
pub(super) fn oid_a() -> String {
    "a".repeat(40)
}
pub(super) fn oid_b() -> String {
    "b".repeat(40)
}
pub(super) fn oid_c() -> String {
    "c".repeat(40)
}
pub(super) fn ids(repo_id: &str, request: &str) {
    assert_eq!((repo_id, request), (REPO, ID));
}

pub(super) fn repo() -> Repository {
    Repository {
        id: REPO.into(),
        path: REPO.into(),
        name: "demo".into(),
        git_dir: "admin".into(),
        common_dir: "shared".into(),
        head: Some(oid_a()),
        branch: Some("功能".into()),
        trusted: false,
        bare: false,
    }
}
pub(super) fn trust() -> NativeTrustState {
    NativeTrustState {
        version: 1,
        rules: vec![TrustRule {
            path: REPO.into(),
            kind: "repository".into(),
            decision: "deny".into(),
        }],
        repositories: vec![RepositoryTrust {
            repo_id: REPO.into(),
            path: REPO.into(),
            trusted: false,
            source: "repository-deny".into(),
            rule_path: Some(REPO.into()),
            epoch: 7,
        }],
    }
}
pub(super) fn performance() -> PerformanceData {
    PerformanceData {
        schema_version: 1,
        enabled: true,
        capacity: 2000,
        sequence: 2,
        dropped: 0,
        spans: vec![SpanData {
            id: 1,
            sequence: 1,
            request_id: ID.into(),
            phase: "git",
            verb: "log",
            started_at: 0.,
            duration_ms: 0.5,
            outcome: "ok",
            stdout_bytes: Some(1),
            stderr_bytes: Some(0),
            status: Some(0),
        }],
        active: vec![ActiveSpan {
            id: 2,
            request_id: ID.into(),
            phase: "queue",
            verb: "log",
            started_at: 1.,
            elapsed_ms: 0.5,
        }],
    }
}
pub(super) fn signature() -> Signature {
    Signature {
        status: "N".into(),
        key: String::new(),
        signer: String::new(),
    }
}
pub(super) fn remote() -> Remote {
    Remote {
        name: "origin".into(),
        fetch_url: String::new(),
        push_url: String::new(),
    }
}
pub(super) fn stash() -> Stash {
    Stash {
        selector: "stash@{0}".into(),
        oid: oid_a(),
        message: "stash".into(),
        timestamp: 1,
    }
}
pub(super) fn refs() -> Vec<GitRef> {
    let (a, b) = (oid_a(), oid_b());
    parse::refs(format!("refs/heads/功能\0{a}\0\0commit\0\0refs/remotes/origin/功能\0*\0中文\0\nrefs/tags/v1\0{b}\0{a}\0tag\0commit\0\0 \0Release\0\n").as_bytes()).unwrap()
}

pub(super) fn working(case: &str) -> WorkingState {
    let a = oid_a();
    let bytes = match case {
        "bare" | "empty" => String::new(),
        "conflict" => format!("u UU N... 100644 100644 100644 100644 {a} {a} {a} 冲突.txt\0"),
        "unknown" => "# branch.head main\0# branch.upstream origin/missing\0? 未跟踪\0".into(),
        _ => format!("# branch.oid {a}\0# branch.head 功能\0# branch.upstream origin/功能\0# branch.ab +2 -1\0? 新文件\0"),
    };
    parse::working_state(bytes.as_bytes()).unwrap()
}
pub(super) fn snapshot(case: &str) -> Result<RepositorySnapshot> {
    let mut repository = repo();
    repository.bare = case == "bare";
    let index = (!repository.bare).then(|| "index-v1:a".to_string());
    if let Some(before) = &index {
        read::check_snapshot_index(
            before,
            if case == "stale" {
                "index-v1:b"
            } else {
                before
            },
        )?;
    }
    if case == "unavailable" {
        return Err(AppError::git("status unavailable"));
    }
    let refs = if case == "empty" { vec![] } else { refs() };
    read::assemble_snapshot(&repository, refs, working(case), vec![], vec![], index)
}

pub(super) fn commits() -> Vec<Commit> {
    let (a, b, c) = (oid_a(), oid_b(), oid_c());
    let bytes=format!("{a}\0{b} {c}\0张\0a\x001\x002\0合并\t'中文' 🚀\0{b}\0{c}\0乙\0b\x003\x004\0second\0{c}\0\0丙\0c\x005\x006\0root\0");
    let mut result = parse::log(bytes.as_bytes()).unwrap();
    result[0].graph_parents = Some(vec![oid_c()]);
    result[0].node_kind = Some("commit".into());
    result[0].in_head = Some(true);
    result
}
pub(super) fn history(query: HistoryQuery) -> Result<HistoryPage> {
    ids(&query.repo_id, &query.request_id);
    let (order, mode, search) = read::validate_history_query(&query)?;
    assert_eq!((order, mode, search), ("--date-order", "message", "中文"));
    assert_eq!(query.scope.as_ref().unwrap().kind, "refs");
    assert_eq!(
        query.scope.as_ref().unwrap().refs.as_deref().unwrap(),
        ["refs/heads/功能"]
    );
    assert_eq!(query.mark_head_ancestry, Some(true));
    let rows = commits().into_iter().skip(query.offset).collect();
    Ok(read::history_page(rows, query.limit, &refs()))
}

pub(super) fn files() -> Vec<ChangedFile> {
    let (a, b) = (oid_a(), oid_b());
    parse::diff_files(format!(":100644 100644 {a} {b} R087\0旧 文件\0新 文件\0:100644 100644 {a} {b} M\0binary\x002\t1\t\0旧 文件\0新 文件\0-\t-\tbinary\0").as_bytes()).unwrap()
}
pub(super) fn check_diff(q: &DiffQuery) -> Result<()> {
    ids(&q.repo_id, &q.request_id);
    read::validate_diff_query(q)?;
    assert_eq!(q.path, "新 文件");
    assert_eq!(q.base_path(), "旧 文件");
    assert_eq!(q.context, Some(5));
    assert_eq!(q.encoding.as_deref(), Some("utf-8"));
    Ok(())
}
pub(super) fn diff(q: DiffQuery, side: Option<String>, case: &str) -> Result<DiffResult> {
    check_diff(&q)?;
    let mut value = DiffResult {
        patch: String::new(),
        old_content: None,
        new_content: None,
        binary: false,
        truncated: false,
    };
    let base = q.base.as_deref().unwrap_or("ROOT");
    let target = q.comparison_target();
    match case {
        "binary" => {
            assert_eq!((base, target), ("HEAD", "WORKTREE"));
            value.old_content = read::decode_content(Some(b"\x00a"), None, &mut value.binary);
        }
        "truncated" => {
            let mut bytes = vec![b'x'; 4 * 1024 * 1024 + 1];
            read::limit_patch(&mut bytes, &mut value.truncated);
            assert_eq!(bytes.len(), 4 * 1024 * 1024);
            // Keep the wire sample small after testing the real truncation boundary.
            value.patch = String::from_utf8(bytes[..8].to_vec()).unwrap();
        }
        "deleted" => {
            value.old_content = Some(q.base_path().into());
            value.patch = "-deleted".into();
        }
        "old" | "new" => {
            assert_eq!(side.as_deref(), Some(case));
            assert_eq!((base, target), ("INDEX", "WORKTREE"));
            let text = if case == "old" {
                format!("{base}:{}", q.base_path())
            } else {
                format!("{target}:{}", q.path)
            };
            return Ok(read::side_result(
                case,
                Some(text.as_bytes()),
                false,
                false,
                None,
            ));
        }
        "staged" => {
            assert_eq!((base, target), ("HEAD", "INDEX"));
            value.patch = format!("{base}..{target}");
        }
        _ => {
            assert_eq!((base, target), ("HEAD", "WORKTREE"));
            value.patch = "rename".into();
            value.old_content = Some(q.base_path().into());
            value.new_content = Some(q.path);
        }
    }
    Ok(value)
}
pub(super) fn action_result(action: GitAction, case: &str) -> Result<ActionResult> {
    ids(&action.repo_id, &action.request_id);
    let mut repository = repo();
    repository.trusted = case != "untrusted";
    actions::check_envelope(&repository, &action)?;
    let output = match action.kind.as_str() {
        "branch-create" => actions::new_branch_name(&action)?,
        "reset" => actions::reset_args(&action, &oid_a())?.join(" "),
        "fetch" => String::new(),
        _ => panic!("unexpected action"),
    };
    Ok(ActionResult {
        output,
        operation: None,
        status: Some("completed".into()),
        preview_token: None,
        session_id: None,
    })
}
