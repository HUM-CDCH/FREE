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
    assert_eq!(
        tickets,
        json!({
            "selected": 3,
            "files": [{"name": "Atlante à.PDF", "ticket": 1}],
            "rejected": [
                {"position": 1, "reason": "unavailable"},
                {"position": 3, "reason": "not_pdf"}
            ]
        })
    );
    assert_eq!(archive.consume(1).unwrap(), source.canonicalize().unwrap());
    assert!(archive.consume(1).is_err());

    // Atomic batch ticket consumption rejects duplicate/invalid tickets without consuming valid ones.
    let multi_a = dir.path().join("batch-a.pdf");
    let multi_b = dir.path().join("batch-b.pdf");
    fs::write(&multi_a, b"%PDF-1.6").unwrap();
    fs::write(&multi_b, b"%PDF-1.6").unwrap();
    let offered_multi = archive.offer(&[multi_a.clone(), multi_b.clone()]);
    let ta = offered_multi["files"][0]["ticket"].as_u64().unwrap();
    let tb = offered_multi["files"][1]["ticket"].as_u64().unwrap();
    assert!(archive.consume_many(&[ta, ta]).is_err());
    assert!(archive.consume_many(&[ta, 999_999]).is_err());
    let consumed = archive.consume_many(&[ta, tb]).unwrap();
    assert_eq!(
        consumed,
        vec![
            multi_a.canonicalize().unwrap(),
            multi_b.canonicalize().unwrap()
        ]
    );
    assert!(archive.consume(ta).is_err());
    assert!(archive.consume(tb).is_err());
    let latest = archive.offer(&vec![source; LIMIT]);
    let first = latest["files"][0]["ticket"].as_u64().unwrap();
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
fn pdf_selection_is_complete_or_refused_without_evicting_any_existing_ticket() {
    let dir = tempdir().unwrap();
    let archive = Archive::open(dir.path().join("archive")).unwrap();
    let paths = (1..=257)
        .map(|i| {
            let path = dir.path().join(format!("document-{i}.pdf"));
            fs::write(&path, b"%PDF-1.6").unwrap();
            path
        })
        .collect::<Vec<_>>();
    for size in [255, 256] {
        let selection = archive.offer(&paths[..size]);
        assert_eq!(selection["selected"], size);
        assert_eq!(selection["files"].as_array().unwrap().len(), size);
        assert_eq!(selection["rejected"], json!([]));
        assert_eq!(
            selection["files"][size - 1]["name"],
            format!("document-{size}.pdf")
        );
        let first = selection["files"][0]["ticket"].as_u64().unwrap();
        assert_eq!(
            archive.offer(&paths),
            json!({"selected": 257, "files": [], "rejected": [], "limit": 256})
        );
        assert_eq!(archive.tickets.lock().unwrap().files.len(), size);
        assert_eq!(
            archive.consume(first).unwrap(),
            paths[0].canonicalize().unwrap()
        );
        archive.tickets.lock().unwrap().files.clear();
    }
}

