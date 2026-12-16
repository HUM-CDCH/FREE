use super::*;
use tempfile::tempdir;

#[test]
fn archive_lock_lasts_until_release() {
    let dir = tempdir().unwrap();
    let first = Archive::open(dir.path().into()).unwrap();
    assert!(Archive::open(dir.path().into()).is_err());
    drop(first);
    Archive::open(dir.path().into()).unwrap();
}

#[test]
fn ticket_excludes_internal_files_and_paths_and_is_consumed_once() {
    let dir = tempdir().unwrap();
    let archive = Archive::open(dir.path().join("archive")).unwrap();
    let private = archive.root.join("inside.pdf");
    let source = dir.path().join("Atlante à.PDF");
    let other = dir.path().join("secret.txt");
    for path in [&private, &source, &other] {
        fs::write(path, b"%PDF-1.6").unwrap();
    }
    let tickets = archive.offer(&[private, source.clone(), other]);
    assert_eq!(tickets, json!([{"name":"Atlante à.PDF","ticket":1}]));
    assert_eq!(archive.consume(1).unwrap(), source.canonicalize().unwrap());
    assert!(archive.consume(1).is_err());
    let latest = archive.offer(&vec![source; LIMIT]);
    let first = latest[0]["ticket"].as_u64().unwrap();
    let extra = dir.path().join("another.pdf");
    fs::write(&extra, b"%PDF-1.6").unwrap();
    archive.offer(&[extra]);
    assert!(archive.consume(first).is_err());
    archive
        .tickets
        .lock()
        .unwrap()
        .files
        .get_mut(&(first + 1))
        .unwrap()
        .0 -= TTL;
    assert!(archive.consume(first + 1).is_err());
}

#[test]
fn documents_and_exports_stay_on_their_own_side_of_the_archive() {
    let dir = tempdir().unwrap();
    let archive = Archive::open(dir.path().join("archive")).unwrap();
    let pdfs = archive.root.join("pdfs");
    fs::create_dir(&pdfs).unwrap();
    let outside = dir.path().join("other.pdf");
    let managed = pdfs.join("saved.pdf");
    for path in [&outside, &managed] {
        fs::write(path, b"%PDF-1.6").unwrap();
    }
    assert!(archive.read_pdf(&outside).is_err());
    assert_eq!(archive.read_pdf(&managed).unwrap(), b"%PDF-1.6");
    assert!(
        archive
            .save(&archive.root.join("manifest.json"), "json", b"x")
            .is_err()
    );
    assert!(archive.save(&outside, "json", b"x").is_err());
    let target = dir.path().join("Export.CSV");
    let data = b"cell\r\n\xff";
    archive.save(&target, "csv", data).unwrap();
    assert_eq!(fs::read(&target).unwrap(), data);
    let implicit = dir.path().join("fresh");
    archive.save(&implicit, "csv", data).unwrap();
    assert!(archive.save(&implicit, "csv", b"no").is_err());
    assert_eq!(fs::read(implicit.with_extension("csv")).unwrap(), data);
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, dir.path().join("alias.csv")).unwrap();
    #[cfg(windows)]
    if std::os::windows::fs::symlink_file(&target, dir.path().join("alias.csv")).is_err() {
        return;
    }
    assert!(
        archive
            .save(&dir.path().join("alias.csv"), "csv", b"oops")
            .is_err()
    );
    assert_eq!(fs::read(&target).unwrap(), data);
}

#[test]
fn local_navigation_only() {
    assert_eq!(
        local(&"tauri://localhost/index.html".parse().unwrap()),
        cfg!(unix)
    );
    assert_eq!(
        local(&"http://tauri.localhost/".parse().unwrap()),
        cfg!(windows)
    );
    for value in [
        "https://tauri.localhost/",
        "http://user@tauri.localhost/",
        "tauri://user@localhost/",
        "tauri://localhost:9000/",
        "https://example.test/",
        "https://tauri.localhost.evil/",
        "file:///tmp/x",
        "javascript:alert(1)",
        "https://user@tauri.localhost/",
        "http://localhost:3000/",
    ] {
        assert!(!local(&value.parse().unwrap()));
    }
}

