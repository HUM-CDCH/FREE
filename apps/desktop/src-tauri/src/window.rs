use crate::bridge::Bridge;
use serde_json::Value;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering::SeqCst};
use tauri::{
    AppHandle, Manager, Wry, async_runtime,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::sync::Semaphore;

const OPEN: u8 = 0;
const DRAINING: u8 = 1;
const EXITING: u8 = 2;
const TRAY_NAME: &str = "FREE";

struct WindowState {
    label: Option<MenuItem<Wry>>,
    #[cfg(target_os = "linux")]
    visibility: std::sync::atomic::AtomicUsize,
    active: AtomicBool,
    phase: AtomicU8,
    updates: Arc<Semaphore>,
}

fn tray(app: &AppHandle, icon: &tauri::image::Image<'_>) -> tauri::Result<MenuItem<Wry>> {
    let label = MenuItem::new(app, "Pronto", false, None::<&str>)?;
    let open = MenuItem::with_id(app, "free-open", "Apri FREE", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "free-exit", "Esci", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&label, &open, &quit])?;
    // Tauri registers the tray in its resource table, so only the mutable label is needed here.
    TrayIconBuilder::with_id(TRAY_NAME)
        .icon(icon.clone())
        .tooltip(TRAY_NAME)
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "free-open" => show(app),
            "free-exit" => exit(app),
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
    let text = if active { "In elaborazione" } else { "Pronto" };
    if state.active.load(SeqCst) != active && label.set_text(text).is_ok() {
        state.active.store(active, SeqCst);
    }
}

pub async fn drain(bridge: &Bridge, confirm: impl FnOnce() -> bool) -> Result<bool, String> {
    // Only a service already absent on entry may offer an explicit exit without saving.
    let active = bridge.call("prepareExit", serde_json::json!({})).await?;
    let result = match active {
        Value::Bool(true) if !confirm() => Ok(false),
        Value::Bool(_) => match bridge.call("drain", serde_json::json!({})).await {
            Ok(Value::Null | Value::Bool(true)) => return Ok(true),
            _ => Err("save_failed".into()),
        },
        _ => Err("invalid_status".into()),
    };
    cancel_exit(bridge).await?;
    result
}

async fn cancel_exit(bridge: &Bridge) -> Result<(), String> {
    match bridge.call("cancelExit", serde_json::json!({})).await {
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
            "Annulla".into(),
        ))
        .blocking_show()
}

async fn apply(
    phase: &AtomicU8,
    bridge: &Bridge,
    confirm: impl FnOnce() -> bool,
    install: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    phase
        .compare_exchange(OPEN, DRAINING, SeqCst, SeqCst)
        .map_err(|_| "update_busy")?;
    let result = match drain(bridge, confirm).await {
        Ok(true) if install().is_ok() => Ok(()),
        Ok(true) => cancel_exit(bridge).await.and(Err("update_failed".into())),
        Ok(false) => Err("cancelled".into()),
        Err(code) if code == "service_unavailable" => Err(code),
        Err(_) => Err("save_failed".into()),
    };
    phase.store(if result.is_ok() { EXITING } else { OPEN }, SeqCst);
    result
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
    let app = app.clone();
    async_runtime::spawn_blocking(move || {
        let _slot = slot;
        let phase = &app.state::<WindowState>().phase;
        let bridge = app.state::<Bridge>();
        let ask = || confirm(
            &app,
            "Aggiornare FREE?",
            "Ci sono lavori in corso. FREE salverà i progressi e sospenderà i lavori prima di installare l’aggiornamento.",
            "Salva e aggiorna",
        );
        let install = || release.install(&bytes).map_err(|_| "update_failed".into());
        async_runtime::block_on(apply(phase, &bridge, ask, install))?;
        bridge.shutdown();
        app.exit(0);
        Ok(())
    }).await.map_err(|_| "update_failed")?
}

pub fn exiting(app: &AppHandle) -> bool {
    app.state::<WindowState>().phase.load(SeqCst) == EXITING
}

pub fn exit(app: &AppHandle) {
    if app
        .state::<WindowState>()
        .phase
        .compare_exchange(OPEN, DRAINING, SeqCst, SeqCst)
        .is_err()
    {
        return;
    }
    let app = app.clone();
    // Dialogs and process shutdown may block. Leave both the UI and async workers free.
    async_runtime::spawn_blocking(move || {
        let phase = &app.state::<WindowState>().phase;
        let bridge = app.state::<Bridge>();
        let result = async_runtime::block_on(drain(&bridge, || {
            confirm(
                &app,
                "Uscire da FREE?",
                "Ci sono lavori in corso. FREE salverà i progressi e sospenderà i lavori prima di uscire.",
                "Salva ed esci",
            )
        }));
        let quit = match result {
            Ok(saved) => saved,
            Err(error) if error == "service_unavailable" => confirm(
                &app,
                "Uscire da FREE?",
                "Il servizio locale non risponde. I progressi non salvati potrebbero andare persi.",
                "Esci comunque",
            ),
            Err(_) => {
                show(&app);
                app.dialog().message("Impossibile salvare i progressi. FREE rimane aperto. Controlla lo spazio disponibile e riprova.")
                    .title("Uscita annullata")
                    .kind(MessageDialogKind::Error)
                    .blocking_show();
                false
            }
        };
        if quit {
            bridge.shutdown();
            phase.store(EXITING, SeqCst);
            app.exit(0);
        } else {
            phase.store(OPEN, SeqCst);
        }
    });
}

#[cfg(test)]
#[path = "../tests/window.rs"]
mod tests;
