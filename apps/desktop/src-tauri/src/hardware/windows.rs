//! Windows base hardware probe using DXGI (`windows = "0.62"`) and `GlobalMemoryStatusEx`.

use super::{
    BaseProbeOutput, HardwareIssue, MAX_ADAPTERS, RawAdapter, classify_dxgi_adapter,
    push_unique_issue,
};
use windows::{
    Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, DXGI_ERROR_NOT_FOUND, DXGI_MEMORY_SEGMENT_GROUP_LOCAL,
        DXGI_QUERY_VIDEO_MEMORY_INFO, IDXGIAdapter3, IDXGIDevice, IDXGIFactory1,
    },
    core::Interface,
};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

fn query_system_memory() -> Option<u64> {
    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    if ok != 0 && status.ullTotalPhys > 0 {
        Some(status.ullTotalPhys)
    } else {
        None
    }
}

fn format_driver_version(raw: i64) -> Option<String> {
    if raw <= 0 {
        return None;
    }
    let v = raw as u64;
    let a = (v >> 48) & 0xFFFF;
    let b = (v >> 32) & 0xFFFF;
    let c = (v >> 16) & 0xFFFF;
    let d = v & 0xFFFF;
    Some(format!("{a}.{b}.{c}.{d}"))
}

pub fn probe_windows_base() -> BaseProbeOutput {
    let mut issues = Vec::new();
    let memory_bytes = query_system_memory();
    if memory_bytes.is_none() {
        push_unique_issue(&mut issues, HardwareIssue::MemoryUnavailable);
    }

    let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
        push_unique_issue(&mut issues, HardwareIssue::BaseProbeFailed);
        return BaseProbeOutput {
            memory_bytes,
            unified: false,
            virtualized: None,
            adapters: Vec::new(),
            issues,
        };
    };

    let mut adapters: Vec<RawAdapter> = Vec::new();
    let mut any_virtual = false;
    let mut any_physical = false;

    for idx in 0..32u32 {
        let adapter = match unsafe { factory.EnumAdapters1(idx) } {
            Ok(a) => a,
            Err(err) if err.code() == DXGI_ERROR_NOT_FOUND => break,
            Err(_) => break,
        };
        let Ok(desc) = (unsafe { adapter.GetDesc1() }) else {
            continue;
        };
        let end = desc
            .Description
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(desc.Description.len());
        let name = String::from_utf16_lossy(&desc.Description[..end]);

        let budget_remaining = adapter.cast::<IDXGIAdapter3>().ok().and_then(|a3| {
            let mut info = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
            unsafe { a3.QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &mut info) }
                .ok()
                .and_then(|_| {
                    if info.Budget > 0 {
                        Some(info.Budget.saturating_sub(info.CurrentUsage))
                    } else {
                        None
                    }
                })
        });

        let driver_version = unsafe { adapter.CheckInterfaceSupport(&IDXGIDevice::IID) }
            .ok()
            .and_then(format_driver_version);

        if let Some(raw) = classify_dxgi_adapter(
            desc.VendorId,
            &name,
            desc.DedicatedVideoMemory as u64,
            desc.SharedSystemMemory as u64,
            budget_remaining,
            desc.Flags,
            driver_version,
            Some((desc.AdapterLuid.LowPart, desc.AdapterLuid.HighPart)),
        ) {
            if matches!(raw.adapter.kind, super::AdapterKind::Virtual) {
                any_virtual = true;
            } else {
                any_physical = true;
            }
            if adapters.len() < MAX_ADAPTERS {
                adapters.push(raw);
            } else {
                push_unique_issue(&mut issues, HardwareIssue::AdapterLimitReached);
            }
        }
    }

    let virtualized = if any_virtual && !any_physical {
        Some(true)
    } else if any_physical {
        Some(false)
    } else {
        None
    };

    BaseProbeOutput {
        memory_bytes,
        unified: false,
        virtualized,
        adapters,
        issues,
    }
}
