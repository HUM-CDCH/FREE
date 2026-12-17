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
        ("active", 3, true, true, "update_busy", 3, false, false, ""),
        ("active", 4, true, true, "update_busy", 4, false, false, ""),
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
            "prepareExit/cancelExit",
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
                        assert_eq!(phase.load(SeqCst), super::PREPARING);
                        asked = true;
                        confirm
                    },
                    || {
                        assert_eq!(phase.load(SeqCst), super::UPDATING);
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

#[test]
fn mute_writer_times_out_to_quit_anyway() {
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering::SeqCst};
    let mut cmd = Command::new("node");
    cmd.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg("mute");
    let b = Bridge::spawn(cmd).unwrap();
    let phase = AtomicU8::new(super::OPEN);
    let force_prompt = AtomicBool::new(false);
    let mut forced = false;
    let quit = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap()
        .block_on(super::finish_exit(
            &phase,
            &force_prompt,
            &b,
            Duration::from_millis(200),
            || panic!("mute prepareExit should not ask to save"),
            || {
                forced = true;
                true
            },
            || panic!("mute prepareExit should offer force quit"),
        ));
    assert!(forced);
    assert!(quit);
    assert_eq!(phase.load(SeqCst), super::EXITING);
}

#[test]
fn cancelled_exit_returns_false_and_reopens_phase() {
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering::SeqCst};
    let mut cmd = Command::new("node");
    cmd.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg("active");
    let b = Bridge::spawn(cmd).unwrap();
    let phase = AtomicU8::new(super::OPEN);
    let force_prompt = AtomicBool::new(false);
    let quit = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap()
        .block_on(super::finish_exit(
            &phase,
            &force_prompt,
            &b,
            Duration::from_secs(2),
            || {
                assert_eq!(phase.load(SeqCst), super::PREPARING);
                false
            },
            || panic!("cancel should not force quit"),
            || panic!("cancel should not report save error"),
        ));
    assert!(!quit);
    assert_eq!(phase.load(SeqCst), super::OPEN);
}

#[test]
fn repeated_quit_during_draining_offers_force_quit() {
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering::SeqCst};
    let mut cmd = Command::new("node");
    cmd.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg("mute");
    let b = Bridge::spawn(cmd).unwrap();
    let phase = AtomicU8::new(super::DRAINING);
    let force_prompt = AtomicBool::new(false);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    // Cancelling the force prompt leaves DRAINING intact.
    let kept = rt.block_on(super::finish_exit(
        &phase,
        &force_prompt,
        &b,
        Duration::from_millis(100),
        || panic!("already draining"),
        || false,
        || panic!("already draining"),
    ));
    assert!(!kept);
    assert_eq!(phase.load(SeqCst), super::DRAINING);
    assert!(!force_prompt.load(SeqCst));

    // Confirming the force prompt shuts down and moves to EXITING.
    let forced = rt.block_on(super::finish_exit(
        &phase,
        &force_prompt,
        &b,
        Duration::from_millis(100),
        || panic!("already draining"),
        || true,
        || panic!("already draining"),
    ));
    assert!(forced);
    assert_eq!(phase.load(SeqCst), super::EXITING);
    assert!(!force_prompt.load(SeqCst));
}

#[test]
fn phase_guard_refuses_archive_manage_while_draining() {
    assert_eq!(
        crate::panel::ensure_open(super::phase_open(super::OPEN)),
        Ok(())
    );
    assert_eq!(
        crate::panel::ensure_open(super::phase_open(super::DRAINING)),
        Err("archive_busy".into())
    );
    assert_eq!(
        crate::panel::ensure_open(super::phase_open(super::EXITING)),
        Err("archive_busy".into())
    );
    assert_eq!(
        crate::panel::ensure_open(super::phase_open(super::UPDATING)),
        Err("archive_busy".into())
    );
    assert_eq!(
        crate::panel::ensure_open(super::phase_open(super::PREPARING)),
        Err("archive_busy".into())
    );
}

