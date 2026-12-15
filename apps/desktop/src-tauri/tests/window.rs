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
