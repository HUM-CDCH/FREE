use reqwest::{Client, ClientBuilder, StatusCode, redirect::Policy};
use semver::Version;
use serde_json::Value;
use std::time::Duration;
use tauri::{AppHandle, Url};
use tauri_plugin_updater::{Config, Update, UpdaterExt};

const UNCONFIGURED: &str = "update_unconfigured";
const INVALID: &str = "update_invalid";
const UNAVAILABLE: &str = "update_unavailable";
const CHANGED: &str = "update_changed";

fn secure(url: &Url) -> bool {
    url.scheme() == "https"
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

fn origin(config: &Value) -> Result<Url, String> {
    let endpoints = config["endpoints"].as_array().ok_or(UNCONFIGURED)?;
    if endpoints.is_empty()
        || config["pubkey"]
            .as_str()
            .is_none_or(|key| key.trim().is_empty())
    {
        return Err(UNCONFIGURED.into());
    }
    let [Value::String(raw)] = endpoints.as_slice() else {
        return Err(INVALID.into());
    };
    let (scheme, address) = raw.split_once("://").ok_or(INVALID)?;
    if !scheme.eq_ignore_ascii_case("https")
        || address.starts_with('/')
        || address.split('/').next().is_some_and(|s| s.contains('@'))
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
        || raw.contains('\\')
    {
        return Err(INVALID.into());
    }
    // Use the plugin's own deserializer so its aliases cannot bypass these checks.
    let settings: Config = serde_json::from_value(config.clone()).map_err(|_| INVALID)?;
    let endpoint = settings.endpoints.into_iter().next().ok_or(INVALID)?;
    if !secure(&endpoint)
        || !settings.require_signed_version
        || settings.allow_downgrades
        || settings.dangerous_insecure_transport_protocol
        || settings.dangerous_accept_invalid_certs
        || settings.dangerous_accept_invalid_hostnames
    {
        return Err(INVALID.into());
    }
    Ok(endpoint)
}

fn allowed(endpoint: &Url, artifact: &Url) -> bool {
    secure(endpoint) && secure(artifact) && endpoint.origin() == artifact.origin()
}

fn supported(version: &Version) -> bool {
    version.build.is_empty()
        && (version.pre.is_empty()
            || version.pre.as_str().strip_prefix("beta.").is_some_and(|n| {
                !n.is_empty() && !n.starts_with('0') && n.bytes().all(|d| d.is_ascii_digit())
            }))
}

fn accepts(current: &str, candidate: &str) -> bool {
    let (Ok(from), Ok(to)) = (Version::parse(current), Version::parse(candidate)) else {
        return false;
    };
    supported(&from) && supported(&to) && to > from && (to.pre.is_empty() || !from.pre.is_empty())
}

fn client(builder: ClientBuilder) -> ClientBuilder {
    // Restore from a bounded response instead of Updater::check, which normally initializes ring.
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        // Keep the same TLS provider as tauri-plugin-updater 2.x.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    builder
        .https_only(true)
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(60))
}

async fn fetch(
    url: &Url,
    mime: &str,
    limit: usize,
    seconds: u64,
) -> Result<Option<Vec<u8>>, String> {
    let mut response = client(Client::builder())
        .timeout(Duration::from_secs(seconds))
        .build()
        .map_err(|_| UNAVAILABLE)?
        .get(url.clone())
        .header("Accept", mime)
        .header("Accept-Encoding", "identity")
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    match response.status() {
        StatusCode::NO_CONTENT => return Ok(None),
        StatusCode::OK => (),
        _ => return Err(UNAVAILABLE.into()),
    }
    let length = response.content_length();
    if length.is_some_and(|n| n == 0 || n > limit as u64)
        || response.headers().contains_key("content-range")
        || response
            .headers()
            .get("content-encoding")
            .is_some_and(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"))
    {
        return Err(INVALID.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| UNAVAILABLE)? {
        if chunk.len() > limit - bytes.len() {
            return Err(INVALID.into());
        }
        bytes.try_reserve(chunk.len()).map_err(|_| UNAVAILABLE)?;
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() || length.is_some_and(|n| n != bytes.len() as u64) {
        return Err(INVALID.into());
    }
    Ok(Some(bytes))
}

async fn check(app: &AppHandle) -> Result<(Url, Option<Update>), String> {
    let endpoint = origin(app.config().plugins.0.get("updater").ok_or(UNCONFIGURED)?)?;
    let current = &app.package_info().version;
    if !supported(current) {
        return Err(INVALID.into());
    }
    let updater = app
        .updater_builder()
        // Tauri invokes the Windows hook before ShellExecute can fail. The job object
        // ends our drained child on exit and keeps it available on a failed launch.
        .on_before_exit(|| {})
        .restart_after_install(false)
        .build()
        .map_err(|_| INVALID)?;
    let Some(bytes) = fetch(&endpoint, "application/json", 1 << 20, 30).await? else {
        return Ok((endpoint, None));
    };
    let manifest: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    if manifest.get("platforms").is_some()
        && (manifest.get("url").is_some() || manifest.get("signature").is_some())
    {
        return Err(INVALID.into());
    }
    let candidate = manifest["version"].as_str().ok_or(INVALID)?;
    if !accepts(&current.to_string(), candidate) {
        return Ok((endpoint, None));
    }
    // Tauri selects the current platform and enforces a signed version on restored updates.
    let update = updater.restore_update(manifest).map_err(|_| INVALID)?;
    if update
        .as_ref()
        .is_some_and(|u| !allowed(&endpoint, &u.download_url) || u.signature.trim().is_empty())
    {
        return Err(INVALID.into());
    }
    Ok((endpoint, update))
}

pub async fn offer(app: &AppHandle) -> Result<Value, String> {
    let (endpoint, release) = check(app).await?;
    Ok(serde_json::json!({
        "installed": app.package_info().version.to_string(),
        "version": release.map(|u|u.version),
        "origin": endpoint.origin().ascii_serialization(),
    }))
}

pub async fn download(app: &AppHandle, expected: &str) -> Result<(Update, Vec<u8>), String> {
    if !accepts(&app.package_info().version.to_string(), expected) {
        return Err(CHANGED.into());
    }
    let (_, release) = check(app).await?;
    let update = release.filter(|u| u.version == expected).ok_or(CHANGED)?;
    let bytes = fetch(
        &update.download_url,
        "application/octet-stream",
        1 << 30,
        3600,
    )
    .await?
    .ok_or(INVALID)?;
    update.verify(&bytes).map_err(|_| INVALID)?;
    Ok((update, bytes))
}

#[cfg(test)]
#[path = "../tests/update.rs"]
mod tests;
