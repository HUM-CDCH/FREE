use dbus::blocking::{Connection, stdintf::org_freedesktop_dbus::Properties};
use std::time::Duration;

fn locked() -> Option<bool> {
    const WAIT: Duration = Duration::from_secs(1);
    let bus = Connection::new_session().ok()?;
    // Probe only an existing daemon and keep both reads on that same owner.
    let (owner,): (String,) = bus
        .with_proxy("org.freedesktop.DBus", "/org/freedesktop/DBus", WAIT)
        .method_call(
            "org.freedesktop.DBus",
            "GetNameOwner",
            ("org.freedesktop.secrets",),
        )
        .ok()?;
    let (path,): (dbus::Path<'static>,) = bus
        .with_proxy(owner.as_str(), "/org/freedesktop/secrets", WAIT)
        .method_call("org.freedesktop.Secret.Service", "ReadAlias", ("default",))
        .ok()?;
    if matches!(&*path, "/" | "/org/freedesktop/secrets/collection/session") {
        return None;
    }
    bus.with_proxy(owner, path, WAIT)
        .get("org.freedesktop.Secret.Collection", "Locked")
        .ok()
}

pub async fn availability() -> &'static str {
    match tokio::time::timeout(Duration::from_secs(3), tokio::task::spawn_blocking(locked)).await {
        Ok(Ok(Some(false))) => "available",
        Ok(Ok(Some(true))) => "locked",
        _ => "missing",
    }
}
