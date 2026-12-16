use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, BufWriter, Read, Write},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex, mpsc},
    thread,
    time::Duration,
};
use tokio::sync::oneshot;

const OFFLINE: &str = "service_unavailable";
const MAX_REPLY: u64 = 150 * 1024 * 1024;
type Reply = Result<Value, String>;

struct Session {
    next: u64,
    outgoing: mpsc::SyncSender<Value>,
    pending: HashMap<u64, oneshot::Sender<Reply>>,
}

// Own the whole worker tree until the protocol is closed, including an unexpected Node exit.
#[cfg(windows)]
type Tree = std::os::windows::io::OwnedHandle;

#[cfg(windows)]
fn supervise(child: &Child) -> std::io::Result<Tree> {
    use std::{
        io::Error,
        os::windows::io::{AsRawHandle, FromRawHandle},
        ptr::null,
    };
    use windows_sys::Win32::System::JobObjects::*;
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // The job handle is private to the shell. No request can start a grandchild before assignment.
    unsafe {
        let handle = CreateJobObjectW(null(), null());
        if handle.is_null() {
            return Err(Error::last_os_error());
        }
        let job = Tree::from_raw_handle(handle);
        if SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(handle, child.as_raw_handle()) == 0
        {
            return Err(Error::last_os_error());
        }
        Ok(job)
    }
}

#[cfg(unix)]
struct Tree(libc::pid_t);

#[cfg(unix)]
impl Drop for Tree {
    fn drop(&mut self) {
        // process_group(0) below gave this child its own group before exec.
        unsafe {
            libc::kill(-self.0, libc::SIGKILL);
        }
    }
}

struct Service {
    session: Mutex<Option<Session>>,
    process: Mutex<Option<(Child, Tree)>>,
}

impl Service {
    fn deliver(&self, line: &[u8]) -> Option<()> {
        let Value::Object(mut fields) = serde_json::from_slice(line).ok()? else {
            return None;
        };
        let id = fields.remove("id")?.as_u64()?;
        if fields.len() != 1 {
            return None;
        }
        let reply = match fields.remove("result") {
            Some(result) => Ok(result),
            None => {
                let code = fields.get("error")?.as_str()?;
                if code.len() > 64
                    || !code.starts_with(|c: char| c.is_ascii_lowercase())
                    || !code.split('_').all(|word| {
                        !word.is_empty()
                            && word
                                .bytes()
                                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
                    })
                {
                    return None;
                }
                Err(code.to_owned())
            }
        };
        let sender = self.session.lock().ok()?.as_mut()?.pending.remove(&id)?;
        // A cancelled caller still owns this reply's ID. Consume it without breaking other calls.
        let _ = sender.send(reply);
        Some(())
    }

    fn close(&self) {
        // Dropping the only writer sender triggers EOF and wakes every pending receiver.
        self.session.lock().unwrap().take();
        let mut process = self.process.lock().unwrap();
        let Some((mut child, _tree)) = process.take() else {
            return;
        };
        for _ in 0..50 {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        if child.kill().is_ok() {
            let _ = child.wait();
        }
    }
}

pub struct Bridge(Arc<Service>);

impl Bridge {
    pub fn spawn(command: Command) -> Result<Self, String> {
        #[cfg(unix)]
        return Self::spawn_inner(command, None);
        #[cfg(not(unix))]
        Self::spawn_inner(command)
    }

    #[cfg(unix)]
    pub fn spawn_locked(command: Command, lock: &std::fs::File) -> Result<Self, String> {
        Self::spawn_inner(command, Some(lock))
    }

    fn spawn_inner(
        mut command: Command,
        #[cfg(unix)] lock: Option<&std::fs::File>,
    ) -> Result<Self, String> {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        #[cfg(unix)]
        let _inherited = {
            use std::os::unix::{io::AsRawFd, process::CommandExt};
            command.process_group(0);
            let inherited = match lock {
                Some(file) => Some(file.try_clone().map_err(|_| OFFLINE)?),
                None => None,
            };
            let lock_fd = inherited.as_ref().map(|file| file.as_raw_fd());
            #[cfg(target_os = "linux")]
            let parent_pid = unsafe { libc::getpid() };
            unsafe {
                command.pre_exec(move || {
                    if let Some(fd) = lock_fd {
                        if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                            return Err(std::io::Error::last_os_error());
                        }
                    }
                    #[cfg(target_os = "linux")]
                    {
                        if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) < 0 {
                            return Err(std::io::Error::last_os_error());
                        }
                        if libc::getppid() != parent_pid {
                            libc::_exit(1);
                        }
                    }
                    Ok(())
                });
            }
            inherited
        };
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| OFFLINE)?;
        #[cfg(unix)]
        drop(_inherited);
        #[cfg(windows)]
        let tree = supervise(&child).map_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
            OFFLINE
        })?;
        #[cfg(unix)]
        let tree = Tree(child.id() as libc::pid_t);
        let mut stdin = BufWriter::new(child.stdin.take().unwrap());
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let (outgoing, requests) = mpsc::sync_channel(64);
        let bridge = Self(Arc::new(Service {
            session: Mutex::new(Some(Session {
                next: 1,
                outgoing,
                pending: HashMap::new(),
            })),
            process: Mutex::new(Some((child, tree))),
        }));

        // Keep blocking pipes and serialization off the Tauri runtime. Never hold the session lock during IO.
        let writer = bridge.0.clone();
        thread::Builder::new()
            .spawn(move || {
                for frame in requests {
                    if writer.session.lock().unwrap().is_none()
                        || serde_json::to_writer(&mut stdin, &frame).is_err()
                        || stdin.write_all(b"\n").is_err()
                        || stdin.flush().is_err()
                    {
                        break;
                    }
                }
                drop(stdin);
                writer.close();
            })
            .map_err(|_| OFFLINE)?;

        let reader = bridge.0.clone();
        thread::Builder::new()
            .spawn(move || {
                loop {
                    let mut line = Vec::new();
                    if stdout
                        .by_ref()
                        .take(MAX_REPLY)
                        .read_until(b'\n', &mut line)
                        .is_err()
                        || line.last() != Some(&b'\n')
                        || reader.deliver(&line).is_none()
                    {
                        break;
                    }
                }
                reader.close();
            })
            .map_err(|_| OFFLINE)?;
        Ok(bridge)
    }

    fn enqueue(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(u64, oneshot::Receiver<Reply>), String> {
        let (send, receive) = oneshot::channel();
        let mut active = self.0.session.lock().unwrap();
        let session = active.as_mut().ok_or(OFFLINE)?;
        let id = session.next;
        let mut frame = json!({ "id": id, "method": method });
        frame["params"] = params;
        session
            .outgoing
            .try_send(frame)
            .map_err(|_| "service_busy")?;
        session.pending.insert(id, send);
        session.next += 1;
        Ok((id, receive))
    }

    pub async fn call(&self, method: &str, params: Value) -> Reply {
        let (_, receive) = self.enqueue(method, params)?;
        receive.await.map_err(|_| OFFLINE)?
    }

    pub async fn call_timeout(&self, method: &str, params: Value, limit: Duration) -> Reply {
        let (id, receive) = self.enqueue(method, params)?;
        match tokio::time::timeout(limit, receive).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Err(OFFLINE.into()),
            Err(_) => {
                if let Ok(mut active) = self.0.session.lock()
                    && let Some(session) = active.as_mut()
                {
                    session.pending.remove(&id);
                }
                Err(OFFLINE.into())
            }
        }
    }

    pub fn shutdown(&self) {
        self.0.close();
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
#[path = "../tests/bridge.rs"]
mod tests;
