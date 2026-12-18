use crate::bridge::Bridge;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{
    AppHandle, Emitter, Manager, Wry, async_runtime,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::sync::{Semaphore, oneshot};

const OPEN: u8 = 0;
const DRAINING: u8 = 1;
const EXITING: u8 = 2;
const UPDATING: u8 = 3;
const PREPARING: u8 = 4;
const TRAY_NAME: &str = "FREE";
const CONTROL_TIMEOUT: Duration = Duration::from_secs(5);
const FLUSH_BEFORE_QUIT_EVENT: &str = "free://flush-before-quit";
const FLUSH_BEFORE_QUIT_TIMEOUT: Duration = Duration::from_secs(10);
const FLUSH_BEFORE_QUIT_RETRY_TIMEOUT: Duration = Duration::from_secs(2);
const FLUSH_FORCE_WINDOW: Duration = Duration::from_secs(15);

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum QuitFlushOutcome {
    Acked(bool),
    TimedOut,
    EmitFailed,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum QuitFlushDecision {
    Proceed,
    ConfirmForced,
    AbortAndShow,
}

pub(crate) struct QuitFlushAttempt {
    pub(crate) id: String,
    pub(crate) rx: oneshot::Receiver<bool>,
    pub(crate) limit: Duration,
    pub(crate) allow_force: bool,
}

#[derive(Default)]
pub(crate) struct QuitFlushCoordinator {
    next_id: AtomicU64,
    waiters: Mutex<HashMap<String, oneshot::Sender<bool>>>,
    last_unacked_failure: Mutex<Option<Instant>>,
}

impl QuitFlushCoordinator {
    pub(crate) fn begin_attempt_at(&self, now: Instant, allow_force_retry: bool) -> QuitFlushAttempt {
        let allow_force = allow_force_retry
            && self
                .last_unacked_failure
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_some_and(|prev| now.saturating_duration_since(prev) <= FLUSH_FORCE_WINDOW);
        let limit = if allow_force {
            FLUSH_BEFORE_QUIT_RETRY_TIMEOUT
        } else {
            FLUSH_BEFORE_QUIT_TIMEOUT
        };
        let seq = self.next_id.fetch_add(1, SeqCst).wrapping_add(1);
        let id = format!("quit-flush-{seq}");
        let (tx, rx) = oneshot::channel();
        self.waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.clone(), tx);
        QuitFlushAttempt {
            id,
            rx,
            limit,
            allow_force,
        }
    }

    pub(crate) fn ack(&self, id: &str, ok: bool) -> bool {
        let tx = self
            .waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        match tx {
            Some(tx) => tx.send(ok).is_ok(),
            None => false,
        }
    }

    pub(crate) fn cancel(&self, id: &str) {
        self.waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }

    pub(crate) fn resolve_outcome(
        &self,
        outcome: QuitFlushOutcome,
        allow_force: bool,
        record_force_window: bool,
        finished_at: Instant,
    ) -> QuitFlushDecision {
        let mut last_failure = self
            .last_unacked_failure
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match outcome {
            QuitFlushOutcome::Acked(true) => {
                *last_failure = None;
                QuitFlushDecision::Proceed
            }
            QuitFlushOutcome::Acked(false) => {
                // The webview explicitly reported an unresolved save error or conflict.
                *last_failure = None;
                QuitFlushDecision::AbortAndShow
            }
            QuitFlushOutcome::TimedOut | QuitFlushOutcome::EmitFailed => {
                if allow_force {
                    *last_failure = None;
                    QuitFlushDecision::ConfirmForced
                } else {
                    if record_force_window {
                        *last_failure = Some(finished_at);
                    }
                    QuitFlushDecision::AbortAndShow
                }
            }
        }
    }

    pub(crate) async fn wait_with_timeout(
        &self,
        id: &str,
        rx: oneshot::Receiver<bool>,
        limit: Duration,
    ) -> QuitFlushOutcome {
        match tokio::time::timeout(limit, rx).await {
            Ok(Ok(ok)) => QuitFlushOutcome::Acked(ok),
            Ok(Err(_)) | Err(_) => {
                self.cancel(id);
                QuitFlushOutcome::TimedOut
            }
        }
    }
}

struct WindowState {
    label: Option<MenuItem<Wry>>,
    #[cfg(target_os = "linux")]
    visibility: std::sync::atomic::AtomicUsize,
    active: AtomicBool,
    phase: AtomicU8,
    force_prompt: AtomicBool,
    flushing: AtomicBool,
    quit_flush: QuitFlushCoordinator,
    updates: Arc<Semaphore>,
}

fn tray(app: &AppHandle, icon: &tauri::image::Image<'_>) -> tauri::Result<MenuItem<Wry>> {
    let label = MenuItem::new(app, "Ready", false, None::<&str>)?;
    let open = MenuItem::with_id(app, "free-open", "Open FREE", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "free-exit", "Quit FREE", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&label, &open, &quit])?;
    // Tauri registers the tray in its resource table, so only the mutable label is needed here.
    TrayIconBuilder::with_id(TRAY_NAME)
        .icon(icon.clone())
        .tooltip(TRAY_NAME)
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "free-open" => show(app),
            "free-exit" => request_exit(app),
            _ => {}
        })
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|icon, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show(icon.app_handle());
            }
        })
        .build(app)?;
    Ok(label)
}