#[test]
fn pdf_selection_reports_positions_and_counts_unicode_scalars_including_the_extension() {
    let dir = tempdir().unwrap();
    let archive = Archive::open(dir.path().join("archive")).unwrap();
    let pdf = |n: usize| {
        let path = dir.path().join(format!("📄{}.pdf", "x".repeat(n - 5)));
        fs::write(&path, b"%PDF-1.6").unwrap();
        path
    };
    let mixed = archive.offer(&[pdf(181), PathBuf::new(), pdf(180)]);
    assert_eq!(mixed["selected"], 3);
    assert_eq!(mixed["files"].as_array().unwrap().len(), 1);
    assert_eq!(
        mixed["files"][0]["name"].as_str().unwrap().chars().count(),
        180
    );
    assert_eq!(
        mixed["rejected"],
        json!([
            {"position": 1, "reason": "filename_too_long"},
            {"position": 2, "reason": "unavailable"}
        ])
    );
    assert_eq!(archive.tickets.lock().unwrap().files.len(), 1);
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
        "parsedDocument",
        "review",
        "durableRead",
        "durablePage",
        "durableCommand",
        "durableSaveSelection",
        "durableAdoptSelection",
        "durableSaveCorrection",
        "durableSaveCellApproval",
        "durableFinalize",
        "durableHistory",
        "documentHistory",
        "valueHistory",
        "durableFeedback",
        "durableSetFeedbackIncluded",
        "comparePages",
        "listProjectExtractions",
        "openBatchExtraction",
        "estimateBatchExtraction",
        "compareBatchExtractions",
        "listProjectPins",
        "toggleProjectPin",
        "selectProjectTemplate",
        "deleteSourceDocument",
        "listSourceIngestions",
        "retrySourceIngestion",
        "dismissSourceIngestion",
        "keyring",
        "addConnection",
        "reauthorize",
        "assign",
        "forget",
        "probe",
        "listModels",
        "createProject",
        "renameProject",
        "deleteProject",
        "reprocess",
        "listExtractionSchemas",
        "listSchemaRevisions",
        "getSchemaRevision",
        "initializeSchemaRevision",
        "appendSchemaRevision",
        "renameExtractionSchema",
        "deleteExtractionSchema",
        "stabiliseSchemaRevision",
        "listProjectChat",
        "appendProjectChat",
        "updateProjectChatProposal",
        "removeProjectChatEntry",
        "clearProjectChat",
        "generateSchema",
        "schemaChat",
        "editSchema",
        "proposeCorrections",
        "previewSchemaImport",
        "cancelOperation",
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
        json!({"projectId": "p1", "ocr": true, "ticket": 9, "ocrModel": "surya", "layout": "spread"}),
    )
    .unwrap();
    assert_eq!(
        with_model.payload(path),
        json!({"path": "sample.pdf", "projectId": "p1", "ocr": true, "ocrModel": "surya", "layout": "spread"})
    );

    let queue_req: QueueSourceIngestions = serde_json::from_value(json!({
        "projectId": "p1",
        "ocr": true,
        "ocrModel": "surya",
        "files": [
            {"ticket": 1, "layout": "spread"},
            {"ticket": 2}
        ]
    }))
    .unwrap();
    assert_eq!(
        queue_req.payload(&[PathBuf::from("a.pdf"), PathBuf::from("b.pdf")]),
        json!({
            "projectId": "p1",
            "ocr": true,
            "ocrModel": "surya",
            "files": [
                {"path": "a.pdf", "layout": "spread"},
                {"path": "b.pdf"}
            ]
        })
    );
    assert!(
        serde_json::from_value::<QueueSourceIngestions>(json!({
            "projectId": "p1",
            "ocr": false,
            "files": [{"ticket": 1, "path": "/etc/passwd"}]
        }))
        .is_err()
    );

    let save_pdf: SaveSourcePdf = serde_json::from_value(json!({
        "projectId": "p1",
        "sourceDocumentId": "d1",
        "filename": "report.pdf"
    }))
    .unwrap();
    assert_eq!(save_pdf.project_id, "p1");
    assert_eq!(save_pdf.source_document_id, "d1");
    assert_eq!(
        export_filename_hint(save_pdf.filename.as_deref(), "pdf"),
        "report.pdf"
    );
    assert!(
        serde_json::from_value::<SaveSourcePdf>(json!({
            "projectId": "p1",
            "sourceDocumentId": "d1",
            "path": "/tmp/raw.pdf"
        }))
        .is_err()
    );

    assert!(
        serde_json::from_value::<Import>(
            json!({"projectId": "p1", "ocr": true, "ticket": 10, "extra": 1})
        )
        .is_err()
    );

    let save_req: SaveExport = serde_json::from_value(json!({
        "format": "xlsx",
        "filename": "../report:2026?.xlsx",
        "data": "AQID"
    }))
    .unwrap();
    assert_eq!(export_format(&save_req.format).unwrap(), "xlsx");
    assert_eq!(export_bytes(&save_req.data).unwrap(), vec![1, 2, 3]);
    assert_eq!(
        export_filename_hint(save_req.filename.as_deref(), "xlsx"),
        "report2026.xlsx"
    );
    assert_eq!(export_filename_hint(None, "csv"), "FREE.csv");
    assert_eq!(export_filename_hint(Some("...///..."), "json"), "FREE.json");
    assert_eq!(
        export_filename_hint(Some("compare-diff"), "csv"),
        "compare-diff.csv"
    );
    assert_eq!(
        export_filename_hint(Some("Atlante àà"), "csv"),
        "Atlante àà.csv"
    );
    assert_eq!(
        export_filename_hint(Some("résumé.CSV"), "csv"),
        "résumé.csv"
    );
    assert!(
        serde_json::from_value::<SaveExport>(json!({
            "format": "csv",
            "data": "AQID",
            "extra": true
        }))
        .is_err()
    );
    assert!(export_format("pdf").is_err());
}
#[test]
fn private_operations() {
    for name in [
        "",
        "prepareExit",
        "drain",
        "cancelExit",
        "pdf",
        "sourcePdfInfo",
        "saveSourcePdf",
        "importPDF",
        "choosePDF",
        "pickPdfs",
        "queueSourceIngestions",
        "exit",
        "export",
        "exportBatch",
        "saveExport",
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
        "hardware",
        "conversation",
        "ask",
        "saveSchema",
        "approveSchema",
        "saveDefinition",
        "approveDefinition",
        "quit_flush_ack",
    ] {
        assert!(!forwarded(name), "{name}");
    }
}

