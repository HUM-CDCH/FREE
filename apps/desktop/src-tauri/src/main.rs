#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

mod bridge;
mod hardware;
#[cfg(target_os = "linux")]
mod linux;
mod panel;
#[cfg(test)]
#[path = "../tests/shell.rs"]
mod tests;
mod update;
mod verify;
mod window;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use bridge::Bridge;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, DragDropEvent, Manager, RunEvent, State, WebviewWindowBuilder, WindowEvent,
    ipc::{Channel, Response},
    webview::NewWindowResponse,
};
use tauri_plugin_dialog::DialogExt;

const INVALID: &str = "invalid_request";
const LIMIT: usize = 256;
const TTL: Duration = Duration::from_secs(600);

#[derive(Default)]
struct Tickets {
    next: u64,
    files: BTreeMap<u64, (Instant, PathBuf)>,
    drop_channel: Option<Channel<Value>>,
}

struct Archive {
    root: PathBuf,
    _lock: File,
    tickets: Mutex<Tickets>,
}

impl Archive {
    fn open(root: PathBuf) -> io::Result<Self> {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.recursive(true).create(&root)?;
        if !fs::symlink_metadata(&root)?.is_dir() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let root = root.canonicalize()?;
        match root.join("archive.lock").symlink_metadata() {
            Ok(m) if m.is_file() => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            _ => return Err(io::ErrorKind::InvalidInput.into()),
        }
        let lock = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(root.join("archive.lock"))?;
        lock.try_lock()?;
        Ok(Self {
            root,
            _lock: lock,
            tickets: Mutex::default(),
        })
    }

    fn external_pdf(&self, path: &Path) -> Option<PathBuf> {
        if !path.is_absolute()
            || !path.extension()?.eq_ignore_ascii_case("pdf")
            || !fs::symlink_metadata(path).ok()?.is_file()
        {
            return None;
        }
        let path = path.canonicalize().ok()?;
        (!path.starts_with(&self.root) && path.to_str().is_some()).then_some(path)
    }

    fn offer(&self, paths: &[PathBuf]) -> Value {
        // Count before filtering. Never issue tickets for a partial oversized selection.
        if paths.len() > LIMIT {
            return json!({"selected": paths.len(), "files": [], "rejected": [], "limit": LIMIT});
        }
        let now = Instant::now();
        let mut tickets = self.tickets.lock().unwrap();
        tickets.files.retain(|_, (born, _)| born.elapsed() < TTL);
        let mut items = Vec::new();
        let mut rejected = Vec::new();
        for (index, candidate) in paths.iter().enumerate() {
            let position = index + 1;
            let Some(path) = self.external_pdf(candidate) else {
                // Even the basename of a private or unavailable file stays outside the webview.
                let reason = match candidate.extension() {
                    Some(ext) if !ext.eq_ignore_ascii_case("pdf") => "not_pdf",
                    _ => "unavailable",
                };
                rejected.push(json!({"position": position, "reason": reason}));
                continue;
            };
            let name = path.file_name().unwrap().to_str().unwrap();
            // Count Unicode scalar values, as in Studio's sourceDocumentFilenameFailure.
            if name.chars().count() > 180 {
                rejected.push(json!({"position": position, "reason": "filename_too_long"}));
                continue;
            }
            if tickets.files.len() == LIMIT {
                tickets.files.pop_first();
            }
            tickets.next += 1;
            let ticket = tickets.next;
            items.push(json!({"ticket":ticket, "name":name}));
            tickets.files.insert(ticket, (now, path));
        }
        json!({"selected": paths.len(), "files": items, "rejected": rejected})
    }

    fn consume(&self, ticket: u64) -> Result<PathBuf, String> {
        let (born, path) = self
            .tickets
            .lock()
            .unwrap()
            .files
            .remove(&ticket)
            .ok_or("invalid_ticket")?;
        if born.elapsed() >= TTL || self.external_pdf(&path).as_ref() != Some(&path) {
            return Err("invalid_ticket".into());
        }
        Ok(path)
    }