pub fn install(app: &AppHandle) {
    let label = app
        .default_window_icon()
        .and_then(|icon| tray(app, icon).ok());
    app.manage(WindowState {
        label,
        #[cfg(target_os = "linux")]
        visibility: Default::default(),
        active: AtomicBool::new(false),
        phase: AtomicU8::new(OPEN),
        force_prompt: AtomicBool::new(false),
        flushing: AtomicBool::new(false),
        quit_flush: QuitFlushCoordinator::default(),
        updates: Arc::new(Semaphore::new(1)),
    });
}

pub fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        #[cfg(target_os = "linux")]
        app.state::<WindowState>().visibility.fetch_add(1, SeqCst);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg(target_os = "linux")]
fn registered() -> Option<()> {
    use dbus::arg::prop_cast;
    use dbus::blocking::{Connection, stdintf::org_freedesktop_dbus::Properties};
    use std::time::Duration;

    const BUS: &str = "org.freedesktop.DBus";
    const WATCHER: &str = "org.kde.StatusNotifierWatcher";
    const WAIT: Duration = Duration::from_millis(100);

    // Neither launch a bus nor activate a missing watcher. Read both properties together.
    let address = std::env::var("DBUS_SESSION_BUS_ADDRESS").ok()?;
    let bus = Connection::new_address(address.split(';').find(|s| s.starts_with("unix:"))?).ok()?;
    let broker = bus.with_proxy(BUS, "/org/freedesktop/DBus", WAIT);
    let (owner,): (String,) = broker.method_call(BUS, "GetNameOwner", (WATCHER,)).ok()?;
    let properties = bus
        .with_proxy(owner, "/StatusNotifierWatcher", WAIT)
        .get_all(WATCHER)
        .ok()?;
    if !*prop_cast::<bool>(&properties, "IsStatusNotifierHostRegistered")? {
        return None;
    }
    for item in prop_cast::<Vec<String>>(&properties, "RegisteredStatusNotifierItems")? {
        let (name, path) = item.split_once('/').unwrap_or((item, "StatusNotifierItem"));
        let owner: Result<(String,), _> = broker.method_call(BUS, "GetNameOwner", (name,));
        let Ok((owner,)) = owner else { continue };
        let pid: Result<(u32,), _> =
            broker.method_call(BUS, "GetConnectionUnixProcessID", (owner.as_str(),));
        if pid.ok() == Some((std::process::id(),)) {
            let path = dbus::Path::new(format!("/{path}")).ok()?;
            let status: String = bus
                .with_proxy(owner, path, WAIT)
                .get("org.kde.StatusNotifierItem", "Status")
                .ok()?;
            return matches!(status.as_str(), "Active" | "NeedsAttention").then_some(());
        }
    }
    None
}

pub fn close(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let close = move |hide: bool| {
        if !hide || window.hide().is_err() {
            let _ = window.minimize();
        }
    };
    let state = app.state::<WindowState>();
    let tray = state.label.is_some();
    // Windows can reject tray registration silently. Refreshing the tooltip checks
    // NIM_MODIFY even when the icon is in the overflow menu.
    #[cfg(windows)]
    let tray = tray
        && app
            .tray_by_id(TRAY_NAME)
            .is_some_and(|icon| icon.set_tooltip(Some(TRAY_NAME)).is_ok());
    #[cfg(target_os = "linux")]
    if tray {
        // The GTK thread must be free to serve the indicator. A newer open or close wins.
        let request = state.visibility.fetch_add(1, SeqCst).wrapping_add(1);
        let app = app.clone();
        async_runtime::spawn(async move {
            let limit = std::time::Duration::from_millis(300);
            let check = tokio::task::spawn_blocking(registered);
            let hide = matches!(tokio::time::timeout(limit, check).await, Ok(Ok(Some(()))));
            let current = app.clone();
            let _ = app.run_on_main_thread(move || {
                if current.state::<WindowState>().visibility.load(SeqCst) == request {
                    close(hide);
                }
            });
        });
        return;
    }
    close(tray);
}

