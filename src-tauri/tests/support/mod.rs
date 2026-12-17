use std::path::Path;

/// Windows Sandbox 启动器在未映射的来宾磁盘创建这个目录，不能使用宿主的临时目录。
pub fn scratch() -> &'static Path {
    let temp = Path::new(r"C:\QG\tmp");
    assert!(
        cfg!(windows)
            && std::env::var("USERNAME")
                .is_ok_and(|name| name.eq_ignore_ascii_case("WDAGUtilityAccount")),
        "Git fixtures require Windows Sandbox"
    );
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        for path in [Path::new("C:/QG"), temp] {
            let info = path.symlink_metadata().expect("Windows Sandbox workspace");
            assert!(
                info.is_dir() && info.file_attributes() & 0x400 == 0,
                "Windows Sandbox fixtures cannot use a reparse point"
            );
        }
    }
    let run = std::env::var("QG_SANDBOX_RUN_ID").expect("Windows Sandbox run ID");
    assert_eq!(run.len(), 36);
    let marker = std::fs::read_to_string("C:/QG/.fixture-run").expect("Windows Sandbox marker");
    assert_eq!(marker, run, "Windows Sandbox run mismatch");
    temp
}
