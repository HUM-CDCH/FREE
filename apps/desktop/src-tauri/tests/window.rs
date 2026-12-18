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
    let t0 = Instant::now();
    let a1 = coord.begin_attempt_at(t0, true);
    assert_eq!(a1.limit, super::FLUSH_BEFORE_QUIT_TIMEOUT);
    assert!(!a1.allow_force);
    let start = Instant::now();
    assert!(coord.ack(&a1.id, true));
    let outcome1 = rt.block_on(coord.wait_with_timeout(&a1.id, a1.rx, Duration::from_secs(2)));
    assert_eq!(outcome1, super::QuitFlushOutcome::Acked(true));
    assert!(start.elapsed() < Duration::from_millis(500));
    assert!(!coord.ack(&a1.id, true), "duplicate ack must return false");

    // 2. Matching ack(ok = false) signals flush failure/abort cleanly.
    let a2 = coord.begin_attempt_at(t0, true);
    assert!(coord.ack(&a2.id, false));
    let outcome2 = rt.block_on(coord.wait_with_timeout(&a2.id, a2.rx, Duration::from_secs(2)));
    assert_eq!(outcome2, super::QuitFlushOutcome::Acked(false));

    // 3. Stale/mismatched ID does not unblock a newer pending flush, which times out cleanly.
    let a3 = coord.begin_attempt_at(t0, true);
    assert!(!coord.ack(&a1.id, true));
    assert!(!coord.ack("wrong-id", true));
    let outcome3 = rt.block_on(coord.wait_with_timeout(&a3.id, a3.rx, Duration::from_millis(60)));
    assert_eq!(outcome3, super::QuitFlushOutcome::TimedOut);
    assert!(
        !coord.ack(&a3.id, true),
        "timed-out waiter must be cleaned up"
    );

    // 4. Fail-safe resolution with initiation-time force snapshot:
    // First TimedOut aborts & records failure at t0; second initiated at t0 + 14s (<= 15s) gets 2s limit
    // and allow_force = true, so timing out at t0 + 16s (> 15s) STILL force-proceeds!
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::TimedOut, a3.allow_force, true, t0),
        super::QuitFlushDecision::AbortAndShow
    );
    // Non-force flush (used by update install) during an active quit force window must NEVER force-proceed
    // and must NOT consume the pending quit force window.
    let t10 = t0 + Duration::from_secs(10);
    let update_attempt = coord.begin_attempt_at(t10, false);
    assert!(!update_attempt.allow_force);
    assert_eq!(update_attempt.limit, super::FLUSH_BEFORE_QUIT_TIMEOUT);
    coord.cancel(&update_attempt.id);
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::TimedOut, update_attempt.allow_force, false, t10),
        super::QuitFlushDecision::AbortAndShow
    );

    let t14 = t0 + Duration::from_secs(14);
    let a4 = coord.begin_attempt_at(t14, true);
    assert_eq!(a4.limit, super::FLUSH_BEFORE_QUIT_RETRY_TIMEOUT);
    assert!(a4.allow_force);
    coord.cancel(&a4.id);
    let t16 = t14 + Duration::from_secs(2);
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::TimedOut, a4.allow_force, true, t16),
        super::QuitFlushDecision::ConfirmForced
    );

    // Live webview reporting Acked(false) during the force window MUST still abort and clear force state.
    let a5 = coord.begin_attempt_at(t16, true);
    assert!(!a5.allow_force);
    coord.cancel(&a5.id);
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::EmitFailed, a5.allow_force, true, t16),
        super::QuitFlushDecision::AbortAndShow
    );
    let t20 = t16 + Duration::from_secs(4);
    let a6 = coord.begin_attempt_at(t20, true);
    assert!(a6.allow_force);
    coord.cancel(&a6.id);
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::Acked(false), a6.allow_force, true, t20),
        super::QuitFlushDecision::AbortAndShow
    );
    let a7 = coord.begin_attempt_at(t20, true);
    assert!(!a7.allow_force);
    assert_eq!(a7.limit, super::FLUSH_BEFORE_QUIT_TIMEOUT);
    coord.cancel(&a7.id);

    // After >15s without initiating retry, next attempt starts fresh with allow_force = false.
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::TimedOut, a7.allow_force, true, t20),
        super::QuitFlushDecision::AbortAndShow
    );
    let t_expired = t20 + super::FLUSH_FORCE_WINDOW + Duration::from_secs(1);
    let a8 = coord.begin_attempt_at(t_expired, true);
    assert!(!a8.allow_force);
    assert_eq!(a8.limit, super::FLUSH_BEFORE_QUIT_TIMEOUT);
    coord.cancel(&a8.id);
    assert_eq!(
        coord.resolve_outcome(super::QuitFlushOutcome::Acked(true), a8.allow_force, true, t_expired),
        super::QuitFlushDecision::Proceed
    );
}