pub fn status(app: &AppHandle, active: bool) {
    let state = app.state::<WindowState>();
    let Some(label) = &state.label else { return };
    let text = if active { "Processing" } else { "Ready" };
    if state.active.load(SeqCst) != active && label.set_text(text).is_ok() {
        state.active.store(active, SeqCst);
    }
}

#[cfg(test)]
pub async fn drain(bridge: &Bridge, confirm: impl FnOnce() -> bool) -> Result<bool, String> {
    drain_with_timeout(bridge, confirm, CONTROL_TIMEOUT, || {}).await
}

pub(crate) async fn drain_with_timeout(
    bridge: &Bridge,
    confirm: impl FnOnce() -> bool,
    limit: Duration,
    on_drain: impl FnOnce(),
) -> Result<bool, String> {
    drain_with_options(bridge, false, |_| confirm(), limit, on_drain).await
}

pub(crate) async fn drain_with_options(
    bridge: &Bridge,
    always_confirm: bool,
    confirm: impl FnOnce(bool) -> bool,
    limit: Duration,
    on_drain: impl FnOnce(),
) -> Result<bool, String> {
    // Only a service already absent or unresponsive on entry may offer an explicit exit without saving.
    let active = bridge
        .call_timeout("prepareExit", serde_json::json!({}), limit)
        .await?;
    let result = match active {
        Value::Bool(is_active) if (is_active || always_confirm) && !confirm(is_active) => Ok(false),
        Value::Bool(_) => {
            on_drain();
            match bridge.call("drain", serde_json::json!({})).await {
                Ok(Value::Null | Value::Bool(true)) => return Ok(true),
                _ => Err("save_failed".into()),
            }
        }
        _ => Err("invalid_status".into()),
    };
    cancel_exit(bridge, limit).await?;
    result
}

fn reopen_if_stopping(phase: &AtomicU8) {
    let _ = phase
        .compare_exchange(DRAINING, OPEN, SeqCst, SeqCst)
        .or_else(|_| phase.compare_exchange(PREPARING, OPEN, SeqCst, SeqCst));
}

async fn cancel_exit(bridge: &Bridge, limit: Duration) -> Result<(), String> {
    match bridge
        .call_timeout("cancelExit", serde_json::json!({}), limit)
        .await
    {
        Ok(Value::Null | Value::Bool(true)) => Ok(()),
        _ => Err("save_failed".into()),
    }
}

fn confirm(app: &AppHandle, title: &str, message: &str, action: &str) -> bool {
    show(app);
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            action.into(),
            "Cancel".into(),
        ))
        .blocking_show()
}

async fn apply(
    phase: &AtomicU8,
    bridge: &Bridge,
    confirm: impl FnOnce() -> bool,
    install: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    apply_with_timeout(phase, bridge, CONTROL_TIMEOUT, confirm, install).await
}

async fn apply_with_timeout(
    phase: &AtomicU8,
    bridge: &Bridge,
    limit: Duration,
    confirm: impl FnOnce() -> bool,
    install: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    // Stay in PREPARING during prepareExit/confirmation, then DRAINING only while awaiting drain.
    phase
        .compare_exchange(OPEN, PREPARING, SeqCst, SeqCst)
        .map_err(|_| "update_busy")?;
    let enter_drain = || {
        let _ = phase.compare_exchange(PREPARING, DRAINING, SeqCst, SeqCst);
    };
    match drain_with_timeout(bridge, confirm, limit, enter_drain).await {
        Ok(true) => {
            if phase
                .compare_exchange(DRAINING, UPDATING, SeqCst, SeqCst)
                .is_err()
            {
                return Err("cancelled".into());
            }
            if install().is_ok() {
                phase.store(EXITING, SeqCst);
                return Ok(());
            }
            let result = cancel_exit(bridge, limit)
                .await
                .and(Err("update_failed".into()));
            let _ = phase.compare_exchange(UPDATING, OPEN, SeqCst, SeqCst);
            result
        }
        Ok(false) => {
            reopen_if_stopping(phase);
            Err("cancelled".into())
        }
        Err(code) if code == "service_unavailable" => {
            // If a slow writer received prepareExit before timeout, unfreeze it cleanly.
            let _ = cancel_exit(bridge, limit).await;
            reopen_if_stopping(phase);
            Err(code)
        }
        Err(_) => {
            reopen_if_stopping(phase);
            Err("save_failed".into())
        }
    }
}

