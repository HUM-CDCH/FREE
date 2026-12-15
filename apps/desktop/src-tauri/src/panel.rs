use crate::bridge::Bridge;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

pub async fn manage(app: &AppHandle, bridge: &Bridge, method: &str) -> Result<Value, String> {
    let confirm = |action: &str, message: String| {
        app.dialog()
            .message(message)
            .title("Archivio di FREE")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                action.into(),
                "Annulla".into(),
            ))
            .blocking_show()
    };
    let mut result = Value::Bool(true);
    let params = match method {
        "backup" | "restore" => {
            let saving = method == "backup";
            let title = if saving {
                "Scegli dove creare il backup di FREE"
            } else {
                "Scegli la cartella del backup di FREE"
            };
            let Some(chosen) = app.dialog().file().set_title(title).blocking_pick_folder() else {
                return Ok(Value::Bool(false));
            };
            let folder = chosen.into_path().map_err(|_| "invalid_archive")?;
            let label = folder.to_str().ok_or("invalid_archive")?;
            if !folder.is_absolute()
                || (cfg!(windows)
                    && !matches!(folder.components().next(), Some(std::path::Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_))))
                || label.chars().any(char::is_control)
                || !folder
                    .ancestors()
                    .all(|p| p.symlink_metadata().is_ok_and(|m| m.is_dir()))
            {
                return Err("invalid_archive".into());
            }
            if saving {
                // Node creates this directory exclusively and refuses any existing name.
                let stamp = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_err(|_| "backup_failed")?;
                let name = format!("FREE-{}", stamp.as_nanos());
                let destination = folder.join(&name);
                result = Value::String(name);
                json!({ "destination": destination })
            } else {
                let date = folder.symlink_metadata().and_then(|m| m.created()).ok()
                    .and_then(|t| t.elapsed().ok())
                    .map(|age| {
                        let minutes = age.as_secs() / 60;
                        format!("La cartella risulta creata circa {} g {} h {} min fa. La data potrebbe riferirsi a una copia.",
                            minutes / 1440, minutes / 60 % 24, minutes % 60)
                    })
                    .unwrap_or_else(|| "Il file system non indica quando è stata creata la cartella.".into());
                let message = format!(
                    "{label}\n{date}\n\nFREE conserverà l’archivio attuale e aprirà la copia al prossimo avvio. La copia esclude le modifiche successive al backup e le credenziali."
                );
                if !confirm("Ripristina", message) {
                    return Ok(Value::Bool(false));
                }
                json!({ "source": folder })
            }
        }
        "rollback" => {
            if !confirm("Torna all’archivio precedente",
                "Al prossimo avvio FREE aprirà l’archivio precedente. L’archivio attuale e le sue modifiche resteranno separati.".into())
            {
                return Ok(Value::Bool(false));
            }
            json!({})
        }
        _ => return Err("invalid_request".into()),
    };
    if !bridge.call(method, params).await?.is_null() {
        return Err("invalid_status".into());
    }
    Ok(result)
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    active: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    former: Option<String>,
}

fn valid(name: &str) -> bool {
    name == "original"
        || name.strip_prefix("archive-").is_some_and(|id| {
            id.len() == 36
                && id.bytes().enumerate().all(|(i, b)| match i {
                    8 | 13 | 18 | 23 => b == b'-',
                    14 => b == b'4',
                    19 => matches!(b, b'8' | b'9' | b'a' | b'b'),
                    _ => b.is_ascii_digit() || matches!(b, b'a'..=b'f'),
                })
        })
}

fn selected(root: &Path) -> Option<PathBuf> {
    let marker = root.join("selector.json");
    match marker.symlink_metadata() {
        Err(e) if e.kind() == ErrorKind::NotFound => return Some(root.into()),
        Ok(meta) if meta.is_file() && meta.len() <= 256 => {}
        _ => return None,
    }
    let file = File::open(marker).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if file.metadata().ok()?.nlink() != 1 {
            return None;
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // Both the handle and the output buffer live for the duration of this call.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
            || info.nNumberOfLinks != 1
        {
            return None;
        }
    }
    let mut bytes = Vec::new();
    file.take(257).read_to_end(&mut bytes).ok()?;
    let choice: Selection = serde_json::from_slice(&bytes).ok()?;
    if !valid(&choice.active)
        || choice
            .former
            .as_ref()
            .is_some_and(|prior| !valid(prior) || *prior == choice.active)
        || serde_json::to_vec(&choice).ok()? != bytes
    {
        return None;
    }
    Some(if choice.active == "original" {
        root.into()
    } else {
        root.join(choice.active)
    })
}

pub fn pdf_parent(root: &Path, parent: &Path) -> bool {
    selected(root).is_some_and(|active| {
        active.join("pdfs") == parent
            && [root, active.as_path(), parent]
                .into_iter()
                .all(|p| fs::symlink_metadata(p).is_ok_and(|m| m.is_dir()))
    })
}