fn wait_for_history(rt: &tokio::runtime::Runtime, bridge: &Bridge, expected: Value) {
    let mut last = Value::Null;
    for _ in 0..40 {
        last = rt.block_on(bridge.call("history", Value::Null)).unwrap();
        if last == expected {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(last, expected);
}

#[test]
fn slow_writer_timeout_cancel_keeps_bridge_alive_and_sends_cancel_exit() {
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering::SeqCst};
    let mut cmd = Command::new("node");
    cmd.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg("slow");
    let b = Bridge::spawn(cmd).unwrap();
    let phase = AtomicU8::new(super::OPEN);
    let force_prompt = AtomicBool::new(false);
    let mut forced_asked = false;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let quit = rt.block_on(super::finish_exit(
        &phase,
        &force_prompt,
        &b,
        Duration::from_millis(120),
        || panic!("timed out prepareExit should not ask to save"),
        || {
            forced_asked = true;
            false
        },
        || panic!("timed out prepareExit should not report save error"),
    ));
    assert!(forced_asked);
    assert!(!quit);
    assert_eq!(phase.load(SeqCst), super::OPEN);
    // Poll until the delayed prepareExit reply fires and confirm the bridge stayed connected.
    wait_for_history(&rt, &b, json!(["prepareExit", "cancelExit", "late"]));
}

#[test]
fn apply_timeout_sends_cancel_exit_and_reopens_phase() {
    use std::sync::atomic::{AtomicU8, Ordering::SeqCst};
    let mut cmd = Command::new("node");
    cmd.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg("slow");
    let b = Bridge::spawn(cmd).unwrap();
    let phase = AtomicU8::new(super::OPEN);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let result = rt.block_on(super::apply_with_timeout(
        &phase,
        &b,
        Duration::from_millis(120),
        || panic!("timed out prepareExit should not ask to save"),
        || panic!("timed out prepareExit should not install"),
    ));
    assert_eq!(result, Err("service_unavailable".into()));
    assert_eq!(phase.load(SeqCst), super::OPEN);
    wait_for_history(&rt, &b, json!(["prepareExit", "cancelExit", "late"]));
}

#[test]
fn stale_force_quit_cannot_kill_update_in_updating_phase() {
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering::SeqCst};
    let mut cmd = Command::new("node");
    cmd.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg("idle");
    let b = Bridge::spawn(cmd).unwrap();
    let phase = AtomicU8::new(super::DRAINING);
    let force_prompt = AtomicBool::new(false);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let quit = rt.block_on(super::finish_exit(
        &phase,
        &force_prompt,
        &b,
        Duration::from_millis(120),
        || panic!("already draining"),
        || {
            // Simulate apply() completing drain and entering UPDATING while the force-quit dialog is open.
            phase.store(super::UPDATING, SeqCst);
            true
        },
        || panic!("already draining"),
    ));
    assert!(!quit);
    assert_eq!(phase.load(SeqCst), super::UPDATING);
    assert!(!force_prompt.load(SeqCst));
    assert_eq!(
        rt.block_on(b.call("history", Value::Null)).unwrap(),
        json!([])
    );
}

#[test]
fn quit_during_update_does_not_offer_force_quit() {
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering::SeqCst};
    let mut cmd = Command::new("node");
    cmd.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg("mute");
    let b = Bridge::spawn(cmd).unwrap();
    let phase = AtomicU8::new(super::UPDATING);
    let force_prompt = AtomicBool::new(false);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let quit = rt.block_on(super::finish_exit(
        &phase,
        &force_prompt,
        &b,
        Duration::from_millis(100),
        || panic!("updating should not ask to save"),
        || panic!("updating should not offer force quit"),
        || panic!("updating should not report save error"),
    ));
    assert!(!quit);
    assert_eq!(phase.load(SeqCst), super::UPDATING);
}