#[cfg(test)]
async fn apply_with_flush(
    phase: &AtomicU8,
    bridge: &Bridge,
    limit: Duration,
    flush: impl std::future::Future<Output = QuitFlushDecision>,
    confirm: impl FnOnce() -> bool,
    install: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if flush.await != QuitFlushDecision::Proceed {
        return Err("cancelled".into());
    }
    apply_with_timeout(phase, bridge, limit, confirm, install).await
}

pub async fn upgrade(app: &AppHandle, expected: &str) -> Result<(), String> {
    let state = app.state::<WindowState>();
    if state.phase.load(SeqCst) != OPEN {
        return Err("update_busy".into());
    }
    // A single download slot, independent of the exit path until verification succeeds.
    let slot = state
        .updates
        .clone()
        .try_acquire_owned()
        .map_err(|_| "update_busy")?;
    let (release, bytes) = crate::update::download(app, expected).await?;
    if flush_before_quit(app, false).await != QuitFlushDecision::Proceed {
        return Err("cancelled".into());
    }
    let app = app.clone();
    async_runtime::spawn_blocking(move || {
        let _slot = slot;
        let phase = &app.state::<WindowState>().phase;
        let bridge = app.state::<Bridge>();
        let ask = || confirm(
            &app,
            "Update FREE?",
            "Work is in progress. FREE will save your progress and pause active jobs before installing the update.",
            "Save and update",
        );
        let install = || release.install(&bytes).map_err(|_| "update_failed".into());
        async_runtime::block_on(apply(phase, &bridge, ask, install))?;
        bridge.shutdown();
        app.exit(0);
        Ok(())
    }).await.map_err(|_| "update_failed")?
}

pub(crate) fn phase_open(phase: u8) -> bool {
    phase == OPEN
}

pub fn busy(app: &AppHandle) -> bool {
    !phase_open(app.state::<WindowState>().phase.load(SeqCst))
}

pub fn exiting(app: &AppHandle) -> bool {
    app.state::<WindowState>().phase.load(SeqCst) == EXITING
}

pub fn ack_quit_flush(app: &AppHandle, id: &str, ok: bool) {
    app.state::<WindowState>().quit_flush.ack(id, ok);
}

struct FlagReset<'a>(&'a AtomicBool);
impl Drop for FlagReset<'_> {
    fn drop(&mut self) {
        self.0.store(false, SeqCst);
    }
}

async fn flush_before_quit(app: &AppHandle, allow_force_retry: bool) -> QuitFlushDecision {
    let state = app.state::<WindowState>();
    if state.phase.load(SeqCst) != OPEN {
        return QuitFlushDecision::Proceed;
    }
    if state
        .flushing
        .compare_exchange(false, true, SeqCst, SeqCst)
        .is_err()
    {
        return QuitFlushDecision::AbortAndShow;
    }
    let _reset = FlagReset(&state.flushing);
    let Some(window) = app.get_webview_window("main") else {
        return QuitFlushDecision::Proceed;
    };
    let attempt = state
        .quit_flush
        .begin_attempt_at(Instant::now(), allow_force_retry);
    let outcome = if window
        .emit(FLUSH_BEFORE_QUIT_EVENT, serde_json::json!({ "id": attempt.id }))
        .is_err()
    {
        state.quit_flush.cancel(&attempt.id);
        QuitFlushOutcome::EmitFailed
    } else {
        state
            .quit_flush
            .wait_with_timeout(&attempt.id, attempt.rx, attempt.limit)
            .await
    };
    let decision = state.quit_flush.resolve_outcome(
        outcome,
        attempt.allow_force,
        allow_force_retry,
        Instant::now(),
    );
    if decision == QuitFlushDecision::AbortAndShow {
        show(app);
    }
    decision
}

