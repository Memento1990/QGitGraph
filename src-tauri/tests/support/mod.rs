use std::path::PathBuf;

#[cfg(not(windows))]
pub fn scratch() -> PathBuf {
    panic!("Local L3 fixtures require Windows")
}

#[cfg(windows)]
fn uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, byte)| match i {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

#[cfg(windows)]
fn local_dir(path: &std::path::Path) {
    use std::os::windows::fs::MetadataExt;
    use std::path::{Component, Prefix};
    assert!(
        path.is_absolute()
            && matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
    );
    for parent in path.ancestors() {
        let info = parent.symlink_metadata().expect("Local L3 directory");
        assert!(
            info.is_dir() && info.file_attributes() & 0x400 == 0,
            "Local L3 directory redirected"
        );
    }
}

// Bind to the crate that was actually built, not just to environment variables or a temp path.
#[cfg(windows)]
pub fn scratch() -> PathBuf {
    use std::env;
    use std::fs::File;
    use std::io::Read;
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use std::path::Path;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_OPEN_REPARSE_POINT,
    };

    let run = env::var("QG_SANDBOX_RUN_ID").expect("Local L3 run ID");
    assert!(uuid(&run));
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let src = manifest.parent().expect("Local L3 source");
    let work = src.parent().expect("Local L3 workspace");
    let base = work.parent().and_then(Path::parent).expect("Local L3 root");
    assert!(base.ends_with("artifacts/sandbox"));
    assert_eq!(manifest, base.join(&run).join("work/src/src-tauri"));
    assert_eq!(
        env::current_dir().expect("Local L3 crate directory"),
        manifest
    );
    let tmp = work.join("tmp");
    let input = PathBuf::from(env::var_os("QG_LOCAL_INPUT").expect("Local L3 input"));
    let input_id = input
        .parent()
        .and_then(Path::file_name)
        .and_then(|v| v.to_str())
        .expect("Local L3 input ID");
    assert!(uuid(input_id));
    for (key, expected) in [
        ("QG_LOCAL_WORK", work),
        (
            "QG_LOCAL_INPUT",
            base.join(input_id).join("input").as_path(),
        ),
        ("TEMP", &tmp),
        ("TMP", &tmp),
        ("TMPDIR", &tmp),
    ] {
        let raw = env::var(key).expect("Local L3 path");
        assert!(
            raw.replace('/', "\\")
                .eq_ignore_ascii_case(expected.to_str().expect("Local L3 path")),
            "Local L3 path mismatch"
        );
    }
    for dir in [manifest, &tmp, &input] {
        local_dir(dir);
    }
    assert!(
        matches!(src.join(".git").symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    );

    let mut marker = File::options()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(work.join(".fixture-run"))
        .expect("Local L3 marker");
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // Inspect the same handle we read, without following a link to another run's marker.
    assert_ne!(
        unsafe { GetFileInformationByHandle(marker.as_raw_handle() as _, &mut info) },
        0
    );
    assert!(
        info.dwFileAttributes & 0x400 == 0
            && info.nNumberOfLinks == 1
            && marker
                .metadata()
                .is_ok_and(|m| m.is_file() && m.len() == 36)
    );
    let mut owner = [0; 36];
    marker.read_exact(&mut owner).expect("Local L3 marker");
    assert_eq!(owner, run.as_bytes(), "Local L3 run mismatch");
    tmp
}