    fn consume_many(&self, ticket_ids: &[u64]) -> Result<Vec<PathBuf>, String> {
        let mut guard = self.tickets.lock().unwrap();
        let mut seen = std::collections::BTreeSet::new();
        let mut resolved = Vec::with_capacity(ticket_ids.len());
        for &ticket in ticket_ids {
            if !seen.insert(ticket) {
                return Err("invalid_ticket".into());
            }
            let (born, path) = guard.files.get(&ticket).ok_or("invalid_ticket")?;
            if born.elapsed() >= TTL || self.external_pdf(path).as_ref() != Some(path) {
                return Err("invalid_ticket".into());
            }
            resolved.push(path.clone());
        }
        for &ticket in ticket_ids {
            guard.files.remove(&ticket);
        }
        Ok(resolved)
    }

    fn read_pdf(&self, path: &Path) -> io::Result<Vec<u8>> {
        const MAX: u64 = 100 * 1024 * 1024;
        if !fs::symlink_metadata(path)?.is_file()
            || !path
                .canonicalize()?
                .parent()
                .is_some_and(|parent| panel::pdf_parent(&self.root, parent))
            || !path.extension().is_some_and(|s| s == "pdf")
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let mut bytes = Vec::new();
        File::open(path)?.take(MAX + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX || !bytes.starts_with(b"%PDF-") {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(bytes)
    }

    fn save(&self, path: &Path, extension: &str, data: &[u8]) -> io::Result<()> {
        let parent = path
            .parent()
            .ok_or(io::ErrorKind::InvalidInput)?
            .canonicalize()?;
        if parent.starts_with(&self.root)
            || path
                .extension()
                .is_some_and(|s| !s.eq_ignore_ascii_case(extension))
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let path = parent.join(path.file_name().ok_or(io::ErrorKind::InvalidInput)?);
        if fs::symlink_metadata(&path).is_ok_and(|s| !s.is_file()) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let mut tmp = tempfile::NamedTempFile::new_in(&parent)?;
        tmp.write_all(data)?;
        tmp.as_file().sync_all()?;
        if path.extension().is_none() {
            // A name added after the native dialog cannot carry overwrite consent.
            tmp.persist_noclobber(path.with_extension(extension))?;
        } else {
            tmp.persist(path)?;
        }
        Ok(())
    }
}

fn forwarded(method: &str) -> bool {
    matches!(
        method,
        "state"
            | "weights"
            | "downloadWeights"
            | "cancelDownload"
            | "codexModels"
            | "codexAuthStatus"
            | "codexLoginStart"
            | "codexLoginCancel"
            | "codexLogout"
            | "codexRuntimeInstall"
            | "codexRuntimeCancel"
            | "codexRuntimeVerify"
            | "codexRuntimeRemove"
            | "verifyWeights"
            | "deleteWeights"
            | "setPreferences"
            | "markdown"
            | "parsedDocument"
            | "review"
            | "durableRead"
            | "durablePage"
            | "durableCommand"
            | "durableSaveSelection"
            | "durableAdoptSelection"
            | "durableSaveCorrection"
            | "durableSaveCellApproval"
            | "durableFinalize"
            | "durableHistory"
            | "documentHistory"
            | "valueHistory"
            | "durableFeedback"
            | "durableSetFeedbackIncluded"
            | "comparePages"
            | "listProjectExtractions"
            | "openBatchExtraction"
            | "estimateBatchExtraction"
            | "compareBatchExtractions"
            | "listProjectPins"
            | "toggleProjectPin"
            | "selectProjectTemplate"
            | "deleteSourceDocument"
            | "listSourceIngestions"
            | "retrySourceIngestion"
            | "dismissSourceIngestion"
            | "keyring"
            | "addConnection"
            | "reauthorize"
            | "assign"
            | "forget"
            | "probe"
            | "listModels"
            | "providerConfigLoad"
            | "providerConfigProbe"
            | "providerConfigApply"
            | "claudeAuthStatus"
            | "createProject"
            | "renameProject"
            | "deleteProject"
            | "reprocess"
            | "queueSourceReprocess"
            | "listExtractionSchemas"
            | "listSchemaRevisions"
            | "getSchemaRevision"
            | "initializeSchemaRevision"
            | "appendSchemaRevision"
            | "renameExtractionSchema"
            | "deleteExtractionSchema"
            | "stabiliseSchemaRevision"
            | "listProjectChat"
            | "appendProjectChat"
            | "updateProjectChatProposal"
            | "removeProjectChatEntry"
            | "clearProjectChat"
            | "generateSchema"
            | "schemaChat"
            | "editSchema"
            | "listModelOperations"
            | "deleteModelOperation"
            | "proposeCorrections"
            | "previewSchemaImport"
            | "getCurrentProjectSpreadsheet"
            | "uploadProjectSpreadsheet"
            | "createSpreadsheetBatchSchemaSuggestion"
            | "listSchemaSuggestions"
            | "createSchemaSuggestion"
            | "retrySchemaSuggestion"
            | "stopSchemaSuggestion"
            | "applySchemaSuggestion"
            | "cancelOperation"
            | "admit"
            | "control"
            | "resume"
            | "resumeBatch"
            | "decide"
            | "finalize"
    )
}

const MAX_EXPORT_BYTES: usize = 100 * 1024 * 1024;

fn export_bytes(data: &str) -> Result<Vec<u8>, String> {
    let bytes = STANDARD.decode(data).map_err(|_| "invalid_export")?;
    if bytes.len() > MAX_EXPORT_BYTES {
        return Err("invalid_export".into());
    }
    Ok(bytes)
}

fn export_format(raw: &str) -> Result<&'static str, String> {
    match raw {
        "csv" => Ok("csv"),
        "xlsx" => Ok("xlsx"),
        "json" => Ok("json"),
        _ => Err(INVALID.into()),
    }
}

fn export_filename_hint(raw: Option<&str>, ext: &str) -> String {
    let fallback = format!("FREE.{ext}");
    let Some(name) = raw else {
        return fallback;
    };
    let stem_or_name: String = name
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect();
    let trimmed = stem_or_name.trim().trim_matches('.');
    if trimmed.is_empty() {
        return fallback;
    }
    let suffix = format!(".{ext}");
    let without_ext = if trimmed.len() > suffix.len()
        && trimmed.is_char_boundary(trimmed.len() - suffix.len())
        && trimmed[trimmed.len() - suffix.len()..].eq_ignore_ascii_case(&suffix)
    {
        &trimmed[..trimmed.len() - suffix.len()]
    } else {
        trimmed
    };
    let stem = without_ext.trim().trim_end_matches('.');
    if stem.is_empty() {
        return fallback;
    }
    // Keep both the source name and the export's identifying suffix (e.g.
    // "-extraction-result-s17"). Bound the native hint in characters and bytes.
    const MAX_STEM_CHARS: usize = 120;
    const MAX_FILENAME_BYTES: usize = 255;
    const TAIL_CHARS: usize = 40;
    if stem.chars().count() <= MAX_STEM_CHARS && stem.len() + suffix.len() <= MAX_FILENAME_BYTES {
        return format!("{stem}{suffix}");
    }
    let split = stem.char_indices().rev().nth(TAIL_CHARS - 1).unwrap().0;
    let tail = &stem[split..];
    let room = MAX_FILENAME_BYTES - tail.len() - suffix.len() - "...".len();
    let head: String = stem[..split]
        .char_indices()
        .take(MAX_STEM_CHARS - TAIL_CHARS - "...".len())
        .take_while(|(offset, ch)| offset + ch.len_utf8() <= room)
        .map(|(_, ch)| ch)
        .collect();
    format!("{head}...{tail}{suffix}")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SaveExport {
    format: String,
    #[serde(default)]
    filename: Option<String>,
    data: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Import {
    project_id: String,
    ocr: bool,
    ticket: u64,
    #[serde(default)]
    ocr_model: Option<String>,
    #[serde(default)]
    layout: Option<String>,
}

impl Import {
    fn payload(&self, path: &Path) -> Value {
        let mut payload = json!({
            "path": path,
            "projectId": self.project_id,
            "ocr": self.ocr,
        });
        if let Some(model) = &self.ocr_model {
            payload["ocrModel"] = json!(model);
        }
        if let Some(layout) = &self.layout {
            payload["layout"] = json!(layout);
        }
        payload
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct QueueIngestionFile {
    ticket: u64,
    #[serde(default)]
    layout: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct QueueSourceIngestions {
    project_id: String,
    ocr: bool,
    #[serde(default)]
    ocr_model: Option<String>,
    files: Vec<QueueIngestionFile>,
}

impl QueueSourceIngestions {
    fn payload(&self, paths: &[PathBuf]) -> Value {
        let items: Vec<Value> = self
            .files
            .iter()
            .zip(paths.iter())
            .map(|(file, path)| {
                let mut item = json!({ "path": path });
                if let Some(layout) = &file.layout {
                    item["layout"] = json!(layout);
                }
                item
            })
            .collect();
        let mut payload = json!({
            "projectId": self.project_id,
            "ocr": self.ocr,
            "files": items,
        });
        if let Some(model) = &self.ocr_model {
            payload["ocrModel"] = json!(model);
        }
        payload
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SaveSourcePdf {
    project_id: String,
    source_document_id: String,
    #[serde(default)]
    filename: Option<String>,
}

#[tauri::command]
fn on_drop(archive: State<'_, Archive>, channel: Channel<Value>) {
    archive.tickets.lock().unwrap().drop_channel = Some(channel);
}

#[tauri::command]
fn quit_flush_ack(app: AppHandle, id: String, ok: Option<bool>) {
    window::ack_quit_flush(&app, &id, ok.unwrap_or(true));
}

#[tauri::command]
async fn pdf(
    archive: State<'_, Archive>,
    bridge: State<'_, Bridge>,
    id: String,
) -> Result<Response, String> {
    let path = bridge.call("pdf", json!({ "id": id })).await?;
    let bytes = archive
        .read_pdf(Path::new(path.as_str().ok_or("invalid_source")?))
        .map_err(|_| "invalid_source")?;
    Ok(Response::new(bytes))
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn provider_config_apply_wants_remember(params: &Value) -> bool {
    params
        .get("keys")
        .and_then(Value::as_array)
        .is_some_and(|keys| {
            keys.iter()
                .any(|entry| entry.get("remember").and_then(Value::as_bool) == Some(true))
        })
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn requires_persistent_linux_keyring(method: &str, params: &Value, empty: bool) -> bool {
    (method == "keyring" && empty)
        || (method == "addConnection" && params["remember"] == true)
        || (method == "providerConfigApply" && provider_config_apply_wants_remember(params))
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn apply_linux_keychain_availability(result: &mut Value, status: &str) {
    if status != "available" {
        if let Some(obj) = result.as_object_mut() {
            obj.insert("keychainAvailable".into(), Value::Bool(false));
        }
    }
}

#[tauri::command]
async fn api(
    app: AppHandle,
    archive: State<'_, Archive>,
    bridge: State<'_, Bridge>,
    hardware: State<'_, hardware::HardwareCache>,
    method: String,
    params: Value,
) -> Result<Value, String> {
    let fields = params.as_object().ok_or(INVALID)?;
    let empty = fields.is_empty();
    #[cfg(target_os = "linux")]
    if requires_persistent_linux_keyring(&method, &params, empty) {
        let status = linux::availability().await;
        if status != "available" {
            return if method == "keyring" {
                Ok(json!(status))
            } else {
                Err("keyring_unavailable".into())
            };
        }
    }
    match method.as_str() {
        "exit" if empty => Ok(Value::Bool(window::exit(&app).await)),
        "hardware" => {
            let refresh =
                hardware::parse_hardware_params(&params).map_err(|_| INVALID.to_owned())?;
            let report = hardware.get(refresh).await;
            serde_json::to_value(report).map_err(|_| "operation_failed".to_owned())
        }
        "report" if empty => {
            let text = bridge.call("report", params).await?;
            let body = text.as_str().ok_or("invalid_status")?;
            let out = match hardware.cached_summary_line() {
                Some(gpu_line) => {
                    format!("FREE {}\n{}\n{}", app.package_info().version, body, gpu_line)
                }
                None => format!("FREE {}\n{}", app.package_info().version, body),
            };
            Ok(Value::String(out))
        }
        "checkUpdate" if empty => update::offer(&app).await,
        "installUpdate" if fields.len() == 1 => {
            window::upgrade(&app, params["version"].as_str().ok_or(INVALID)?).await?;
            Ok(Value::Null)
        }
        "openCodexLoginUrl" if fields.len() == 1 => {
            let url = params["url"].as_str().ok_or(INVALID)?;
            open_codex_login_url(url).await?;
            Ok(Value::Null)
        }
        "archive" if empty => bridge.call("archive", params).await,
        "backup" | "restore" | "rollback" if empty => panel::manage(&app, &bridge, &method).await,
        "choosePDF" | "pickPdfs" if empty => {
            let paths = app
                .dialog()
                .file()
                .add_filter("PDF", &["pdf"])
                .blocking_pick_files()
                .unwrap_or_default()
                .into_iter()
                // An unsupported URL still occupies its original position in the report.
                .map(|file| file.into_path().unwrap_or_default())
                .collect::<Vec<_>>();
            Ok(archive.offer(&paths))
        }
        "importPDF" => {
            let import: Import = serde_json::from_value(params).map_err(|_| INVALID)?;
            let path = archive.consume(import.ticket)?;
            bridge.call("importPDF", import.payload(&path)).await
        }
        "queueSourceIngestions" => {
            let req: QueueSourceIngestions = serde_json::from_value(params).map_err(|_| INVALID)?;
            if req.files.is_empty() || req.files.len() > 50 {
                return Err(INVALID.into());
            }
            let tickets: Vec<u64> = req.files.iter().map(|f| f.ticket).collect();
            let paths = archive.consume_many(&tickets)?;
            bridge
                .call("queueSourceIngestions", req.payload(&paths))
                .await
        }
        "saveSourcePdf" => {
            let req: SaveSourcePdf = serde_json::from_value(params).map_err(|_| INVALID)?;
            let info = bridge
                .call(
                    "sourcePdfInfo",
                    json!({
                        "projectId": req.project_id,
                        "sourceDocumentId": req.source_document_id,
                    }),
                )
                .await?;
            let source_path = info["path"].as_str().ok_or("invalid_source")?;
            let bytes = archive
                .read_pdf(Path::new(source_path))
                .map_err(|_| "invalid_source")?;
            let hint = export_filename_hint(
                req.filename.as_deref().or_else(|| info["name"].as_str()),
                "pdf",
            );
            let Some(file) = app
                .dialog()
                .file()
                .add_filter("PDF", &["pdf"])
                .set_file_name(hint)
                .blocking_save_file()
            else {
                return Ok(json!(false));
            };
            let dest = file.into_path().map_err(|_| "save_failed")?;
            archive
                .save(&dest, "pdf", &bytes)
                .map_err(|_| "save_failed")?;
            Ok(json!(true))
        }
        "export" | "exportBatch" => {
            let format = export_format(params["format"].as_str().ok_or(INVALID)?)?;
            let filename =
                export_filename_hint(params.get("filename").and_then(Value::as_str), format);
            let Some(file) = app
                .dialog()
                .file()
                .add_filter(format.to_uppercase(), &[format])
                .set_file_name(filename)
                .blocking_save_file()
            else {
                return Ok(json!(false));
            };
            let path = file.into_path().map_err(|_| "save_failed")?;
            let data = bridge.call(&method, params).await?;
            let bytes = export_bytes(data.as_str().ok_or("invalid_export")?)?;
            archive
                .save(&path, format, &bytes)
                .map_err(|_| "save_failed")?;
            Ok(json!(true))
        }
        "saveExport" => {
            let req: SaveExport = serde_json::from_value(params).map_err(|_| INVALID)?;
            let format = export_format(&req.format)?;
            let bytes = export_bytes(&req.data)?;
            let filename = export_filename_hint(req.filename.as_deref(), format);
            let Some(file) = app
                .dialog()
                .file()
                .add_filter(format.to_uppercase(), &[format])
                .set_file_name(filename)
                .blocking_save_file()
            else {
                return Ok(json!(false));
            };
            let path = file.into_path().map_err(|_| "save_failed")?;
            archive
                .save(&path, format, &bytes)
                .map_err(|_| "save_failed")?;
            Ok(json!(true))
        }
        name if forwarded(name) => {
            #[allow(unused_mut)]
            let mut result = bridge.call(name, params).await?;
            if name == "state" {
                window::status(&app, result["active"].as_bool().ok_or("invalid_status")?);
            }
            #[cfg(target_os = "linux")]
            if name == "providerConfigLoad" && empty {
                let status = linux::availability().await;
                apply_linux_keychain_availability(&mut result, status);
            }
            Ok(result)
        }
        _ => Err(INVALID.into()),
    }
}

#[cfg(debug_assertions)]
fn non_empty_env(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn prepare_private_codex_dir(
    path: &Path,
    archive_root: &Path,
    other_private: Option<&Path>,
) -> io::Result<PathBuf> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.recursive(true).create(path)?;
    if !fs::symlink_metadata(path)?.is_dir() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let canonical = path.canonicalize()?;
    if !fs::symlink_metadata(&canonical)?.is_dir()
        || canonical.starts_with(archive_root)
        || archive_root.starts_with(&canonical)
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    if let Some(other) = other_private {
        if canonical.starts_with(other) || other.starts_with(&canonical) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
    }
    Ok(canonical)
}

fn prepare_codex_home(path: &Path, archive_root: &Path) -> io::Result<PathBuf> {
    prepare_private_codex_dir(path, archive_root, None)
}

fn codex_home_dir_with(
    app_data_dir: &Path,
    archive_root: &Path,
    debug_override: Option<PathBuf>,
) -> io::Result<PathBuf> {
    #[cfg(not(debug_assertions))]
    let candidate = {
        let _ = debug_override;
        app_data_dir.join("codex-home")
    };
    #[cfg(debug_assertions)]
    let candidate = debug_override.unwrap_or_else(|| {
        archive_root
            .parent()
            .map(|parent| parent.join("codex-home"))
            .unwrap_or_else(|| app_data_dir.join("codex-home"))
    });
    prepare_codex_home(&candidate, archive_root)
}

fn codex_home_dir(app_data_dir: &Path, archive_root: &Path) -> io::Result<PathBuf> {
    #[cfg(not(debug_assertions))]
    let debug_override = None;
    #[cfg(debug_assertions)]
    let debug_override =
        non_empty_env("FREE_DESKTOP_CODEX_HOME").or_else(|| non_empty_env("CODEX_HOME"));
    codex_home_dir_with(app_data_dir, archive_root, debug_override)
}

fn codex_runtime_dir_with(
    app_local_data_dir: &Path,
    archive_root: &Path,
    codex_home: Option<&Path>,
    debug_override: Option<PathBuf>,
) -> io::Result<PathBuf> {
    #[cfg(not(debug_assertions))]
    let candidate = {
        let _ = debug_override;
        app_local_data_dir.join("codex")
    };
    #[cfg(debug_assertions)]
    let candidate = debug_override.unwrap_or_else(|| app_local_data_dir.join("codex"));
    prepare_private_codex_dir(&candidate, archive_root, codex_home)
}

fn codex_runtime_dir(
    app_local_data_dir: &Path,
    archive_root: &Path,
    codex_home: Option<&Path>,
) -> io::Result<PathBuf> {
    #[cfg(not(debug_assertions))]
    let debug_override = None;
    #[cfg(debug_assertions)]
    let debug_override = non_empty_env("FREE_DESKTOP_CODEX_RUNTIME");
    codex_runtime_dir_with(app_local_data_dir, archive_root, codex_home, debug_override)
}

fn service_command(
    profile: &Path,
    codex_home: Option<&Path>,
    codex_runtime: Option<&Path>,
    root: &Path,
) -> Command {
    let (node, python) = if cfg!(windows) {
        ("node/node.exe", "python/python.exe")
    } else {
        ("node/bin/node", "python/bin/python3")
    };
    let mut command = Command::new(root.join(node));
    command
        .current_dir(root)
        .arg(root.join("service/server.cjs"))
        .arg(profile)
        .arg(root.join(python))
        .arg(root.join("service/python"))
        .arg(root.join("service/src"))
        .env_clear();
    for key in [
        "PATH",
        "SystemRoot",
        "WINDIR",
        "USERPROFILE",
        "HOME",
        "APPDATA",
        "LOCALAPPDATA",
        "TMP",
        "TEMP",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "XDG_DATA_HOME",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "DOCLING_ARTIFACTS_PATH",
        "DOCLING_CACHE_DIR",
        "HF_HOME",
        "HF_HUB_CACHE",
        "HUGGINGFACE_HUB_CACHE",
        "TORCH_HOME",
        "FREE_CLAUDE_BIN",
    ] {
        if let Some(value) = env::var_os(key) {
            command.env(key, value);
        }
    }
    if let Some(home) = codex_home {
        command.env("CODEX_HOME", home);
    }
    if let Some(runtime_root) = codex_runtime {
        command.env("FREE_CODEX_RUNTIME_ROOT", runtime_root);
    }
    #[cfg(not(debug_assertions))]
    command.env("FREE_CODEX_REQUIRED", "1");
    #[cfg(debug_assertions)]
    {
        let codex_package = root.join("codex");
        if codex_package.join("codex-package.json").is_file() {
            command.env("FREE_CODEX_PACKAGE", &codex_package);
        } else if env::var_os("FREE_CODEX_DEV_FALLBACK").is_some_and(|v| v == "1") {
            command.env("FREE_CODEX_DEV_FALLBACK", "1");
        }
    }
    command
}

fn validate_codex_login_url(raw: &str) -> Result<tauri::Url, &'static str> {
    if raw.is_empty() || raw.chars().any(|c| c.is_whitespace() || c.is_control() || c == '\\') {
        return Err(INVALID);
    }
    let url = tauri::Url::parse(raw).map_err(|_| INVALID)?;
    if url.scheme() != "https"
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
        || url.host_str() != Some("auth.openai.com")
        || !matches!(
            url.path(),
            "/oauth/authorize" | "/oauth/authorize/" | "/codex/device"
        )
    {
        return Err(INVALID);
    }
    let rest = raw.get("https://".len()..).ok_or(INVALID)?;
    let (authority, rest_after_auth) = match rest.find(['/', '?']) {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if !authority.eq_ignore_ascii_case("auth.openai.com") {
        return Err(INVALID);
    }
    let raw_path = rest_after_auth.split('?').next().unwrap_or("");
    if raw_path != url.path() {
        return Err(INVALID);
    }
    Ok(url)
}

#[cfg(windows)]
fn open_browser_url(target: &str) -> Result<(), String> {
    use std::{ffi::OsStr, os::windows::ffi::OsStrExt, ptr::null};
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    fn wide(value: &str) -> Vec<u16> {
        OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let verb = wide("open");
    let url = wide(target);
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            url.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if (result as isize) > 32 {
        Ok(())
    } else {
        Err("open_failed".to_owned())
    }
}

#[cfg(target_os = "macos")]
fn open_browser_url(target: &str) -> Result<(), String> {
    use std::process::Stdio;
    Command::new("open")
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|_| "open_failed".to_owned())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_browser_url(target: &str) -> Result<(), String> {
    use std::process::Stdio;
    Command::new("xdg-open")
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|_| "open_failed".to_owned())
}

async fn open_codex_login_url(raw: &str) -> Result<(), String> {
    let url = validate_codex_login_url(raw).map_err(str::to_owned)?;
    let target = url.as_str().to_owned();
    tokio::task::spawn_blocking(move || open_browser_url(&target))
        .await
        .map_err(|_| "open_failed".to_owned())?
}

fn local(url: &tauri::Url) -> bool {
    let origin = if cfg!(windows) {
        ("http", Some("tauri.localhost"))
    } else {
        ("tauri", Some("localhost"))
    };
    url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && (url.scheme(), url.host_str()) == origin
}

fn main() {
    if let Some(code) = hardware::maybe_run_internal_probe() {
        std::process::exit(code);
    }
    // Construct the one local webview ourselves so navigation is guarded from its very first load.
    let mut context = tauri::generate_context!();
    let config = std::mem::take(&mut context.config_mut().app.windows)
        .into_iter()
        .find(|window| window.label == "main")
        .unwrap_or_default();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            window::show(app)
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![api, pdf, on_drop, quit_flush_ack])
        .setup(move |app| {
            let app_data = app.path().app_data_dir()?;
            let app_local_data = app.path().app_local_data_dir().ok();
            let profile = app_data.join("archive");
            #[cfg(debug_assertions)]
            let profile = non_empty_env("FREE_DESKTOP_PROFILE").unwrap_or(profile);
            #[cfg(debug_assertions)]
            let root = Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .join("runtime");
            #[cfg(not(debug_assertions))]
            let root = app.path().resource_dir()?.join("runtime");
            let archive = Archive::open(profile)?;
            // Codex is optional: failure to prepare private Codex dirs must never block launching FREE.
            let codex_home = codex_home_dir(&app_data, &archive.root).ok();
            let codex_runtime = app_local_data
                .as_deref()
                .and_then(|local| codex_runtime_dir(local, &archive.root, codex_home.as_deref()).ok());
            let mut command = service_command(
                &archive.root,
                codex_home.as_deref(),
                codex_runtime.as_deref(),
                &root,
            );
            let updater = app.config().plugins.0.get("updater");
            if let Some(spec) = updater.and_then(|config| {
                verify::verified(
                    config.get("pubkey")?.as_str()?,
                    option_env!("FREE_CUDA_DESCRIPTOR")?,
                    option_env!("FREE_CUDA_SIGNATURE")?,
                )
            }) {
                command.env("FREE_CUDA", spec);
            }
            #[cfg(unix)]
            let bridge = Bridge::spawn_locked(command, &archive._lock)?;
            #[cfg(not(unix))]
            let bridge = Bridge::spawn(command)?;
            app.manage(archive);
            app.manage(bridge);
            app.manage(hardware::HardwareCache::new());
            window::install(app.handle());
            WebviewWindowBuilder::from_config(app, &config)?
                .on_navigation(local)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(|_, _| false)
                .build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    window::close(window.app_handle());
                }
                WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
                    let app = window.app_handle().clone();
                    // Capture the board that received the drop before moving work off the UI
                    // thread. Navigation must never deliver these files to a different project.
                    let channel = app
                        .state::<Archive>()
                        .tickets
                        .lock()
                        .unwrap()
                        .drop_channel
                        .clone();
                    if let Some(channel) = channel {
                        let paths = paths.clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            let archive = app.state::<Archive>();
                            let _ = channel.send(archive.offer(&paths));
                        });
                    }
                }
                _ => {}
            }
        })
        .build(context)
        .unwrap_or_else(|_| std::process::exit(1));
    app.run(|app, event| match event {
        RunEvent::ExitRequested { api, .. } if !window::exiting(app) => {
            api.prevent_exit();
            window::request_exit(app);
        }
        RunEvent::Exit => app.state::<Bridge>().shutdown(),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => window::show(app),
        _ => {}
    });
}