#[test]
fn group_kills_a_helper_left_alive_by_the_service() {
    use std::{
        thread,
        time::{Duration, Instant},
    };
    let temp = tempdir().unwrap();
    let pulse = temp.path().join("pulse");
    let mut command = Command::new("node");
    command.arg("-e").arg(r#"
        require('node:child_process').spawn(process.execPath,['-e',
          "setInterval(()=>require('node:fs').appendFileSync(process.argv[1],'x'),25);setTimeout(()=>process.exit(),5000)",
          process.argv[1]], {stdio:'ignore'}).unref();
        process.stdin.resume().on('end',()=>process.exit());
    "#).arg(&pulse);
    let bridge = Bridge::spawn(command).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while !pulse.exists() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(25))
    }
    assert!(pulse.exists());
    drop(bridge);
    thread::sleep(Duration::from_millis(100));
    let bytes = fs::read(&pulse).unwrap();
    thread::sleep(Duration::from_millis(160));
    assert_eq!(fs::read(&pulse).unwrap(), bytes);
}

#[test]
fn operations() {
    for name in [
        "state",
        "weights",
        "downloadWeights",
        "cancelDownload",
        "codexModels",
        "codexAuthStatus",
        "codexLoginStart",
        "codexLoginCancel",
        "codexLogout",
        "verifyWeights",
        "deleteWeights",
        "setPreferences",
        "markdown",
        "review",
        "keyring",
        "addConnection",
        "reauthorize",
        "conversation",
        "ask",
        "assign",
        "forget",
        "probe",
        "createProject",
        "renameProject",
        "deleteProject",
        "reprocess",
        "saveSchema",
        "approveSchema",
        "admit",
        "control",
        "resume",
        "decide",
        "finalize",
    ] {
        assert!(forwarded(name), "{name}");
    }
    let path = Path::new("sample.pdf");
    let without: Import =
        serde_json::from_value(json!({"projectId": "p1", "ocr": true, "ticket": 7})).unwrap();
    assert_eq!(
        without.payload(path),
        json!({"path": "sample.pdf", "projectId": "p1", "ocr": true})
    );
    assert!(without.payload(path).get("ocrModel").is_none());

    let null_model: Import = serde_json::from_value(
        json!({"projectId": "p1", "ocr": false, "ticket": 8, "ocrModel": null}),
    )
    .unwrap();
    assert_eq!(
        null_model.payload(path),
        json!({"path": "sample.pdf", "projectId": "p1", "ocr": false})
    );
    assert!(null_model.payload(path).get("ocrModel").is_none());

    let with_model: Import = serde_json::from_value(
        json!({"projectId": "p1", "ocr": true, "ticket": 9, "ocrModel": "surya"}),
    )
    .unwrap();
    assert_eq!(
        with_model.payload(path),
        json!({"path": "sample.pdf", "projectId": "p1", "ocr": true, "ocrModel": "surya"})
    );

    assert!(
        serde_json::from_value::<Import>(
            json!({"projectId": "p1", "ocr": true, "ticket": 10, "extra": 1})
        )
        .is_err()
    );
}
#[test]
fn private_operations() {
    for name in [
        "",
        "prepareExit",
        "drain",
        "cancelExit",
        "pdf",
        "importPDF",
        "choosePDF",
        "exit",
        "export",
        "load",
        "set",
        "sql",
        "constructor",
        "__proto__",
        "state ",
        "state\0",
        "launch",
        "shell",
        "openCodexLoginUrl",
    ] {
        assert!(!forwarded(name), "{name}");
    }
}
#[test]
fn exporter() {
    assert_eq!(
        export_bytes("AP+A8J+Mjw==").unwrap(),
        &[0u8, 255, 128, 240, 159, 140, 143]
    );
    for data in ["AA!=", "AA==\n", "AA==x", "==", "AA=A", "AB=="] {
        assert!(export_bytes(data).is_err());
    }
}
#[test]
fn packaged_service() {
    let root = std::env::temp_dir().join("Ü space");
    let profile = std::env::temp_dir().join("dati è");
    let codex_home = std::env::temp_dir().join("codex home è");
    let cmd = service_command(&profile, &codex_home, &root);
    let args: Vec<_> = cmd.get_args().map(Path::new).collect();
    assert_eq!(cmd.get_current_dir(), Some(root.as_path()));
    let node = if cfg!(windows) {
        "node/node.exe"
    } else {
        "node/bin/node"
    };
    let python = if cfg!(windows) {
        "python/python.exe"
    } else {
        "python/bin/python3"
    };
    assert_eq!(Path::new(cmd.get_program()), root.join(node));
    assert_eq!(
        args,
        [
            root.join("service/server.cjs"),
            profile.clone(),
            root.join(python),
            root.join("service/python"),
            root.join("service/src")
        ]
    );
    let envs: BTreeMap<_, _> = cmd
        .get_envs()
        .filter_map(|(k, v)| Some((k.to_str()?.to_owned(), v?.to_owned())))
        .collect();
    assert_eq!(
        envs.get("CODEX_HOME").map(|v| v.as_os_str()),
        Some(codex_home.as_os_str())
    );
    assert_eq!(
        envs.get("FREE_CODEX_PACKAGE").map(|v| v.as_os_str()),
        Some(root.join("codex").as_os_str())
    );
    if cfg!(debug_assertions) {
        assert_eq!(envs.get("FREE_CODEX_REQUIRED"), None);
        assert_eq!(
            envs.get("FREE_CODEX_DEV_FALLBACK").and_then(|v| v.to_str()),
            Some("1")
        );
    } else {
        assert_eq!(
            envs.get("FREE_CODEX_REQUIRED").and_then(|v| v.to_str()),
            Some("1")
        );
        assert_eq!(envs.get("FREE_CODEX_DEV_FALLBACK"), None);
    }
    for key in [
        "NODE_OPTIONS",
        "OPENAI_API_KEY",
        "KEI_EXTRACT_URL",
        "PYTHONPATH",
        "NODE_PATH",
    ] {
        assert!(!envs.contains_key(key), "unexpected inherited env {key}");
    }

    let staged = tempdir().unwrap();
    let codex_dir = staged.path().join("codex");
    fs::create_dir_all(&codex_dir).unwrap();
    fs::write(codex_dir.join("codex-package.json"), "{}").unwrap();
    let staged_cmd = service_command(&profile, &codex_home, staged.path());
    let staged_envs: BTreeMap<_, _> = staged_cmd
        .get_envs()
        .filter_map(|(k, v)| Some((k.to_str()?.to_owned(), v?.to_owned())))
        .collect();
    assert_eq!(
        staged_envs.get("FREE_CODEX_PACKAGE").map(|v| v.as_os_str()),
        Some(codex_dir.as_os_str())
    );
    assert_eq!(staged_envs.get("FREE_CODEX_DEV_FALLBACK"), None);
    assert_eq!(
        staged_envs.get("FREE_CODEX_REQUIRED").and_then(|v| v.to_str()),
        if cfg!(debug_assertions) {
            None
        } else {
            Some("1")
        }
    );
}

