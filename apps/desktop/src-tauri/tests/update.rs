use super::{accepts, allowed, origin};
use serde_json::{Value, json};
use tauri::Url;
#[test]
fn https_channel_requires_a_public_key_and_signed_versions() {
    let base = "https://updates.example.invalid/beta/latest.json";
    let conf = json!({"requireSignedVersion":true,"pubkey":"public-test","endpoints":[base]});
    let endpoint = Url::parse(base).unwrap();
    assert!(origin(&conf).is_ok_and(|url| url == endpoint));
    for bad in [Value::Null, json!(""), json!({}), json!([])] {
        assert!(origin(&bad).is_err());
    }
    for k in ["pubkey", "requireSignedVersion", "endpoints"] {
        let mut raw = conf.clone();
        raw.as_object_mut().unwrap().remove(k);
        assert!(origin(&raw).is_err(), "{k}");
    }
    for (k, val) in [
        ("pubkey", json!("")),
        ("pubkey", json!("   ")),
        ("requireSignedVersion", json!(false)),
        ("endpoints", json!([])),
        ("endpoints", json!([base, base])),
        ("endpoints", json!([4])),
        ("endpoints", json!(base)),
    ] {
        let mut raw = conf.clone();
        raw[k] = val;
        assert!(origin(&raw).is_err(), "{k}");
    }
    for bad in [
        "allowDowngrades",
        "allow-downgrades",
        "dangerousInsecureTransportProtocol",
        "dangerousAcceptInvalidCerts",
        "dangerousAcceptInvalidHostnames",
        "dangerous-insecure-transport-protocol",
    ] {
        let mut raw = conf.clone();
        raw[bad] = json!(true);
        assert!(origin(&raw).is_err(), "{bad}");
    }
    for bad in [
        "file:///tmp/x",
        "http://test.invalid",
        "https://a@updates.example.invalid/path",
        "https://a:b@updates.example.invalid/x",
        "https://@updates.example.invalid",
        "https://updates.example.invalid?query",
        "https://updates.example.invalid#frag",
        " https://updates.example.invalid",
        "https:updates.example.invalid",
        "https://updates.example.invalid\\x",
        "https:///updates.example.invalid/path",
        "https://updates.example.invalid/a b",
    ] {
        let mut raw = conf.clone();
        raw["endpoints"] = json!([bad]);
        assert!(origin(&raw).is_err(), "{bad}");
    }
    for (other, yes) in [
        ("https://UPDATES.Example.invalid:443/app", true),
        ("https://updates.example.invalid/new%20app.exe", true),
        ("https://updates.example.invalid:444/app", false),
        ("https://updates.example.invalid.evil.invalid/app", false),
        ("http://updates.example.invalid/app", false),
        ("https://u@updates.example.invalid/app", false),
        ("https://updates.example.invalid/app?x", false),
        ("https://updates.example.invalid/app#x", false),
    ] {
        let u = Url::parse(other).unwrap();
        assert_eq!(allowed(&endpoint, &u), yes, "{other}");
        assert_eq!(allowed(&u, &endpoint), yes, "{other}");
    }
}
#[test]
fn strict_versions_keep_stable_installations_off_the_beta_channel() {
    for (old, new, yes) in [
        ("1.0.0", "1.0.1", true),
        ("1.0.0", "2.0.0", true),
        ("1.0.0", "1.0.0", false),
        ("1.0.2", "1.0.0", false),
        ("1.0.0", "2.0.0-beta.3", false),
        ("1.0.0-beta.1", "1.0.0-beta.2", true),
        ("1.0.0-beta.9", "1.0.0-beta.10", true),
        ("1.0.0-beta.1", "1.0.0", true),
        ("1.0.0-beta.1", "1.0.0-beta.1", false),
        ("1.0.0-beta.3", "1.0.0-beta.2", false),
        ("1.0.0-beta.2", "1.0.0-beta.3.test", false),
        ("1.0.0-beta.1", "1.0.0-beta.01", false),
        ("1.0.0", "1.0.1+ci", false),
        ("1.0.0+ci", "1.0.1", false),
        ("1.0.0-beta.0", "1.0.0", false),
        ("1.0.0-beta.a", "1.0.0", false),
        ("1.0.0-alpha.1", "1.0.0", false),
        ("1.0.0", "v1.0.2", false),
        ("", "1.0.0", false),
        ("1.0.0", "", false),
        ("1.0.1", "1.0", false),
    ] {
        assert_eq!(accepts(old, new), yes, "{old} => {new}");
    }
}