#[test]
fn tauri_main_window_capability_allows_event_listen_and_unlisten() {
    let raw = fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tauri.conf.json")).unwrap();
    let cfg: Value = serde_json::from_str(&raw).unwrap();
    let caps = cfg["app"]["security"]["capabilities"]
        .as_array()
        .expect("capabilities array");
    let main_cap = caps
        .iter()
        .find(|cap| {
            cap["windows"]
                .as_array()
                .is_some_and(|w| w.iter().any(|v| v == "main"))
        })
        .expect("main window capability");
    let perms: Vec<&str> = main_cap["permissions"]
        .as_array()
        .expect("permissions array")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        perms.contains(&"core:event:allow-listen"),
        "missing core:event:allow-listen in {perms:?}"
    );
    assert!(
        perms.contains(&"core:event:allow-unlisten"),
        "missing core:event:allow-unlisten in {perms:?}"
    );
}
#[test]
fn export_filename_keeps_version_and_comparison_suffixes_within_native_limits() {
    for source in ["Scan".repeat(65), "📝".repeat(110), "商品".repeat(45)] {
        for kind in [
            "extraction-result-s12345",
            "batch-extraction-results",
            "compare-runs",
            "batch-compare",
        ] {
            let name = format!("../{source}-{kind}.XLSX");
            let hint = export_filename_hint(Some(&name), "xlsx");
            assert!(hint.starts_with(source.chars().next().unwrap()));
            assert!(hint.ends_with(&format!("-{kind}.xlsx")));
            assert!(hint.len() <= 255 && hint.chars().count() <= 125);
            assert!(!hint.contains('/'));
        }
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
    let codex_runtime = std::env::temp_dir().join("codex runtime è");
    let cmd = service_command(&profile, Some(&codex_home), Some(&codex_runtime), &root);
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
        envs.get("FREE_CODEX_RUNTIME_ROOT").map(|v| v.as_os_str()),
        Some(codex_runtime.as_os_str())
    );
    assert_eq!(envs.get("FREE_CODEX_PACKAGE"), None);
    if cfg!(debug_assertions) {
        assert_eq!(envs.get("FREE_CODEX_REQUIRED"), None);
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
    // M12: FREE_CLAUDE_BIN is explicitly forwarded to the writer when set in host environment.
    let prior_claude = env::var_os("FREE_CLAUDE_BIN");
    let custom_claude = root.join("custom-claude");
    unsafe { env::set_var("FREE_CLAUDE_BIN", &custom_claude); }
    let claude_cmd = service_command(&profile, Some(&codex_home), Some(&codex_runtime), &root);
    match prior_claude {
        Some(v) => unsafe { env::set_var("FREE_CLAUDE_BIN", v); },
        None => unsafe { env::remove_var("FREE_CLAUDE_BIN"); },
    }
    let claude_envs: BTreeMap<_, _> = claude_cmd
        .get_envs()
        .filter_map(|(k, v)| Some((k.to_str()?.to_owned(), v?.to_owned())))
        .collect();
    assert_eq!(
        claude_envs.get("FREE_CLAUDE_BIN").map(|v| v.as_os_str()),
        Some(custom_claude.as_os_str())
    );

    for method in [
        "codexRuntimeInstall",
        "codexRuntimeCancel",
        "codexRuntimeVerify",
        "codexRuntimeRemove",
    ] {
        assert!(forwarded(method), "expected {method} in forwarded allowlist");
    }

    let staged = tempdir().unwrap();
    let codex_dir = staged.path().join("codex");
    fs::create_dir_all(&codex_dir).unwrap();
    fs::write(codex_dir.join("codex-package.json"), "{}").unwrap();
    let staged_cmd = service_command(&profile, Some(&codex_home), Some(&codex_runtime), staged.path());
    let staged_envs: BTreeMap<_, _> = staged_cmd
        .get_envs()
        .filter_map(|(k, v)| Some((k.to_str()?.to_owned(), v?.to_owned())))
        .collect();
    assert_eq!(
        staged_envs.get("FREE_CODEX_RUNTIME_ROOT").map(|v| v.as_os_str()),
        Some(codex_runtime.as_os_str())
    );
    assert_eq!(staged_envs.get("FREE_CODEX_DEV_FALLBACK"), None);
    if cfg!(debug_assertions) {
        assert_eq!(
            staged_envs.get("FREE_CODEX_PACKAGE").map(|v| v.as_os_str()),
            Some(codex_dir.as_os_str())
        );
        assert_eq!(staged_envs.get("FREE_CODEX_REQUIRED"), None);
    } else {
        assert_eq!(staged_envs.get("FREE_CODEX_PACKAGE"), None);
        assert_eq!(
            staged_envs.get("FREE_CODEX_REQUIRED").and_then(|v| v.to_str()),
            Some("1")
        );
    }
}

#[test]
fn codex_runtime_dir_is_isolated_local_and_rejects_overlap_and_symlinks() {
    let dir = tempdir().unwrap();
    let local = dir.path().join("local");
    fs::create_dir_all(&local).unwrap();
    let archive = Archive::open(dir.path().join("archive")).unwrap();
    let home = codex_home_dir_with(dir.path(), &archive.root, None).unwrap();
    let runtime = codex_runtime_dir_with(&local, &archive.root, Some(&home), None).unwrap();
    assert_eq!(runtime, local.join("codex").canonicalize().unwrap());
    assert!(!runtime.starts_with(&archive.root));
    assert!(!runtime.starts_with(&home));
    assert!(!home.starts_with(&runtime));

    // Must reject overlapping archive or codex-home.
    assert!(prepare_private_codex_dir(&archive.root.join("codex"), &archive.root, Some(&home)).is_err());
    assert!(prepare_private_codex_dir(&home.join("runtime"), &archive.root, Some(&home)).is_err());
    assert!(prepare_private_codex_dir(&home, &archive.root, Some(&home)).is_err());

    // Must reject symlinked runtime directory.
    let target_dir = dir.path().join("real-runtime");
    fs::create_dir(&target_dir).unwrap();
    let link_dir = dir.path().join("linked-runtime");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target_dir, &link_dir).unwrap();
    #[cfg(windows)]
    if std::os::windows::fs::symlink_dir(&target_dir, &link_dir).is_err() {
        return;
    }
    assert!(prepare_private_codex_dir(&link_dir, &archive.root, Some(&home)).is_err());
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

#[test]
fn hardware_params_only_accept_empty_or_boolean_refresh() {
    assert_eq!(hardware::parse_hardware_params(&json!({})), Ok(false));
    assert_eq!(
        hardware::parse_hardware_params(&json!({ "refresh": false })),
        Ok(false)
    );
    assert_eq!(
        hardware::parse_hardware_params(&json!({ "refresh": true })),
        Ok(true)
    );
    for bad in [
        json!(null),
        json!([]),
        json!({ "refresh": "true" }),
        json!({ "refresh": 1 }),
        json!({ "extra": true }),
        json!({ "refresh": true, "extra": 1 }),
    ] {
        assert_eq!(
            hardware::parse_hardware_params(&bad),
            Err("invalid_request"),
            "expected rejection for {bad}"
        );
    }
}

#[test]
fn hardware_dxgi_classification_filters_software_and_classifies_vendors() {
    let gib = 1024u64 * 1024 * 1024;
    // Microsoft Basic Render Driver (0x1414 or software flag) must be excluded.
    assert!(
        hardware::classify_dxgi_adapter(
            0x1414,
            "Microsoft Basic Render Driver",
            0,
            8 * gib,
            None,
            0,
            None,
            Some((1, 0))
        )
        .is_none()
    );
    assert!(
        hardware::classify_dxgi_adapter(
            0x10de,
            "Software Fake",
            4 * gib,
            8 * gib,
            None,
            2,
            None,
            Some((2, 0))
        )
        .is_none()
    );

    // Intel iGPU + NVIDIA dGPU
    let igpu = hardware::classify_dxgi_adapter(
        0x8086,
        "Intel(R) UHD Graphics 770",
        128 * 1024 * 1024,
        8 * gib,
        Some(128 * 1024 * 1024),
        0,
        Some("31.0.101.5186".into()),
        Some((10, 0)),
    )
    .unwrap();
    assert_eq!(igpu.adapter.vendor, hardware::Vendor::Intel);
    assert_eq!(igpu.adapter.kind, hardware::AdapterKind::Integrated);
    assert!(!igpu.needs_nvidia_enrichment);

    let dgpu = hardware::classify_dxgi_adapter(
        0x10de,
        "NVIDIA GeForce RTX 4070",
        12 * gib,
        16 * gib,
        Some(11 * gib),
        0,
        Some("32.0.15.7012".into()),
        Some((20, 1)),
    )
    .unwrap();
    assert_eq!(dgpu.adapter.vendor, hardware::Vendor::Nvidia);
    assert_eq!(dgpu.adapter.kind, hardware::AdapterKind::Discrete);
    assert!(dgpu.needs_nvidia_enrichment);

    // AMD Radeon 16 GB
    let amd = hardware::classify_dxgi_adapter(
        0x1002,
        "AMD Radeon RX 7800 XT",
        16 * gib,
        16 * gib,
        Some(15 * gib),
        0,
        None,
        Some((30, 0)),
    )
    .unwrap();
    assert_eq!(amd.adapter.vendor, hardware::Vendor::Amd);
    assert_eq!(amd.adapter.kind, hardware::AdapterKind::Discrete);
    assert!(!amd.needs_nvidia_enrichment);

    // Intel Arc discrete
    let arc = hardware::classify_dxgi_adapter(
        0x8086,
        "Intel(R) Arc(TM) A770 Graphics",
        16 * gib,
        16 * gib,
        Some(15 * gib),
        0,
        None,
        Some((40, 0)),
    )
    .unwrap();
    assert_eq!(arc.adapter.vendor, hardware::Vendor::Intel);
    assert_eq!(arc.adapter.kind, hardware::AdapterKind::Discrete);
}

#[test]
fn hardware_nvidia_merge_matches_by_luid_strips_keys_and_handles_missing_and_partial() {
    let gib = 1024u64 * 1024 * 1024;
    let base_adapters = vec![
        hardware::classify_dxgi_adapter(
            0x10de,
            "NVIDIA GTX 1060 6GB",
            6 * gib,
            8 * gib,
            Some(5 * gib),
            0,
            None,
            Some((100, 0)),
        )
        .unwrap(),
        hardware::classify_dxgi_adapter(
            0x10de,
            "NVIDIA RTX 4070",
            12 * gib,
            8 * gib,
            Some(11 * gib),
            0,
            None,
            Some((200, 0)),
        )
        .unwrap(),
    ];

    let nv = hardware::NvidiaProbeOutput {
        driver_state: hardware::DriverState::Available,
        driver_api_version: Some(13000),
        devices: vec![
            hardware::NvidiaDeviceRecord {
                name: "NVIDIA RTX 4070".into(),
                total_bytes: Some(12 * gib),
                compute_major: Some(8),
                compute_minor: Some(9),
                match_key: Some(hardware::MatchKey::Luid { low: 200, high: 0 }),
            },
            hardware::NvidiaDeviceRecord {
                name: "NVIDIA GTX 1060 6GB".into(),
                total_bytes: Some(6 * gib),
                compute_major: Some(6),
                compute_minor: Some(1),
                match_key: Some(hardware::MatchKey::Luid { low: 100, high: 0 }),
            },
        ],
    };

    let report = hardware::finalize_report(
        1,
        hardware::Platform::Windows,
        hardware::Arch::X86_64,
        hardware::BaseProbeOutput {
            memory_bytes: Some(32 * gib),
            unified: false,
            virtualized: Some(false),
            adapters: base_adapters.clone(),
            issues: Vec::new(),
        },
        Some(Ok(nv)),
    );
    assert_eq!(report.status, hardware::ProbeStatus::Ok);
    assert_eq!(report.adapters.len(), 2);
    assert_eq!(report.adapters[0].cuda.as_ref().unwrap().compute_major, Some(6));
    assert_eq!(report.adapters[0].cuda.as_ref().unwrap().compute_minor, Some(1));
    assert_eq!(report.adapters[1].cuda.as_ref().unwrap().compute_major, Some(8));
    assert_eq!(report.adapters[1].cuda.as_ref().unwrap().compute_minor, Some(9));

    // Serialized JSON must never contain LUID, PCI, UUID, or serial fields.
    let serialized = serde_json::to_string(&report).unwrap();
    for forbidden in ["luid", "match_key", "matchKey", "pci", "uuid", "serial"] {
        assert!(
            !serialized.to_ascii_lowercase().contains(forbidden),
            "forbidden field {forbidden} in {serialized}"
        );
    }

    // NVIDIA probe timeout preserves DXGI base inventory with status=partial.
    let partial = hardware::finalize_report(
        2,
        hardware::Platform::Windows,
        hardware::Arch::X86_64,
        hardware::BaseProbeOutput {
            memory_bytes: Some(32 * gib),
            unified: false,
            virtualized: Some(false),
            adapters: base_adapters.clone(),
            issues: Vec::new(),
        },
        Some(Err(hardware::HardwareIssue::NvidiaProbeTimeout)),
    );
    assert_eq!(partial.status, hardware::ProbeStatus::Partial);
    assert_eq!(partial.adapters.len(), 2);
    assert!(partial.issues.contains(&hardware::HardwareIssue::NvidiaProbeTimeout));

    // Missing nvcuda.dll marks driverState=missing.
    let missing = hardware::finalize_report(
        3,
        hardware::Platform::Windows,
        hardware::Arch::X86_64,
        hardware::BaseProbeOutput {
            memory_bytes: Some(16 * gib),
            unified: false,
            virtualized: Some(false),
            adapters: base_adapters,
            issues: Vec::new(),
        },
        Some(Ok(hardware::NvidiaProbeOutput {
            driver_state: hardware::DriverState::Missing,
            driver_api_version: None,
            devices: Vec::new(),
        })),
    );
    assert_eq!(
        missing.adapters[0].cuda.as_ref().unwrap().driver_state,
        hardware::DriverState::Missing
    );
    assert!(missing.issues.contains(&hardware::HardwareIssue::NvidiaDriverMissing));
}

#[test]
fn hardware_linux_sysfs_scanner_handles_amd_nvidia_nouveau_virtio_and_wsl() {
    let dir = tempdir().unwrap();
    let sys = dir.path().join("sys");
    let dev = dir.path().join("dev");
    let proc = dir.path().join("proc");
    let pci = sys.join("bus/pci/devices");
    fs::create_dir_all(&pci).unwrap();
    fs::create_dir_all(&dev).unwrap();
    fs::create_dir_all(proc.join("driver/nvidia")).unwrap();

    fs::write(proc.join("meminfo"), "MemTotal:       33554432 kB\nMemFree: 1000 kB\n").unwrap();
    fs::write(
        proc.join("driver/nvidia/version"),
        "NVRM version: NVIDIA UNIX x86_64 Kernel Module  570.124.04  Tue Jan 1 2026\n",
    )
    .unwrap();
    fs::write(dev.join("kfd"), "available").unwrap();

    // Non-display PCI device (network controller 0x020000) should be ignored.
    let nic = pci.join("dev0_nic");
    fs::create_dir(&nic).unwrap();
    fs::write(nic.join("pci_slot"), "0000:00:1f.6\n").unwrap();
    fs::write(nic.join("class"), "0x020000\n").unwrap();
    fs::write(nic.join("vendor"), "0x8086\n").unwrap();

    // AMD Radeon 16 GiB with amdgpu
    let amd = pci.join("dev1_amd");
    fs::create_dir(&amd).unwrap();
    fs::write(amd.join("pci_slot"), "0000:01:00.0\n").unwrap();
    fs::write(amd.join("class"), "0x030000\n").unwrap();
    fs::write(amd.join("vendor"), "0x1002\n").unwrap();
    fs::write(amd.join("device"), "0x747e\n").unwrap();
    fs::write(amd.join("driver_name"), "amdgpu\n").unwrap();
    fs::write(amd.join("mem_info_vram_total"), "17179869184\n").unwrap();
    fs::write(amd.join("mem_info_vram_used"), "1073741824\n").unwrap();

    // NVIDIA on nouveau
    let nouv = pci.join("dev2_nouveau");
    fs::create_dir(&nouv).unwrap();
    fs::write(nouv.join("pci_slot"), "0000:02:00.0\n").unwrap();
    fs::write(nouv.join("class"), "0x030000\n").unwrap();
    fs::write(nouv.join("vendor"), "0x10de\n").unwrap();
    fs::write(nouv.join("driver_name"), "nouveau\n").unwrap();

    // Virtio paravirtual adapter
    let virt = pci.join("dev3_virtio");
    fs::create_dir(&virt).unwrap();
    fs::write(virt.join("pci_slot"), "0000:03:00.0\n").unwrap();
    fs::write(virt.join("class"), "0x030000\n").unwrap();
    fs::write(virt.join("vendor"), "0x1af4\n").unwrap();
    fs::write(virt.join("driver_name"), "virtio-gpu\n").unwrap();

    let out = hardware::linux::scan_sysfs(&sys, &dev, &proc);
    assert_eq!(out.memory_bytes, Some(33554432u64 * 1024));
    assert_eq!(out.adapters.len(), 3);

    assert_eq!(out.adapters[0].adapter.vendor, hardware::Vendor::Amd);
    assert_eq!(out.adapters[0].adapter.dedicated_bytes, Some(17179869184));
    assert_eq!(
        out.adapters[0].adapter.budget_remaining_bytes,
        Some(17179869184 - 1073741824)
    );
    assert_eq!(
        out.adapters[0].adapter.rocm.as_ref().unwrap().kfd_accessible,
        hardware::KfdAccessibility::Available
    );
    assert!(!out.adapters[0].needs_nvidia_enrichment);

    assert_eq!(out.adapters[1].adapter.vendor, hardware::Vendor::Nvidia);
    assert!(!out.adapters[1].needs_nvidia_enrichment);
    assert_eq!(
        out.adapters[1].adapter.cuda.as_ref().unwrap().driver_state,
        hardware::DriverState::Missing
    );
    assert!(out.issues.contains(&hardware::HardwareIssue::NvidiaNouveauDriver));

    assert_eq!(out.adapters[2].adapter.vendor, hardware::Vendor::Virtual);
    assert_eq!(out.adapters[2].adapter.kind, hardware::AdapterKind::Virtual);
}

#[test]
fn hardware_macos_apple_silicon_sanitization_and_adapter_cap() {
    let gib = 1024u64 * 1024 * 1024;
    for total in [8 * gib, 16 * gib, 24 * gib] {
        let base = hardware::macos::build_macos_base(Some(total), Some("Apple M3 Pro"), true);
        assert!(base.unified);
        assert_eq!(base.memory_bytes, Some(total));
        assert_eq!(base.adapters.len(), 1);
        assert_eq!(base.adapters[0].adapter.vendor, hardware::Vendor::Apple);
        assert_eq!(base.adapters[0].adapter.kind, hardware::AdapterKind::Unified);
        assert_eq!(base.adapters[0].adapter.dedicated_bytes, None);
    }

    // Sanitization strips control chars and truncates to 128 chars.
    let dirty = format!("RTX\x00\x07\n\t {}", "A".repeat(500));
    let clean = hardware::sanitize_name(&dirty);
    assert_eq!(clean.chars().count(), hardware::MAX_NAME_CHARS);
    assert!(!clean.chars().any(|c| c.is_control()));

    // Adapter cap at MAX_ADAPTERS (8) emits AdapterLimitReached.
    let mut many = Vec::new();
    for i in 0..12 {
        many.push(
            hardware::classify_dxgi_adapter(
                0x1002,
                &format!("Radeon #{i}"),
                8 * gib,
                8 * gib,
                None,
                0,
                None,
                None,
            )
            .unwrap(),
        );
    }
    let capped = hardware::finalize_report(
        1,
        hardware::Platform::Windows,
        hardware::Arch::X86_64,
        hardware::BaseProbeOutput {
            memory_bytes: Some(32 * gib),
            unified: false,
            virtualized: Some(false),
            adapters: many,
            issues: Vec::new(),
        },
        None,
    );
    assert_eq!(capped.adapters.len(), hardware::MAX_ADAPTERS);
    assert!(capped.issues.contains(&hardware::HardwareIssue::AdapterLimitReached));
}

#[test]
fn hardware_helper_timeout_and_cache_rate_limit_and_coarse_summary() {
    // Timeout kills & reaps sleeping helper and returns HelperError::Timeout.
    let mut sleeper = Command::new("node");
    sleeper
        .arg("-e")
        .arg("setTimeout(() => process.stdout.write('{}'), 10000)")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    let start = Instant::now();
    let res = hardware::run_command_with_timeout(
        sleeper,
        Duration::from_millis(150),
        hardware::MAX_STDOUT_BYTES,
    );
    assert_eq!(res, Err(hardware::HelperError::Timeout));
    assert!(start.elapsed() < Duration::from_secs(2));

    // Cache starts empty (summary line is None without triggering a probe),
    // deduplicates concurrent requests, and rate-limits refresh.
    let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let calls_ref = std::sync::Arc::clone(&calls);
    let cache = hardware::HardwareCache::with_probe(
        Duration::from_secs(60),
        std::sync::Arc::new(move |generation| {
            calls_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            hardware::finalize_report(
                generation,
                hardware::Platform::Windows,
                hardware::Arch::X86_64,
                hardware::BaseProbeOutput {
                    memory_bytes: Some(32 * 1024 * 1024 * 1024),
                    unified: false,
                    virtualized: Some(false),
                    adapters: vec![
                        hardware::classify_dxgi_adapter(
                            0x10de,
                            "NVIDIA RTX 4070",
                            12 * 1024 * 1024 * 1024,
                            16 * 1024 * 1024 * 1024,
                            None,
                            0,
                            None,
                            None,
                        )
                        .unwrap(),
                    ],
                    issues: Vec::new(),
                },
                None,
            )
        }),
    );

    assert_eq!(cache.cached_summary_line(), None);
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);

    let r1 = tauri::async_runtime::block_on(cache.get(false));
    assert_eq!(r1.generation, 1);
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(
        cache.cached_summary_line().as_deref(),
        Some("GPU nvidia, 12 GiB")
    );

    // Rate-limited refresh returns cached generation 1 without re-probing.
    let r2 = tauri::async_runtime::block_on(cache.get(true));
    assert_eq!(r2.generation, 1);
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);

    // True concurrent single-flight deduplication and failed-cache summary suppression.
    let conc_calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let conc_ref = std::sync::Arc::clone(&conc_calls);
    let conc_cache = std::sync::Arc::new(hardware::HardwareCache::with_probe(
        Duration::from_secs(60),
        std::sync::Arc::new(move |generation| {
            conc_ref.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(80));
            hardware::fallback_report(
                generation,
                hardware::ProbeStatus::Timeout,
                hardware::HardwareIssue::ProbeTimeout,
            )
        }),
    ));
    let (a, b, c) = tauri::async_runtime::block_on(async {
        let c1 = std::sync::Arc::clone(&conc_cache);
        let c2 = std::sync::Arc::clone(&conc_cache);
        let c3 = std::sync::Arc::clone(&conc_cache);
        let h1 = tokio::spawn(async move { c1.get(false).await });
        let h2 = tokio::spawn(async move { c2.get(false).await });
        let h3 = tokio::spawn(async move { c3.get(false).await });
        (h1.await.unwrap(), h2.await.unwrap(), h3.await.unwrap())
    });
    assert_eq!(conc_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!((a.generation, b.generation, c.generation), (1, 1, 1));
    assert_eq!(a.status, hardware::ProbeStatus::Timeout);
    assert_eq!(conc_cache.cached_summary_line(), None);
}