#[test]
fn codex_home_is_isolated_canonical_and_rejects_symlinks_and_archive_overlap() {
    let dir = tempdir().unwrap();
    let archive = Archive::open(dir.path().join("archive")).unwrap();
    let default_home = codex_home_dir_with(dir.path(), &archive.root, None).unwrap();
    assert_eq!(default_home, dir.path().join("codex-home").canonicalize().unwrap());
    assert!(!default_home.starts_with(&archive.root));
    assert!(!archive.root.starts_with(&default_home));
    assert!(fs::symlink_metadata(&default_home).unwrap().is_dir());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::symlink_metadata(&default_home).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }

    // Must never live inside archive/ or overlap archive root.
    assert!(prepare_codex_home(&archive.root.join("codex-home"), &archive.root).is_err());
    assert!(prepare_codex_home(&archive.root, &archive.root).is_err());
    assert!(prepare_codex_home(dir.path(), &archive.root).is_err());

    // Must reject regular file paths.
    let file_path = dir.path().join("not-a-dir");
    fs::write(&file_path, b"x").unwrap();
    assert!(prepare_codex_home(&file_path, &archive.root).is_err());

    // Debug harness override is honored only in debug builds; release always uses app_data_dir/codex-home.
    let custom_home = dir.path().join("custom-codex-home");
    let resolved_override =
        codex_home_dir_with(dir.path(), &archive.root, Some(custom_home.clone())).unwrap();
    if cfg!(debug_assertions) {
        assert_eq!(resolved_override, custom_home.canonicalize().unwrap());
    } else {
        assert_eq!(resolved_override, default_home);
    }

    // Must reject symlinked CODEX_HOME directory.
    let real_target = dir.path().join("real-target");
    fs::create_dir(&real_target).unwrap();
    let link_path = dir.path().join("linked-codex-home");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&real_target, &link_path).unwrap();
    #[cfg(windows)]
    if std::os::windows::fs::symlink_dir(&real_target, &link_path).is_err() {
        return;
    }
    assert!(prepare_codex_home(&link_path, &archive.root).is_err());
}