pub fn request_exit(app: &AppHandle) {
    let app = app.clone();
    async_runtime::spawn(async move {
        match flush_before_quit(&app, true).await {
            QuitFlushDecision::Proceed => {
                let _ = exit_with_options(&app, false).await;
            }
            QuitFlushDecision::ConfirmForced => {
                let _ = exit_with_options(&app, true).await;
            }
            QuitFlushDecision::AbortAndShow => {}
        }
    });
}

#[cfg(test)]
async fn finish_exit(
    phase: &AtomicU8,
    force_prompt: &AtomicBool,
    bridge: &Bridge,
    limit: Duration,
    confirm_save: impl FnOnce() -> bool,
    confirm_force: impl FnOnce() -> bool,
    on_save_error: impl FnOnce(),
) -> bool {
    finish_exit_with_options(
        phase,
        force_prompt,
        bridge,
        limit,
        false,
        |_| confirm_save(),
        confirm_force,
        on_save_error,
    )
    .await
}

async fn finish_exit_with_options(
    phase: &AtomicU8,
    force_prompt: &AtomicBool,
    bridge: &Bridge,
    limit: Duration,
    always_confirm: bool,
    confirm_save: impl FnOnce(bool) -> bool,
    confirm_force: impl FnOnce() -> bool,
    on_save_error: impl FnOnce(),
) -> bool {
    match phase.compare_exchange(OPEN, PREPARING, SeqCst, SeqCst) {
        Ok(_) => {
            let enter_drain = || {
                let _ = phase.compare_exchange(PREPARING, DRAINING, SeqCst, SeqCst);
            };
            let result = drain_with_options(bridge, always_confirm, confirm_save, limit, enter_drain).await;
            let quit = match result {
                Ok(saved) => saved,
                Err(error) if error == "service_unavailable" => {
                    let forced = confirm_force();
                    if !forced {
                        // If a slow writer actually received prepareExit, unfreeze it cleanly.
                        let _ = cancel_exit(bridge, limit).await;
                    }
                    forced
                }
                Err(_) => {
                    on_save_error();
                    false
                }
            };
            if quit {
                phase.store(EXITING, SeqCst);
                bridge.shutdown();
            } else {
                reopen_if_stopping(phase);
            }
            quit
        }
        Err(EXITING) => true,
        Err(PREPARING | UPDATING) => false,
        Err(_) => {
            if force_prompt
                .compare_exchange(false, true, SeqCst, SeqCst)
                .is_err()
            {
                return false;
            }
            let quit = confirm_force();
            force_prompt.store(false, SeqCst);
            if quit
                && phase
                    .compare_exchange(DRAINING, EXITING, SeqCst, SeqCst)
                    .is_ok()
            {
                bridge.shutdown();
                return true;
            }
            false
        }
    }
}

pub async fn exit(app: &AppHandle) -> bool {
    exit_with_options(app, false).await
}

async fn exit_with_options(app: &AppHandle, unverified_editor: bool) -> bool {
    let app = app.clone();
    // Dialogs and process shutdown may block. Leave both the UI and async workers free.
    async_runtime::spawn_blocking(move || {
        let state = app.state::<WindowState>();
        let bridge = app.state::<Bridge>();
        let quit = async_runtime::block_on(finish_exit_with_options(
            &state.phase,
            &state.force_prompt,
            &bridge,
            CONTROL_TIMEOUT,
            unverified_editor,
            |active| {
                if unverified_editor {
                    let message = if active {
                        "The window is not responding, so FREE could not verify whether unsaved template changes were saved. Active jobs will pause before quitting, but unsaved editor changes may be lost."
                    } else {
                        "The window is not responding, so FREE could not verify whether unsaved template changes were saved. You may lose unsaved editor changes."
                    };
                    confirm(&app, "Quit FREE?", message, "Quit anyway")
                } else {
                    confirm(
                        &app,
                        "Quit FREE?",
                        "Work is in progress. FREE will save your progress and pause active jobs before quitting.",
                        "Save and quit",
                    )
                }
            },
            || {
                confirm(
                    &app,
                    "Quit FREE?",
                    "The local service is not responding. You may lose unsaved progress.",
                    "Quit anyway",
                )
            },
            || {
                show(&app);
                app.dialog()
                    .message("FREE could not save your progress and will stay open. Check available disk space and try again.")
                    .title("Quit cancelled")
                    .kind(MessageDialogKind::Error)
                    .blocking_show();
            },
        ));
        if quit {
            app.exit(0);
        }
        quit
    })
    .await
    .unwrap_or(false)
}

#[cfg(test)]
#[path = "../tests/window.rs"]
mod tests;
