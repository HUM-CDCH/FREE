use super::Bridge;
use serde_json::{Value, json};
use std::{process::Command, sync::Arc, time::Duration};
use tokio::time::timeout;

fn command() -> Command {
    let mut c = Command::new("node");
    c.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/process.mjs"));
    c
}
fn service() -> Arc<Bridge> {
    Arc::new(Bridge::spawn(command()).unwrap())
}
fn check<F: std::future::Future<Output = ()>>(f: F) {
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap()
        .block_on(async { timeout(Duration::from_secs(8), f).await.unwrap() })
}
#[test]
fn roundtrip() {
    check(async {
        let b = service();
        for payload in [
            json!({"é":"😀\nabc","path":"\\000"}),
            Value::Null,
            json!("x".repeat(1024 * 1024)),
        ] {
            assert_eq!(b.call("echo", payload.clone()).await.unwrap(), payload);
        }
        assert_eq!(
            b.call("error", Value::Null).await.unwrap_err(),
            "model_not_found"
        );
        for code in ["schema_too_large", "request_too_large"] {
            assert_eq!(
                b.call("error_code", json!(code)).await.unwrap_err(),
                code
            );
        }
        assert_eq!(b.call("echo", json!(43)).await.unwrap(), json!(43));
    })
}
#[test]
fn spreadsheet_at_maximum_field_depth_survives_the_workspace_envelope() {
    check(async {
        let b = service();
        let mut node = json!({"id":"leaf","name":"field","type":"string"});
        for index in 1..60 {
            node = json!({"id":index.to_string(),"name":"a","type":"object","children":[node]});
        }
        let payload = json!({"schemas":[{"definition":{"schemaNodes":[node]}}]});
        assert_eq!(b.call("echo", payload.clone()).await.unwrap(), payload);
    })
}
#[test]
fn no_plaintext() {
    check(async {
        let b = service();
        let err = b.call("leak", Value::Null).await.unwrap_err();
        assert!(!err.contains("SECRET"))
    })
}
#[test]
fn responsive() {
    check(async {
        let b = service();
        let mut handles = vec![];
        for i in 0..15 {
            let svc = b.clone();
            handles.push(tokio::spawn(
                async move { svc.call("slow", json!(i)).await },
            ));
        }
        tokio::task::yield_now().await;
        assert_eq!(b.call("stop", json!(true)).await.unwrap(), json!(true));
        assert!(!handles[0].is_finished());
        for (i, h) in handles.into_iter().enumerate() {
            assert_eq!(h.await.unwrap().unwrap(), json!(i))
        }
    })
}
#[test]
fn terminate_unblocks_everyone() {
    check(async {
        let b = service();
        let svc = b.clone();
        let pending = tokio::spawn(async move { svc.call("hang", Value::Null).await });
        tokio::task::yield_now().await;
        assert!(b.call("echo", json!(true)).await.is_ok());
        b.shutdown();
        b.shutdown();
        assert!(pending.await.unwrap().is_err());
        assert!(b.call("echo", Value::Null).await.is_err());
    })
}
#[test]
fn broken_peer() {
    check(async {
        for method in ["exit", "bad", "wrong", "two"] {
            let b = service();
            let other = b.clone();
            let pending = tokio::spawn(async move { other.call("hang", Value::Null).await });
            tokio::task::yield_now().await;
            let err = b.call(method, json!(true)).await.unwrap_err();
            assert!(!err.contains("SECRET"));
            assert!(pending.await.unwrap().is_err());
            assert!(b.call("echo", Value::Null).await.is_err());
        }
    })
}
#[test]
fn drop_cleans_up() {
    check(async {
        let p = std::env::temp_dir().join(format!("free-test-rust-{}", std::process::id()));
        let mut cmd = command();
        cmd.arg(&p);
        let b = Bridge::spawn(cmd).unwrap();
        assert!(b.call("heartbeat", json!(&p)).await.is_ok());
        drop(b);
        for _ in 0..30 {
            if std::fs::read_to_string(&p).unwrap() == "closed" {
                let _ = std::fs::remove_file(p);
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("Expected graceful EOF")
    })
}
#[test]
fn launch_error() {
    assert!(Bridge::spawn(Command::new("missing-free-executable")).is_err())
}