#[test]
fn hardware_edge_cases_multigpu_luid_wsl_dxg_base_failure_and_amd_apu() {
    let gib = 1024u64 * 1024 * 1024;
    // 1. Multi-GPU: Adapter A (LUID 100) must NOT steal Adapter B (LUID 200) when CUDA exposes only B.
    let adapters = vec![
        hardware::classify_dxgi_adapter(
            0x10de,
            "NVIDIA GPU A",
            6 * gib,
            8 * gib,
            None,
            0,
            None,
            Some((100, 0)),
        )
        .unwrap(),
        hardware::classify_dxgi_adapter(
            0x10de,
            "NVIDIA GPU B",
            12 * gib,
            8 * gib,
            None,
            0,
            None,
            Some((200, 0)),
        )
        .unwrap(),
    ];
    let only_b = hardware::NvidiaProbeOutput {
        driver_state: hardware::DriverState::Available,
        driver_api_version: Some(13000),
        devices: vec![hardware::NvidiaDeviceRecord {
            name: "NVIDIA GeForce RTX 4070".into(),
            total_bytes: Some(12 * gib),
            compute_major: Some(8),
            compute_minor: Some(9),
            match_key: Some(hardware::MatchKey::Luid { low: 200, high: 0 }),
        }],
    };
    let report = hardware::finalize_report(
        1,
        hardware::Platform::Windows,
        hardware::Arch::X86_64,
        hardware::BaseProbeOutput {
            memory_bytes: Some(32 * gib),
            unified: false,
            virtualized: Some(false),
            adapters,
            issues: Vec::new(),
        },
        Some(Ok(only_b)),
    );
    assert_eq!(report.adapters[0].cuda.as_ref().unwrap().compute_major, None);
    assert_eq!(report.adapters[1].cuda.as_ref().unwrap().compute_major, Some(8));
    assert_eq!(report.adapters[1].name, "NVIDIA GeForce RTX 4070");

    // 2. WSL2 /dev/dxg: stays Virtual without NVIDIA driver, promotes to Nvidia when CUDA responds.
    let wsl_dir = tempdir().unwrap();
    let wsl_sys = wsl_dir.path().join("sys");
    let wsl_dev = wsl_dir.path().join("dev");
    let wsl_proc = wsl_dir.path().join("proc");
    fs::create_dir_all(&wsl_sys).unwrap();
    fs::create_dir_all(&wsl_dev).unwrap();
    fs::create_dir_all(&wsl_proc).unwrap();
    fs::write(wsl_proc.join("meminfo"), "MemTotal: 16777216 kB\n").unwrap();
    fs::write(wsl_dev.join("dxg"), "").unwrap();

    let wsl_base = hardware::linux::scan_sysfs(&wsl_sys, &wsl_dev, &wsl_proc);
    assert!(wsl_base.issues.contains(&hardware::HardwareIssue::WslDxgDetected));
    assert_eq!(wsl_base.adapters.len(), 1);
    assert_eq!(wsl_base.adapters[0].adapter.vendor, hardware::Vendor::Virtual);

    let wsl_non_nv = hardware::finalize_report(
        2,
        hardware::Platform::Linux,
        hardware::Arch::X86_64,
        wsl_base.clone(),
        Some(Ok(hardware::NvidiaProbeOutput {
            driver_state: hardware::DriverState::Missing,
            driver_api_version: None,
            devices: Vec::new(),
        })),
    );
    assert_eq!(wsl_non_nv.adapters[0].vendor, hardware::Vendor::Virtual);
    assert_eq!(wsl_non_nv.adapters[0].cuda, None);
    assert!(!wsl_non_nv.issues.contains(&hardware::HardwareIssue::NvidiaDriverMissing));

    let wsl_nv = hardware::finalize_report(
        3,
        hardware::Platform::Linux,
        hardware::Arch::X86_64,
        wsl_base,
        Some(Ok(hardware::NvidiaProbeOutput {
            driver_state: hardware::DriverState::Available,
            driver_api_version: Some(13000),
            devices: vec![hardware::NvidiaDeviceRecord {
                name: "NVIDIA GeForce RTX 4080".into(),
                total_bytes: Some(16 * gib),
                compute_major: Some(8),
                compute_minor: Some(9),
                match_key: None,
            }],
        })),
    );
    assert_eq!(wsl_nv.adapters[0].vendor, hardware::Vendor::Nvidia);
    assert_eq!(wsl_nv.adapters[0].name, "NVIDIA GeForce RTX 4080");
    assert_eq!(wsl_nv.adapters[0].dedicated_bytes, Some(16 * gib));

    // 3. BaseProbeFailed produces ProbeStatus::Unavailable (never Ok).
    let missing_sys = wsl_dir.path().join("no_sys");
    let missing_dev = wsl_dir.path().join("no_dev");
    fs::create_dir_all(&missing_dev).unwrap();
    let failed_base = hardware::linux::scan_sysfs(&missing_sys, &missing_dev, &wsl_proc);
    let failed_report = hardware::finalize_report(
        4,
        hardware::Platform::Linux,
        hardware::Arch::X86_64,
        failed_base,
        None,
    );
    assert_eq!(failed_report.status, hardware::ProbeStatus::Unavailable);
    assert!(failed_report.issues.contains(&hardware::HardwareIssue::BaseProbeFailed));

    // 4. Linux AMD APU (< 1 GiB carved UMA) classifies as Integrated, not Discrete.
    let apu_pci = wsl_sys.join("bus/pci/devices/apu0");
    fs::create_dir_all(&apu_pci).unwrap();
    fs::write(apu_pci.join("class"), "0x030000\n").unwrap();
    fs::write(apu_pci.join("vendor"), "0x1002\n").unwrap();
    fs::write(apu_pci.join("driver_name"), "amdgpu\n").unwrap();
    fs::write(apu_pci.join("mem_info_vram_total"), "536870912\n").unwrap();
    let apu_base = hardware::linux::scan_sysfs(&wsl_sys, &missing_dev, &wsl_proc);
    assert_eq!(apu_base.adapters.len(), 1);
    assert_eq!(apu_base.adapters[0].adapter.vendor, hardware::Vendor::Amd);
    assert_eq!(apu_base.adapters[0].adapter.kind, hardware::AdapterKind::Integrated);
}

