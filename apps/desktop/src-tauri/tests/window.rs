use crate::bridge::Bridge;
use serde_json::{Value, json};
use std::process::Command;
use std::time::Duration;
fn run(case: &str, active: bool, confirm: bool, expected: Result<bool, &str>, flow: Value) {
    let mut cmd = Command::new("node");
    cmd.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg(case);
    let b = Bridge::spawn(cmd).unwrap();
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap()
        .block_on(async {
            let mut asked = false;
            let result = tokio::time::timeout(
                Duration::from_secs(8),
                super::drain(&b, || {
                    asked = true;
                    confirm
                }),
            )
            .await
            .unwrap();
            assert_eq!(asked, active);
            assert_eq!(result, expected.map_err(str::to_string));
            assert_eq!(b.call("history", Value::Null).await.unwrap(), flow);
        })
}
#[test]
fn no_work() {
    run(
        "idle",
        false,
        false,
        Ok(true),
        json!(["prepareExit", "drain"]),
    )
}

#[test]
fn install_only_after_saving_or_restore_access() {
    use std::sync::atomic::{AtomicU8, Ordering::SeqCst};
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    for (which, initial, confirm, installer, expected, final_phase, asks, runs, expected_methods) in [
        (
            "idle",
            0,
            false,
            true,
            "",
            2,
            false,
            true,
            "prepareExit/drain",
        ),
        (
            "active",
            0,
            true,
            true,
            "",
            2,
            true,
            true,
            "prepareExit/drain",
        ),
        (
            "active",
            0,
            false,
            true,
            "cancelled",
            0,
            true,
            false,
            "prepareExit/cancelExit",
        ),
        ("active", 1, true, true, "update_busy", 1, false, false, ""),
        ("active", 2, true, true, "update_busy", 2, false, false, ""),
        (
            "full",
            0,
            true,
            true,
            "save_failed",
            0,
            true,
            false,
            "prepareExit/drain/cancelExit",
        ),
        (
            "drainlost",
            0,
            true,
            true,
            "save_failed",
            0,
            true,
            false,
            "prepareExit/drain/cancelExit",
        ),
        (
            "offline",
            0,
            true,
            true,
            "service_unavailable",
            0,
            false,
            false,
            "prepareExit",
        ),
        (
            "broken",
            0,
            true,
            true,
            "save_failed",
            0,
            false,
            false,
            "prepareExit/cancelExit",
        ),
        (
            "lie",
            0,
            true,
            true,
            "save_failed",
            0,
            true,
            false,
            "prepareExit/drain/cancelExit",
        ),
        (
            "badcancel",
            0,
            false,
            true,
            "save_failed",
            0,
            true,
            false,
            "prepareExit/cancelExit",
        ),
        (
            "idle",
            0,
            false,
            false,
            "update_failed",
            0,
            false,
            true,
            "prepareExit/drain/cancelExit",
        ),
        (
            "active",
            0,
            true,
            false,
            "update_failed",
            0,
            true,
            true,
            "prepareExit/drain/cancelExit",
        ),
        (
            "badcancel",
            0,
            true,
            false,
            "save_failed",
            0,
            true,
            true,
            "prepareExit/drain/cancelExit",
        ),
    ] {
        let phase = AtomicU8::new(initial);
        let mut process = Command::new("node");
        process
            .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
            .arg(which);
        let b = Bridge::spawn(process).unwrap();
        let mut asked = false;
        let mut installed = false;
        let status = runtime.block_on(async {
            tokio::time::timeout(
                std::time::Duration::from_secs(8),
                super::apply(
                    &phase,
                    &b,
                    || {
                        assert_eq!(phase.load(SeqCst), 1);
                        asked = true;
                        confirm
                    },
                    || {
                        assert_eq!(phase.load(SeqCst), 1);
                        installed = true;
                        if installer {
                            Ok(())
                        } else {
                            Err("private details".into())
                        }
                    },
                ),
            )
            .await
            .unwrap()
        });
        let history = runtime.block_on(b.call("history", Value::Null)).unwrap();
        let methods = expected_methods
            .split('/')
            .filter(|m| !m.is_empty())
            .collect::<Vec<_>>();

        assert_eq!(phase.load(SeqCst), final_phase, "{which}");
        assert_eq!((asked, installed), (asks, runs), "{which}");
        assert_eq!(history, json!(methods), "{which}");
        assert_eq!(status.err().unwrap_or_default(), expected, "{which}");
    }
}
#[test]
fn cancel_does_not_suspend() {
    run(
        "active",
        true,
        false,
        Ok(false),
        json!(["prepareExit", "cancelExit"]),
    )
}
#[test]
fn exit_after_saving() {
    run(
        "active",
        true,
        true,
        Ok(true),
        json!(["prepareExit", "drain"]),
    )
}
#[test]
fn disk_full_stays_open() {
    run(
        "full",
        true,
        true,
        Err("save_failed"),
        json!(["prepareExit", "drain", "cancelExit"]),
    )
}
