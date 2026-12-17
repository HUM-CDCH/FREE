//! Isolated, zero-CLI native hardware detection for FREE Desktop (`free-hardware-1`).
//!
//! Privacy boundary: hardware facts live only in host memory (and an optional coarse
//! one-line summary in user-initiated local reports). Never persist hardware reports
//! to SQLite, preferences, backups, archives, exports, or AI provider requests, and
//! never collect or serialize GPU UUIDs, serial numbers, LUIDs, PCI bus addresses,
//! hostnames, or filesystem paths.

pub mod linux;
pub mod macos;
pub mod nvidia;
#[cfg(target_os = "windows")]
pub mod windows;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    env,
    ffi::OsString,
    io::{self, Read, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tokio::sync::watch;

pub const INTERNAL_PROBE_ARG: &str = "--internal-hardware-probe-v1";
pub const MAX_ADAPTERS: usize = 8;
pub const MAX_NAME_CHARS: usize = 128;
pub const MAX_STDOUT_BYTES: usize = 32 * 1024;
pub const BASE_PROBE_TIMEOUT: Duration = Duration::from_millis(1_500);
pub const NVIDIA_PROBE_TIMEOUT: Duration = Duration::from_millis(1_500);
pub const TOTAL_PROBE_TIMEOUT: Duration = Duration::from_millis(3_000);
pub const REFRESH_COOLDOWN: Duration = Duration::from_secs(4);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeStatus {
    Ok,
    Partial,
    Unavailable,
    Timeout,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Platform {
    Windows,
    Linux,
    Macos,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Arch {
    #[serde(rename = "x86_64")]
    X86_64,
    #[serde(rename = "aarch64")]
    Aarch64,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Vendor {
    Nvidia,
    Amd,
    Intel,
    Apple,
    Microsoft,
    Qualcomm,
    Virtual,
    Other,
}

impl Vendor {
    pub fn as_str(self) -> &'static str {
        match self {
            Vendor::Nvidia => "nvidia",
            Vendor::Amd => "amd",
            Vendor::Intel => "intel",
            Vendor::Apple => "apple",
            Vendor::Microsoft => "microsoft",
            Vendor::Qualcomm => "qualcomm",
            Vendor::Virtual => "virtual",
            Vendor::Other => "other",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdapterKind {
    Discrete,
    Integrated,
    Unified,
    Software,
    Virtual,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DriverState {
    Available,
    Missing,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KfdAccessibility {
    Available,
    Denied,
    Missing,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HardwareIssue {
    ProbeTimeout,
    ProbeFailed,
    ProbeOutputInvalid,
    BaseProbeFailed,
    NvidiaProbeTimeout,
    NvidiaProbeFailed,
    NvidiaDriverMissing,
    NvidiaNouveauDriver,
    WslDxgDetected,
    AdapterLimitReached,
    MemoryUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverInfo {
    pub name: String,
    pub version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CudaInfo {
    pub driver_api_version: Option<u32>,
    pub compute_major: Option<u32>,
    pub compute_minor: Option<u32>,
    pub driver_state: DriverState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RocmInfo {
    pub kfd_accessible: KfdAccessibility,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Adapter {
    pub vendor: Vendor,
    pub kind: AdapterKind,
    pub name: String,
    pub dedicated_bytes: Option<u64>,
    pub shared_bytes: Option<u64>,
    pub budget_remaining_bytes: Option<u64>,
    pub driver: Option<DriverInfo>,
    pub cuda: Option<CudaInfo>,
    pub rocm: Option<RocmInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareReport {
    pub schema: u32,
    pub generation: u64,
    pub status: ProbeStatus,
    pub platform: Platform,
    pub arch: Arch,
    pub memory_bytes: Option<u64>,
    pub unified: bool,
    pub virtualized: Option<bool>,
    pub adapters: Vec<Adapter>,
    pub issues: Vec<HardwareIssue>,
}

/// Ephemeral internal match key used only between the base OS helper and the parent
/// to correlate NVIDIA CUDA devices with DXGI/sysfs adapters. Never serialized into
/// `HardwareReport`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MatchKey {
    Luid { low: u32, high: i32 },
    Pci { domain: u32, bus: u32, device: u32 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RawAdapter {
    pub adapter: Adapter,
    pub match_key: Option<MatchKey>,
    pub needs_nvidia_enrichment: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BaseProbeOutput {
    pub memory_bytes: Option<u64>,
    pub unified: bool,
    pub virtualized: Option<bool>,
    pub adapters: Vec<RawAdapter>,
    pub issues: Vec<HardwareIssue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NvidiaDeviceRecord {
    pub name: String,
    pub total_bytes: Option<u64>,
    pub compute_major: Option<u32>,
    pub compute_minor: Option<u32>,
    pub match_key: Option<MatchKey>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NvidiaProbeOutput {
    pub driver_state: DriverState,
    pub driver_api_version: Option<u32>,
    pub devices: Vec<NvidiaDeviceRecord>,
}

pub fn current_platform() -> Platform {
    if cfg!(target_os = "windows") {
        Platform::Windows
    } else if cfg!(target_os = "macos") {
        Platform::Macos
    } else {
        Platform::Linux
    }
}

pub fn current_arch() -> Arch {
    if cfg!(target_arch = "x86_64") {
        Arch::X86_64
    } else if cfg!(target_arch = "aarch64") {
        Arch::Aarch64
    } else {
        Arch::Other
    }
}

/// Strip control characters, collapse extraneous whitespace, and clamp to 128 chars.
pub fn sanitize_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let mut out = String::new();
    let mut prev_space = false;
    for ch in cleaned.trim().chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out.chars().take(MAX_NAME_CHARS).collect()
}

pub fn vendor_from_pci_id(id: u32) -> Vendor {
    match id {
        0x10de => Vendor::Nvidia,
        0x1002 | 0x1022 => Vendor::Amd,
        0x8086 => Vendor::Intel,
        0x106b => Vendor::Apple,
        0x1414 => Vendor::Microsoft,
        0x5143 | 0x17cb => Vendor::Qualcomm,
        0x1af4 | 0x15ad | 0x1234 | 0x80ee | 0x1b36 => Vendor::Virtual,
        _ => Vendor::Other,
    }
}

pub fn classify_dxgi_adapter(
    vendor_id: u32,
    description: &str,
    dedicated_bytes: u64,
    shared_bytes: u64,
    budget_remaining_bytes: Option<u64>,
    flags: u32,
    driver_version: Option<String>,
    luid: Option<(u32, i32)>,
) -> Option<RawAdapter> {
    const DXGI_SOFTWARE_FLAG: u32 = 2;
    if (flags & DXGI_SOFTWARE_FLAG) != 0 || vendor_id == 0x1414 {
        return None;
    }
    let vendor = vendor_from_pci_id(vendor_id);
    let name = sanitize_name(description);
    if name.is_empty() {
        return None;
    }
    let lower = name.to_ascii_lowercase();
    let is_virtual = vendor == Vendor::Virtual
        || lower.contains("microsoft basic render")
        || lower.contains("vmware")
        || lower.contains("virtualbox")
        || lower.contains("hyper-v")
        || lower.contains("virtio")
        || lower.contains("paravirtual");

    let kind = if is_virtual {
        AdapterKind::Virtual
    } else if dedicated_bytes >= 512 * 1024 * 1024 {
        AdapterKind::Discrete
    } else if matches!(vendor, Vendor::Intel | Vendor::Amd | Vendor::Qualcomm) {
        AdapterKind::Integrated
    } else if dedicated_bytes > 0 {
        AdapterKind::Discrete
    } else {
        AdapterKind::Unknown
    };

    let needs_nvidia = vendor == Vendor::Nvidia && !is_virtual;
    let cuda = if needs_nvidia {
        Some(CudaInfo {
            driver_api_version: None,
            compute_major: None,
            compute_minor: None,
            driver_state: DriverState::Unknown,
        })
    } else {
        None
    };

    Some(RawAdapter {
        adapter: Adapter {
            vendor: if is_virtual && vendor == Vendor::Other {
                Vendor::Virtual
            } else {
                vendor
            },
            kind,
            name,
            dedicated_bytes: if dedicated_bytes > 0 {
                Some(dedicated_bytes)
            } else {
                None
            },
            shared_bytes: if shared_bytes > 0 {
                Some(shared_bytes)
            } else {
                None
            },
            budget_remaining_bytes,
            driver: Some(DriverInfo {
                name: "dxgi".to_owned(),
                version: driver_version.map(|v| sanitize_name(&v)).filter(|v| !v.is_empty()),
            }),
            cuda,
            rocm: None,
        },
        match_key: luid.map(|(low, high)| MatchKey::Luid { low, high }),
        needs_nvidia_enrichment: needs_nvidia,
    })
}

pub fn push_unique_issue(issues: &mut Vec<HardwareIssue>, issue: HardwareIssue) {
    if !issues.contains(&issue) {
        issues.push(issue);
    }
}

pub fn finalize_report(
    generation: u64,
    platform: Platform,
    arch: Arch,
    base: BaseProbeOutput,
    nvidia_result: Option<Result<NvidiaProbeOutput, HardwareIssue>>,
) -> HardwareReport {
    let mut issues = base.issues;
    let mut adapters = base.adapters;
    let mut status = ProbeStatus::Ok;

    if let Some(nv) = nvidia_result {
        match nv {
            Ok(nv_output) => {
                nvidia::merge_nvidia_enrichment(&mut adapters, &nv_output, &mut issues);
            }
            Err(issue) => {
                status = ProbeStatus::Partial;
                push_unique_issue(&mut issues, issue);
            }
        }
    }

    if issues.contains(&HardwareIssue::BaseProbeFailed) {
        status = ProbeStatus::Unavailable;
    }

    if adapters.len() > MAX_ADAPTERS {
        adapters.truncate(MAX_ADAPTERS);
        push_unique_issue(&mut issues, HardwareIssue::AdapterLimitReached);
    }

    let clean_adapters: Vec<Adapter> = adapters
        .into_iter()
        .map(|mut item| {
            item.adapter.name = sanitize_name(&item.adapter.name);
            if let Some(drv) = item.adapter.driver.as_mut() {
                drv.name = sanitize_name(&drv.name);
                drv.version = drv
                    .version
                    .as_deref()
                    .map(sanitize_name)
                    .filter(|s| !s.is_empty());
            }
            item.adapter
        })
        .collect();

    HardwareReport {
        schema: 1,
        generation,
        status,
        platform,
        arch,
        memory_bytes: base.memory_bytes,
        unified: base.unified,
        virtualized: base.virtualized,
        adapters: clean_adapters,
        issues,
    }
}

pub fn fallback_report(
    generation: u64,
    status: ProbeStatus,
    issue: HardwareIssue,
) -> HardwareReport {
    HardwareReport {
        schema: 1,
        generation,
        status,
        platform: current_platform(),
        arch: current_arch(),
        memory_bytes: None,
        unified: false,
        virtualized: None,
        adapters: Vec::new(),
        issues: vec![issue],
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HardwareParams {
    #[serde(default)]
    refresh: bool,
}

pub fn parse_hardware_params(params: &Value) -> Result<bool, &'static str> {
    if !params.is_object() {
        return Err("invalid_request");
    }
    serde_json::from_value::<HardwareParams>(params.clone())
        .map(|p| p.refresh)
        .map_err(|_| "invalid_request")
}

/// Entrypoint invoked at the very start of `main()` before Tauri, single-instance,
/// archive open, Codex, or Node. Returns `Some(exit_code)` if this process was
/// spawned as an internal hardware probe helper.
pub fn maybe_run_internal_probe() -> Option<i32> {
    let args: Vec<OsString> = env::args_os().collect();
    if args.get(1).and_then(|s| s.to_str()) != Some(INTERNAL_PROBE_ARG) {
        return None;
    }
    let phase = match args.len() {
        2 => "base",
        3 => match args[2].to_str() {
            Some(p @ ("base" | "nvidia")) => p,
            _ => return Some(2),
        },
        _ => return Some(2),
    };
    let output = match phase {
        "base" => serde_json::to_vec(&run_base_probe_in_process()),
        "nvidia" => serde_json::to_vec(&nvidia::probe_nvidia_in_process()),
        _ => return Some(2),
    };
    match output {
        Ok(bytes) if bytes.len() <= MAX_STDOUT_BYTES => {
            let mut stdout = io::stdout().lock();
            if stdout.write_all(&bytes).is_ok() && stdout.flush().is_ok() {
                Some(0)
            } else {
                Some(1)
            }
        }
        _ => Some(1),
    }
}

fn run_base_probe_in_process() -> BaseProbeOutput {
    #[cfg(target_os = "windows")]
    {
        windows::probe_windows_base()
    }
    #[cfg(target_os = "linux")]
    {
        linux::probe_linux_base()
    }
    #[cfg(target_os = "macos")]
    {
        macos::probe_macos_base()
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        BaseProbeOutput {
            memory_bytes: None,
            unified: false,
            virtualized: None,
            adapters: Vec::new(),
            issues: vec![HardwareIssue::BaseProbeFailed],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HelperError {
    Timeout,
    SpawnOrExit,
    OutputInvalid,
}

fn build_isolated_helper_command(exe: &PathBuf, phase: &str) -> Command {
    let mut cmd = Command::new(exe);
    cmd.arg(INTERNAL_PROBE_ARG)
        .arg(phase)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
        for key in ["SystemRoot", "WINDIR", "SystemDrive"] {
            if let Some(val) = env::var_os(key) {
                cmd.env(key, val);
            }
        }
    }
    cmd
}

#[cfg(windows)]
fn attach_kill_on_close_job(child: &Child) -> Option<std::os::windows::io::OwnedHandle> {
    use std::{
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        ptr::null,
    };
    use windows_sys::Win32::System::JobObjects::*;

    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    unsafe {
        let handle = CreateJobObjectW(null(), null());
        if handle.is_null() {
            return None;
        }
        let job = OwnedHandle::from_raw_handle(handle);
        if SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(handle, child.as_raw_handle()) == 0
        {
            return None;
        }
        Some(job)
    }
}

#[cfg(unix)]
struct ProcessGroupGuard(libc::pid_t);

#[cfg(unix)]
impl Drop for ProcessGroupGuard {
    fn drop(&mut self) {
        unsafe {
            libc::kill(-self.0, libc::SIGKILL);
        }
    }
}

pub fn run_command_with_timeout(
    mut cmd: Command,
    timeout: Duration,
    max_bytes: usize,
) -> Result<Vec<u8>, HelperError> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child: Child = cmd.spawn().map_err(|_| HelperError::SpawnOrExit)?;
    #[cfg(windows)]
    let tree_guard = attach_kill_on_close_job(&child);
    #[cfg(unix)]
    let tree_guard = ProcessGroupGuard(child.id() as libc::pid_t);

    let Some(stdout) = child.stdout.take() else {
        drop(tree_guard);
        let _ = child.kill();
        let _ = child.wait();
        return Err(HelperError::SpawnOrExit);
    };

    let reader = thread::spawn(move || -> io::Result<(Vec<u8>, bool)> {
        let mut buf = Vec::new();
        let mut limited = stdout.take((max_bytes as u64).saturating_add(1));
        limited.read_to_end(&mut buf)?;
        let truncated = buf.len() > max_bytes;
        if truncated {
            buf.truncate(max_bytes);
        }
        Ok((buf, truncated))
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Ok(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    drop(tree_guard);
                    let _ = child.kill();
                    let _ = child.wait();
                    // Detach reader thread rather than risking blocking past the hard timeout.
                    return Err(HelperError::Timeout);
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                drop(tree_guard);
                let _ = child.kill();
                let _ = child.wait();
                return Err(HelperError::SpawnOrExit);
            }
        }
    };

    drop(tree_guard);
    let status = status?;
    let read_result = reader.join().map_err(|_| HelperError::OutputInvalid)?;
    if !status.success() {
        return Err(HelperError::SpawnOrExit);
    }
    let (bytes, truncated) = read_result.map_err(|_| HelperError::OutputInvalid)?;
    if truncated || bytes.is_empty() {
        return Err(HelperError::OutputInvalid);
    }
    Ok(bytes)
}

pub fn probe_isolated(generation: u64) -> HardwareReport {
    let exe = match env::current_exe().and_then(|p| p.canonicalize()) {
        Ok(p) => p,
        Err(_) => {
            return fallback_report(
                generation,
                ProbeStatus::Unavailable,
                HardwareIssue::ProbeFailed,
            );
        }
    };
    probe_with_exe(generation, &exe, TOTAL_PROBE_TIMEOUT)
}

pub fn probe_with_exe(
    generation: u64,
    exe: &PathBuf,
    total_budget: Duration,
) -> HardwareReport {
    let started = Instant::now();
    let base_budget = BASE_PROBE_TIMEOUT.min(total_budget);
    let base_bytes = match run_command_with_timeout(
        build_isolated_helper_command(exe, "base"),
        base_budget,
        MAX_STDOUT_BYTES,
    ) {
        Ok(b) => b,
        Err(HelperError::Timeout) => {
            return fallback_report(
                generation,
                ProbeStatus::Timeout,
                HardwareIssue::ProbeTimeout,
            );
        }
        Err(HelperError::OutputInvalid) => {
            return fallback_report(
                generation,
                ProbeStatus::Unavailable,
                HardwareIssue::ProbeOutputInvalid,
            );
        }
        Err(HelperError::SpawnOrExit) => {
            return fallback_report(
                generation,
                ProbeStatus::Unavailable,
                HardwareIssue::ProbeFailed,
            );
        }
    };

    let base: BaseProbeOutput = match serde_json::from_slice(&base_bytes) {
        Ok(parsed) => parsed,
        Err(_) => {
            return fallback_report(
                generation,
                ProbeStatus::Unavailable,
                HardwareIssue::ProbeOutputInvalid,
            );
        }
    };

    let needs_nvidia = base.adapters.iter().any(|a| a.needs_nvidia_enrichment);
    let nvidia_result = if needs_nvidia {
        let remaining = total_budget.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            Some(Err(HardwareIssue::NvidiaProbeTimeout))
        } else {
            let nv_budget = NVIDIA_PROBE_TIMEOUT.min(remaining);
            match run_command_with_timeout(
                build_isolated_helper_command(exe, "nvidia"),
                nv_budget,
                MAX_STDOUT_BYTES,
            ) {
                Ok(bytes) => match serde_json::from_slice::<NvidiaProbeOutput>(&bytes) {
                    Ok(nv) => Some(Ok(nv)),
                    Err(_) => Some(Err(HardwareIssue::NvidiaProbeFailed)),
                },
                Err(HelperError::Timeout) => Some(Err(HardwareIssue::NvidiaProbeTimeout)),
                Err(_) => Some(Err(HardwareIssue::NvidiaProbeFailed)),
            }
        }
    } else {
        None
    };

    finalize_report(
        generation,
        current_platform(),
        current_arch(),
        base,
        nvidia_result,
    )
}

/// Coarse, privacy-safe one-line summary for local diagnostics reports (cache-only).
pub fn format_coarse_summary(report: &HardwareReport) -> String {
    let best = report
        .adapters
        .iter()
        .filter(|a| !matches!(a.kind, AdapterKind::Software))
        .max_by_key(|a| {
            let kind_rank = match a.kind {
                AdapterKind::Discrete => 4,
                AdapterKind::Unified => 3,
                AdapterKind::Integrated => 2,
                AdapterKind::Virtual => 1,
                AdapterKind::Unknown | AdapterKind::Software => 0,
            };
            let mem = a.dedicated_bytes.unwrap_or(0);
            (kind_rank, mem)
        });

    let Some(adapter) = best else {
        return "GPU none".to_owned();
    };
    let mem_bytes = if adapter.kind == AdapterKind::Unified {
        report.memory_bytes
    } else {
        adapter.dedicated_bytes
    };
    match mem_bytes {
        Some(bytes) if bytes >= 1024 * 1024 * 1024 => {
            let gib = (bytes + (512 * 1024 * 1024)) / (1024 * 1024 * 1024);
            if adapter.kind == AdapterKind::Unified {
                format!("GPU {}, {} GiB unified", adapter.vendor.as_str(), gib)
            } else {
                format!("GPU {}, {} GiB", adapter.vendor.as_str(), gib)
            }
        }
        _ => format!("GPU {}", adapter.vendor.as_str()),
    }
}

struct CacheInner {
    generation: u64,
    cached: Option<HardwareReport>,
    last_completed: Option<Instant>,
    in_flight: Option<watch::Receiver<Option<HardwareReport>>>,
}

type ProbeFn = Arc<dyn Fn(u64) -> HardwareReport + Send + Sync>;

pub struct HardwareCache {
    inner: Arc<Mutex<CacheInner>>,
    cooldown: Duration,
    probe: ProbeFn,
}

impl Default for HardwareCache {
    fn default() -> Self {
        Self::new()
    }
}

impl HardwareCache {
    pub fn new() -> Self {
        Self::with_probe(REFRESH_COOLDOWN, Arc::new(probe_isolated))
    }

    pub fn with_probe(cooldown: Duration, probe: ProbeFn) -> Self {
        Self {
            inner: Arc::new(Mutex::new(CacheInner {
                generation: 0,
                cached: None,
                last_completed: None,
                in_flight: None,
            })),
            cooldown,
            probe,
        }
    }

    /// Returns a coarse summary line ONLY from an already-ready cache entry (never starts a probe).
    pub fn cached_summary_line(&self) -> Option<String> {
        let guard = self.inner.lock().ok()?;
        let report = guard.cached.as_ref()?;
        if matches!(report.status, ProbeStatus::Unavailable | ProbeStatus::Timeout) {
            return None;
        }
        Some(format_coarse_summary(report))
    }

    pub async fn get(&self, refresh: bool) -> HardwareReport {
        loop {
            let mut rx = {
                let mut guard = self.inner.lock().unwrap();
                if let Some(ref existing) = guard.in_flight {
                    existing.clone()
                } else {
                    if let Some(ref report) = guard.cached {
                        let rate_limited = guard
                            .last_completed
                            .is_some_and(|t| t.elapsed() < self.cooldown);
                        if !refresh || rate_limited {
                            return report.clone();
                        }
                    }
                    let (tx, rx) = watch::channel(None);
                    guard.in_flight = Some(rx.clone());
                    guard.generation += 1;
                    let generation = guard.generation;
                    let inner = Arc::clone(&self.inner);
                    let probe = Arc::clone(&self.probe);
                    // Detached task guarantees in_flight is always cleared even if caller cancels.
                    tokio::spawn(async move {
                        let report = tokio::task::spawn_blocking(move || probe(generation))
                            .await
                            .unwrap_or_else(|_| {
                                fallback_report(
                                    generation,
                                    ProbeStatus::Unavailable,
                                    HardwareIssue::ProbeFailed,
                                )
                            });
                        {
                            let mut guard = inner.lock().unwrap();
                            guard.cached = Some(report.clone());
                            guard.last_completed = Some(Instant::now());
                            guard.in_flight = None;
                        }
                        let _ = tx.send(Some(report));
                    });
                    rx
                }
            };

            if rx.wait_for(|v| v.is_some()).await.is_ok() {
                if let Some(report) = rx.borrow().clone() {
                    return report;
                }
            }
            if let Some(report) = self.inner.lock().unwrap().cached.clone() {
                return report;
            }
        }
    }
}