#[test]
fn linux_persistent_keyring_guards_provider_config_load_and_apply() {
    assert!(requires_persistent_linux_keyring("keyring", &json!({}), true));
    assert!(!requires_persistent_linux_keyring("keyring", &json!({ "extra": 1 }), false));
    assert!(requires_persistent_linux_keyring(
        "addConnection",
        &json!({ "remember": true }),
        false
    ));
    assert!(!requires_persistent_linux_keyring(
        "addConnection",
        &json!({ "remember": false }),
        false
    ));
    assert!(requires_persistent_linux_keyring(
        "providerConfigApply",
        &json!({
            "keys": [
                { "connectionId": "a", "key": "sk-1", "remember": false },
                { "connectionId": "b", "key": "sk-2", "remember": true }
            ]
        }),
        false
    ));
    assert!(!requires_persistent_linux_keyring(
        "providerConfigApply",
        &json!({
            "keys": [
                { "connectionId": "a", "key": "sk-1", "remember": false },
                { "connectionId": "b", "key": "sk-2" }
            ]
        }),
        false
    ));
    assert!(!requires_persistent_linux_keyring(
        "providerConfigApply",
        &json!({ "keys": [] }),
        false
    ));

    let mut load_missing = json!({ "keychainAvailable": true, "configRevision": 2 });
    apply_linux_keychain_availability(&mut load_missing, "missing");
    assert_eq!(load_missing["keychainAvailable"], Value::Bool(false));

    let mut load_locked = json!({ "keychainAvailable": true });
    apply_linux_keychain_availability(&mut load_locked, "locked");
    assert_eq!(load_locked["keychainAvailable"], Value::Bool(false));

    let mut load_ok = json!({ "keychainAvailable": true });
    apply_linux_keychain_availability(&mut load_ok, "available");
    assert_eq!(load_ok["keychainAvailable"], Value::Bool(true));
}