#[test]
fn restored_pdf_reads_only_the_selected_archive() {
    let allowed = panel::pdf_parent;
    let tmp = tempdir().unwrap();
    let dir = tmp.path().canonicalize().unwrap();
    let pdfs = dir.join("pdfs");
    let selector = dir.join("selector.json");
    let token = "archive-05e9dea7-3f93-4a43-92da-1774c5ab12cf";
    let selected = dir.join(token).join("pdfs");
    fs::create_dir(&pdfs).unwrap();
    fs::create_dir_all(&selected).unwrap();
    assert!(allowed(&dir, &pdfs));
    assert!(!allowed(&dir, &selected));
    assert!(!allowed(&dir, &dir));
    let selection = serde_json::to_string(&json!({"active":token,"former":"original"})).unwrap();
    fs::write(&selector, &selection).unwrap();
    assert!(allowed(&dir, &selected));
    assert!(!allowed(&dir, &pdfs));
    assert!(!allowed(&dir, &selected.join("inner")));
    for body in [
        "",
        "{}",
        "{\"active\":\"../other\"}",
        "{\"active\":\"original\",\"hide\":1}",
        "{\"active\":\"original\",\"former\":\"original\"}",
        "{\"active\":\"archive-xxxx\"}",
    ] {
        fs::write(&selector, body).unwrap();
        assert!(!allowed(&dir, &pdfs) && !allowed(&dir, &selected), "{body}");
    }
    fs::write(&selector, "{\"active\":\"original\"}").unwrap();
    assert!(allowed(&dir, &pdfs));
    fs::hard_link(&selector, dir.join("other")).unwrap();
    assert!(!allowed(&dir, &pdfs));
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "requires dbus-run-session, gnome-keyring-daemon and gdbus"]
fn secret_service() {
    if let Ok(expected) = std::env::var("FREE_TEST_SECRET_STATUS") {
        assert_eq!(
            tauri::async_runtime::block_on(linux::availability()),
            expected
        );
        return;
    }
    let home = tempdir().unwrap();
    let status = Command::new("dbus-run-session")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", home.path())
        .env("XDG_RUNTIME_DIR", home.path())
        .args(["--", "sh", "-ec", r#"
        check() { FREE_TEST_SECRET_STATUS="$1" "$exe" --ignored --exact tests::secret_service; }
        exe="$1"
        check missing
        printf %s synthetic | gnome-keyring-daemon --unlock --components=secrets >/dev/null
        gnome-keyring-daemon --start --components=secrets >/dev/null
        check available
        gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets \
          --method org.freedesktop.Secret.Service.Lock '["/org/freedesktop/secrets/collection/login"]'
        check locked
        check locked
        "#, "sh"])
        .arg(std::env::current_exe().unwrap())
        .status()
        .unwrap();
    assert!(status.success());
}

#[test]
#[ignore = "uses the Tauri CLI to generate and discard a test signing key"]
fn cuda_descriptor() {
    let dir = tempdir().unwrap();
    let signer = |args: &[&str]| {
        let cli = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("node_modules/@tauri-apps/cli/tauri.js");
        let status = Command::new("node")
            .current_dir(dir.path())
            .env_remove("TAURI_SIGNING_PRIVATE_KEY")
            .env_remove("TAURI_SIGNING_PRIVATE_KEY_PASSWORD")
            .arg(cli)
            .arg("signer")
            .args(args)
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
    };
    signer(&["generate", "--ci", "-w", "fixture"]);
    let key = fs::read_to_string(dir.path().join("fixture.pub")).unwrap();
    let sign = |name: &str, data: &str| {
        fs::write(dir.path().join(name), data).unwrap();
        signer(&["sign", "-f", "fixture", "--app-version", "1.0.0", name]);
        fs::read_to_string(dir.path().join(format!("{name}.sig"))).unwrap()
    };
    // Only the signed purpose belongs to the host. Node validates the component schema.
    let spec = r#"{"format":"free-cuda-1"}"#;
    let sig = sign("component.json", spec);
    assert_eq!(verify::verified(&key, spec, &sig), Some(spec));
    assert_eq!(verify::verified("", spec, &sig), None);
    assert_eq!(verify::verified(&key, spec, ""), None);
    assert_eq!(verify::verified(&key, &format!("{spec} "), &sig), None);
    let other = r#"{"format":"other"}"#;
    assert_eq!(
        verify::verified(&key, other, &sign("other.json", other)),
        None
    );
    let extra = STANDARD.encode(format!(
        "{}\nextra",
        String::from_utf8(STANDARD.decode(sig.trim()).unwrap()).unwrap()
    ));
    assert_eq!(verify::verified(&key, spec, &extra), None);
}

#[cfg(unix)]
#[test]
fn unix_inherited_lock_blocks_second_archive_while_child_ignores_eof() {
    let dir = tempdir().unwrap();
    let archive = Archive::open(dir.path().to_path_buf()).unwrap();
    let mut cmd = Command::new("node");
    cmd.arg("-e").arg("setInterval(() => {}, 1000)");
    let bridge = Bridge::spawn_locked(cmd, &archive._lock).unwrap();
    // Simulate parent lock release on abrupt shell crash while the child is still alive ignoring EOF.
    drop(archive);
    assert!(Archive::open(dir.path().to_path_buf()).is_err());
    bridge.shutdown();
    assert!(Archive::open(dir.path().to_path_buf()).is_ok());
}

#[test]
fn validate_codex_login_url_allows_only_official_https_auth_endpoints() {
    for valid in [
        "https://auth.openai.com/oauth/authorize",
        "https://auth.openai.com/oauth/authorize/",
        "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_123&state=fake-state",
        "https://auth.openai.com/codex/device",
        "https://auth.openai.com/codex/device?user_code=ABCD-EFGH",
        "https://AUTH.OPENAI.COM/oauth/authorize?state=upper",
    ] {
        let parsed = validate_codex_login_url(valid).expect(valid);
        assert_eq!(parsed.scheme(), "https");
        assert_eq!(parsed.host_str(), Some("auth.openai.com"));
    }

    for invalid in [
        "",
        "   ",
        "https://auth.openai.com/oauth/authorize?a=1 b=2",
        "https://auth.openai.com/oauth/authorize\n",
        "https://auth.openai.com/oauth/authorize\t",
        "https://auth.openai.com/oauth/authorize\0",
        "https://auth.openai.com\\oauth\\authorize",
        "http://auth.openai.com/oauth/authorize",
        "file:///C:/Windows/System32/calc.exe",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "https://example.test/oauth/authorize",
        "https://openai.com/oauth/authorize",
        "https://chatgpt.com/oauth/authorize",
        "https://auth.openai.com.evil.com/oauth/authorize",
        "https://evil.auth.openai.com/oauth/authorize",
        "https://auth.openai.com./oauth/authorize",
        "https://127.0.0.1/oauth/authorize",
        "https://[::1]/oauth/authorize",
        "https://auth.openai.com:443/oauth/authorize",
        "https://auth.openai.com:8443/oauth/authorize",
        "https://user@auth.openai.com/oauth/authorize",
        "https://user:pass@auth.openai.com/oauth/authorize",
        "https://auth.openai.com/oauth/authorize#fragment",
        "https://auth.openai.com/oauth/authorize#",
        "https://auth.openai.com/",
        "https://auth.openai.com/login",
        "https://auth.openai.com/oauth/token",
        "https://auth.openai.com/oauth/authorize/extra",
        "https://auth.openai.com/codex/device/extra",
        "https://auth.openai.com/oauth/../codex/device",
    ] {
        assert_eq!(
            validate_codex_login_url(invalid),
            Err(INVALID),
            "expected rejection for {invalid:?}"
        );
    }
}
