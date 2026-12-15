use base64::{Engine as _, engine::general_purpose::STANDARD};
use minisign_verify::{PublicKey, Signature};

fn envelope(encoded: &str, lines: usize) -> Option<String> {
    if encoded.len() > 4096 {
        return None;
    }
    let text = String::from_utf8(STANDARD.decode(encoded.trim_ascii()).ok()?).ok()?;
    // Minisign ignores trailing lines. Tauri emits exactly one key or one Ed25519 signature.
    if !text.starts_with("untrusted comment: ")
        || text.lines().count() != lines
        || text
            .lines()
            .any(|line| line.is_empty() || line.chars().any(|c| c.is_control() && c != '\t'))
    {
        return None;
    }
    Some(text)
}

pub fn verified<'a>(key: &str, spec: &'a str, signature: &str) -> Option<&'a str> {
    if spec.len() > 4096 || spec.chars().any(char::is_control) {
        return None;
    }
    let key = PublicKey::decode(&envelope(key, 2)?).ok()?;
    let signature = Signature::decode(&envelope(signature, 4)?).ok()?;
    key.verify(spec.as_bytes(), &signature, false).ok()?;
    // The updater shares this key. Check the signed purpose here and the full schema in Node.
    let descriptor: serde_json::Value = serde_json::from_str(spec).ok()?;
    (descriptor.get("format")? == "free-cuda-1").then_some(spec)
}
