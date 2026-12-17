//! macOS base hardware probe using `libc::sysctlbyname` (zero new crates).
//!
//! `build_macos_base` is compiled on all platforms for cross-platform unit testing.

use super::{
    Adapter, AdapterKind, BaseProbeOutput, DriverInfo, HardwareIssue, RawAdapter, Vendor,
    push_unique_issue, sanitize_name,
};

pub fn build_macos_base(
    memory_bytes: Option<u64>,
    cpu_brand: Option<&str>,
    is_arm64: bool,
) -> BaseProbeOutput {
    let mut issues = Vec::new();
    if memory_bytes.is_none() {
        push_unique_issue(&mut issues, HardwareIssue::MemoryUnavailable);
    }

    let brand = cpu_brand.map(sanitize_name).filter(|s| !s.is_empty());
    let is_apple_silicon = is_arm64
        || brand
            .as_deref()
            .is_some_and(|b| b.to_ascii_lowercase().contains("apple"));

    let adapters = if is_apple_silicon {
        let name = brand.unwrap_or_else(|| "Apple Silicon GPU".to_owned());
        vec![RawAdapter {
            adapter: Adapter {
                vendor: Vendor::Apple,
                kind: AdapterKind::Unified,
                name,
                dedicated_bytes: None,
                shared_bytes: None,
                budget_remaining_bytes: None,
                driver: Some(DriverInfo {
                    name: "metal".to_owned(),
                    version: None,
                }),
                cuda: None,
                rocm: None,
            },
            match_key: None,
            needs_nvidia_enrichment: false,
        }]
    } else {
        Vec::new()
    };

    BaseProbeOutput {
        memory_bytes,
        unified: is_apple_silicon,
        virtualized: Some(false),
        adapters,
        issues,
    }
}

#[cfg(target_os = "macos")]
pub fn probe_macos_base() -> BaseProbeOutput {
    use std::ffi::CStr;

    let memory_bytes = unsafe {
        let mut mem: u64 = 0;
        let mut len = std::mem::size_of::<u64>();
        let rc = libc::sysctlbyname(
            c"hw.memsize".as_ptr(),
            (&mut mem as *mut u64).cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        );
        if rc == 0 && mem > 0 { Some(mem) } else { None }
    };

    let cpu_brand = unsafe {
        let mut buf = [0u8; 256];
        let mut len = buf.len();
        let rc = libc::sysctlbyname(
            c"machdep.cpu.brand_string".as_ptr(),
            buf.as_mut_ptr().cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        );
        if rc == 0 && len > 0 {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(len.min(buf.len()));
            CStr::from_bytes_until_nul(&buf[..end.min(buf.len())])
                .ok()
                .and_then(|c| c.to_str().ok())
                .map(str::to_owned)
                .or_else(|| Some(String::from_utf8_lossy(&buf[..end]).into_owned()))
        } else {
            None
        }
    };

    build_macos_base(
        memory_bytes,
        cpu_brand.as_deref(),
        cfg!(target_arch = "aarch64"),
    )
}
