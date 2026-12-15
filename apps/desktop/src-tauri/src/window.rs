use crate::bridge::Bridge;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering::SeqCst};
use tauri::{
    AppHandle, Manager, Wry, async_runtime,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

const OPEN: u8 = 0;
const DRAINING: u8 = 1;
const EXITING: u8 = 2;

struct WindowState {
    label: Option<MenuItem<Wry>>,
    active: AtomicBool,
    phase: AtomicU8,
}

fn tray(app: &AppHandle, icon: &tauri::image::Image<'_>) -> tauri::Result<MenuItem<Wry>> {
    let label = MenuItem::new(app, "Pronto", false, None::<&str>)?;
    let open = MenuItem::with_id(app, "free-open", "Apri FREE", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "free-exit", "Esci", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&label, &open, &quit])?;
    // Tauri registers the tray in its resource table, so only the mutable label is needed here.
    TrayIconBuilder::new()
        .icon(icon.clone())
        .tooltip("FREE")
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

pub fn install(app: &AppHandle, allow_tray: bool) -> tauri::Result<()> {
    let label = app
        .default_window_icon()
        .filter(|_| allow_tray)
        .and_then(|icon| tray(app, icon).ok());
    app.manage(WindowState {
        label,
        active: AtomicBool::new(false),
        phase: AtomicU8::new(OPEN),
    });
    Ok(())
}

pub fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn close(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // Linux desktops can accept a tray icon without displaying it.
        if cfg!(target_os = "linux")
            || app.state::<WindowState>().label.is_none()
            || window.hide().is_err()
        {
            let _ = window.minimize();
        }
    }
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
    bridge
        .call("cancelExit", serde_json::json!({}))
        .await
        .map_err(|_| "save_failed")?;
    result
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
        let confirm = |message: &str, action: &str| {
            show(&app);
            app.dialog()
                .message(message)
                .title("Uscire da FREE?")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    action.into(),
                    "Annulla".into(),
                ))
                .blocking_show()
        };
        let result = async_runtime::block_on(drain(&bridge, || {
            confirm(
                "Ci sono lavori in corso. FREE salverà i progressi e sospenderà i lavori prima di uscire.",
                "Salva ed esci",
            )
        }));
        let quit = match result {
            Ok(saved) => saved,
            Err(error) if error == "service_unavailable" => confirm(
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