#[test]
fn update_install_aborts_before_drain_when_flush_fails() {
    use std::sync::atomic::{AtomicU8, Ordering::SeqCst};
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();

    // 1. Flush returns AbortAndShow -> update install aborts before prepareExit/drain/install and leaves phase OPEN.
    let mut cmd1 = Command::new("node");
    cmd1.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg("idle");
    let b1 = Bridge::spawn(cmd1).unwrap();
    let phase1 = AtomicU8::new(super::OPEN);
    let mut installed1 = false;
    let res1 = rt.block_on(super::apply_with_flush(
        &phase1,
        &b1,
        Duration::from_secs(2),
        async { super::QuitFlushDecision::AbortAndShow },
        || panic!("aborted flush must not ask to save"),
        || {
            installed1 = true;
            Ok(())
        },
    ));
    assert_eq!(res1, Err("cancelled".into()));
    assert!(!installed1);
    assert_eq!(phase1.load(SeqCst), super::OPEN);
    assert_eq!(rt.block_on(b1.call("history", Value::Null)).unwrap(), json!([]));

    // 2. Flush returns Proceed -> update install drains and installs cleanly.
    let mut cmd2 = Command::new("node");
    cmd2.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg("idle");
    let b2 = Bridge::spawn(cmd2).unwrap();
    let phase2 = AtomicU8::new(super::OPEN);
    let mut installed2 = false;
    let res2 = rt.block_on(super::apply_with_flush(
        &phase2,
        &b2,
        Duration::from_secs(2),
        async { super::QuitFlushDecision::Proceed },
        || false,
        || {
            installed2 = true;
            Ok(())
        },
    ));
    assert_eq!(res2, Ok(()));
    assert!(installed2);
    assert_eq!(phase2.load(SeqCst), super::EXITING);
    assert_eq!(
        rt.block_on(b2.call("history", Value::Null)).unwrap(),
        json!(["prepareExit", "drain"])
    );
}

#[test]
fn unverified_forced_tray_quit_prompts_confirmation_even_when_writer_idle() {
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering::SeqCst};
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();

    // 1. Idle writer + ConfirmForced (always_confirm = true) + user clicks Cancel -> MUST NOT exit!
    let mut cmd1 = Command::new("node");
    cmd1.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg("idle");
    let b1 = Bridge::spawn(cmd1).unwrap();
    let phase1 = AtomicU8::new(super::OPEN);
    let force1 = AtomicBool::new(false);
    let mut asked1 = false;
    let mut active_seen1 = true;
    let quit1 = rt.block_on(super::finish_exit_with_options(
        &phase1,
        &force1,
        &b1,
        Duration::from_secs(2),
        true,
        |active| {
            asked1 = true;
            active_seen1 = active;
            false
        },
        || panic!("healthy writer must not hit service_unavailable prompt"),
        || panic!("cancel must not hit save error"),
    ));
    assert!(asked1, "unverified tray quit MUST prompt even when writer is idle");
    assert!(!active_seen1);
    assert!(!quit1);
    assert_eq!(phase1.load(SeqCst), super::OPEN);
    assert_eq!(
        rt.block_on(b1.call("history", Value::Null)).unwrap(),
        json!(["prepareExit", "cancelExit"])
    );

    // 2. Idle writer + ConfirmForced (always_confirm = true) + user clicks Quit anyway -> drains & exits.
    let mut cmd2 = Command::new("node");
    cmd2.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg("idle");
    let b2 = Bridge::spawn(cmd2).unwrap();
    let phase2 = AtomicU8::new(super::OPEN);
    let force2 = AtomicBool::new(false);
    let mut asked2 = false;
    let quit2 = rt.block_on(super::finish_exit_with_options(
        &phase2,
        &force2,
        &b2,
        Duration::from_secs(2),
        true,
        |active| {
            assert!(!active);
            asked2 = true;
            true
        },
        || panic!("healthy writer must not hit service_unavailable prompt"),
        || panic!("confirmed quit must not hit save error"),
    ));
    assert!(asked2);
    assert!(quit2);
    assert_eq!(phase2.load(SeqCst), super::EXITING);
    assert!(
        rt.block_on(b2.call("history", Value::Null)).is_err(),
        "confirmed quit MUST shut down the bridge"
    );

    // 3. Also verify drain_with_options directly drains ["prepareExit", "drain"] when confirmed on idle writer.
    let mut cmd3 = Command::new("node");
    cmd3.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/exit.mjs"))
        .arg("idle");
    let b3 = Bridge::spawn(cmd3).unwrap();
    let mut asked3 = false;
    let drained3 = rt.block_on(super::drain_with_options(
        &b3,
        true,
        |active| {
            assert!(!active);
            asked3 = true;
            true
        },
        Duration::from_secs(2),
        || {},
    ));
    assert!(asked3);
    assert_eq!(drained3, Ok(true));
    assert_eq!(
        rt.block_on(b3.call("history", Value::Null)).unwrap(),
        json!(["prepareExit", "drain"])
    );
}