#[test]
fn quit_during_preparing_returns_false_without_force_quit() {
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering::SeqCst};
    let mut cmd = Command::new("node");
    cmd.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg("mute");
    let b = Bridge::spawn(cmd).unwrap();
    let phase = AtomicU8::new(super::PREPARING);
    let force_prompt = AtomicBool::new(false);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let quit = rt.block_on(super::finish_exit(
        &phase,
        &force_prompt,
        &b,
        Duration::from_millis(100),
        || panic!("preparing should not ask to save again"),
        || panic!("preparing should not offer force quit"),
        || panic!("preparing should not report save error"),
    ));
    assert!(!quit);
    assert_eq!(phase.load(SeqCst), super::PREPARING);
}

#[test]
fn quit_flush_coordinator_resolves_on_ack_times_out_cleanly_and_ignores_stale_ids() {
    use std::sync::Arc;
    use std::time::Instant;

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();

    // 1. Matching ack(ok = true) resolves immediately well before timeout.
    let coord = Arc::new(super::QuitFlushCoordinator::default());
    let (id1, rx1) = coord.begin();
    let start = Instant::now();
    assert!(coord.ack(&id1, true));
    let outcome1 = rt.block_on(coord.wait_with_timeout(&id1, rx1, Duration::from_secs(2)));
    assert_eq!(outcome1, super::QuitFlushOutcome::Acked(true));
    assert!(start.elapsed() < Duration::from_millis(500));
    assert!(!coord.ack(&id1, true), "duplicate ack must return false");

    // 2. Matching ack(ok = false) signals flush failure/abort cleanly.
    let (id2, rx2) = coord.begin();
    assert!(coord.ack(&id2, false));
    let outcome2 = rt.block_on(coord.wait_with_timeout(&id2, rx2, Duration::from_secs(2)));
    assert_eq!(outcome2, super::QuitFlushOutcome::Acked(false));

    // 3. Stale/mismatched ID does not unblock a newer pending flush, which times out cleanly.
    let (id3, rx3) = coord.begin();
    assert!(!coord.ack(&id1, true));
    assert!(!coord.ack("wrong-id", true));
    let outcome3 = rt.block_on(coord.wait_with_timeout(&id3, rx3, Duration::from_millis(60)));
    assert_eq!(outcome3, super::QuitFlushOutcome::TimedOut);
    assert!(
        !coord.ack(&id3, true),
        "timed-out waiter must be cleaned up"
    );

    // 4. Fail-safe resolution: first TimedOut or EmitFailed aborts & shows window; second within 15s forces proceed;
    // explicit Acked(false) always aborts & clears the force window.
    let t0 = Instant::now();
    assert_eq!(coord.wait_limit_at(t0), super::FLUSH_BEFORE_QUIT_TIMEOUT);
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::TimedOut, t0),
        super::QuitFlushDecision::AbortAndShow
    );
    let t5 = t0 + Duration::from_secs(5);
    assert_eq!(
        coord.wait_limit_at(t5),
        super::FLUSH_BEFORE_QUIT_RETRY_TIMEOUT
    );
    // Live webview reporting Acked(false) during the force window MUST still abort and clear force state.
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::Acked(false), t5),
        super::QuitFlushDecision::AbortAndShow
    );
    assert_eq!(coord.wait_limit_at(t5), super::FLUSH_BEFORE_QUIT_TIMEOUT);

    // First EmitFailed aborts; second EmitFailed within 15s force-proceeds so a hung webview never traps the user.
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::EmitFailed, t5),
        super::QuitFlushDecision::AbortAndShow
    );
    let t10 = t5 + Duration::from_secs(5);
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::EmitFailed, t10),
        super::QuitFlushDecision::Proceed
    );

    // After >15s, a subsequent timeout is treated as a fresh first attempt (fail-safe abort again).
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::TimedOut, t10),
        super::QuitFlushDecision::AbortAndShow
    );
    let t_expired = t10 + super::FLUSH_FORCE_WINDOW + Duration::from_secs(1);
    assert_eq!(
        coord.wait_limit_at(t_expired),
        super::FLUSH_BEFORE_QUIT_TIMEOUT
    );
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::TimedOut, t_expired),
        super::QuitFlushDecision::AbortAndShow
    );
    // Acked(true) proceeds and clears any failure timestamp.
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::Acked(true), t_expired),
        super::QuitFlushDecision::Proceed
    );
}
