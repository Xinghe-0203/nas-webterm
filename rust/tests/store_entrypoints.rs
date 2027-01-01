#![cfg(all(target_os = "linux", feature = "store"))]
use std::process::Command;
const BIN: &str = env!("CARGO_BIN_EXE_nas-webterm");
#[test]
fn binary_reports_exact_build_and_rejects_unmanaged_start() {
    let run = |args: &[&str]| Command::new(BIN).args(args).output().unwrap();
    let marker = run(&["--print-profile"]);
    assert_eq!(marker.stdout, b"NWT_STORE_PROFILE_1\n");
    let marker = run(&["--print-package-id"]);
    assert_eq!(
        marker.stdout,
        if cfg!(feature = "ai") {
            b"NWT_STORE_EDITION_AI_1\n".as_slice()
        } else {
            b"NWT_STORE_EDITION_PLAIN_1\n".as_slice()
        }
    );
    for args in [
        vec![],
        vec!["--terminal-identity", "root:0"],
        vec!["--port", "1234"],
        vec!["--require-admin", "false"],
        vec!["--store-ready-fd", "5"],
        vec!["--attach-workspace", "build"],
        vec!["--internal-launch-terminal", "root:0", "/root", "/bin/bash"],
    ] {
        assert!(!run(&args).status.success(), "{args:?}");
    }
}
