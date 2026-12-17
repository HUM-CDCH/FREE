//! Dynamic NVIDIA CUDA driver enrichment (`nvcuda.dll` on Windows, `libcuda.so.1` on Linux).
//!
//! Loads only from system library locations (never CWD, PATH, or app dir), never queries
//! GPU UUIDs or serial numbers, and strips internal LUID/PCI correlation keys during merge.

use super::{
    CudaInfo, DriverState, HardwareIssue, MatchKey, NvidiaDeviceRecord, NvidiaProbeOutput,
    RawAdapter, Vendor, push_unique_issue, sanitize_name,
};

#[cfg(any(target_os = "windows", target_os = "linux"))]
use super::MAX_ADAPTERS;

#[cfg(any(target_os = "windows", target_os = "linux"))]
const CU_DEVICE_ATTRIBUTE_PCI_BUS_ID: i32 = 33;
#[cfg(any(target_os = "windows", target_os = "linux"))]
const CU_DEVICE_ATTRIBUTE_PCI_DEVICE_ID: i32 = 34;
#[cfg(any(target_os = "windows", target_os = "linux"))]
const CU_DEVICE_ATTRIBUTE_PCI_DOMAIN_ID: i32 = 50;
#[cfg(any(target_os = "windows", target_os = "linux"))]
const CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR: i32 = 75;
#[cfg(any(target_os = "windows", target_os = "linux"))]
const CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR: i32 = 76;

fn keys_conflict(a: Option<&MatchKey>, b: Option<&MatchKey>) -> bool {
    matches!((a, b), (Some(ka), Some(kb)) if ka != kb)
}

fn apply_nvidia_match(
    raw: &mut RawAdapter,
    dev: &NvidiaDeviceRecord,
    nvidia: &NvidiaProbeOutput,
) {
    if raw.adapter.vendor == Vendor::Virtual {
        raw.adapter.vendor = Vendor::Nvidia;
    }
    if raw.adapter.dedicated_bytes.is_none() {
        raw.adapter.dedicated_bytes = dev.total_bytes;
    }
    let clean_name = sanitize_name(&dev.name);
    if !clean_name.is_empty() {
        raw.adapter.name = clean_name;
    }
    raw.adapter.cuda = Some(CudaInfo {
        driver_api_version: nvidia.driver_api_version,
        compute_major: dev.compute_major,
        compute_minor: dev.compute_minor,
        driver_state: nvidia.driver_state,
    });
}

pub fn merge_nvidia_enrichment(
    adapters: &mut [RawAdapter],
    nvidia: &NvidiaProbeOutput,
    issues: &mut Vec<HardwareIssue>,
) {
    let eligible: Vec<usize> = adapters
        .iter()
        .enumerate()
        .filter(|(_, raw)| raw.needs_nvidia_enrichment)
        .map(|(idx, _)| idx)
        .collect();

    if nvidia.driver_state == DriverState::Missing {
        let mut any_nvidia_missing = false;
        for idx in eligible {
            let raw = &mut adapters[idx];
            if raw.adapter.vendor == Vendor::Nvidia {
                any_nvidia_missing = true;
                raw.adapter.cuda = Some(CudaInfo {
                    driver_api_version: None,
                    compute_major: None,
                    compute_minor: None,
                    driver_state: DriverState::Missing,
                });
            }
        }
        if any_nvidia_missing {
            push_unique_issue(issues, HardwareIssue::NvidiaDriverMissing);
        }
        return;
    }

    let mut matched_adapter = vec![false; adapters.len()];
    let mut used_device = vec![false; nvidia.devices.len()];

    // Pass 1: exact internal LUID or PCI domain/bus/device match across all eligible adapters.
    for &a_idx in &eligible {
        let Some(ref key) = adapters[a_idx].match_key else {
            continue;
        };
        if let Some((d_idx, _)) = nvidia
            .devices
            .iter()
            .enumerate()
            .find(|(idx, dev)| !used_device[*idx] && dev.match_key.as_ref() == Some(key))
        {
            matched_adapter[a_idx] = true;
            used_device[d_idx] = true;
            apply_nvidia_match(&mut adapters[a_idx], &nvidia.devices[d_idx], nvidia);
        }
    }

    // Pass 2: sanitized name match across remaining unmatched adapters (without conflicting keys).
    for &a_idx in &eligible {
        if matched_adapter[a_idx] {
            continue;
        }
        let target = adapters[a_idx].adapter.name.to_ascii_lowercase();
        let a_key = adapters[a_idx].match_key.as_ref();
        if let Some((d_idx, _)) = nvidia.devices.iter().enumerate().find(|(idx, dev)| {
            !used_device[*idx]
                && !dev.name.is_empty()
                && dev.name.to_ascii_lowercase() == target
                && !keys_conflict(a_key, dev.match_key.as_ref())
        }) {
            matched_adapter[a_idx] = true;
            used_device[d_idx] = true;
            apply_nvidia_match(&mut adapters[a_idx], &nvidia.devices[d_idx], nvidia);
        }
    }

    // Pass 3: single-remaining positional match ONLY when both sides have 1 unmatched entry
    // and their match keys do not contradict each other.
    let remaining_adapters: Vec<usize> = eligible
        .iter()
        .copied()
        .filter(|&i| !matched_adapter[i])
        .collect();
    let remaining_devices: Vec<usize> = used_device
        .iter()
        .enumerate()
        .filter(|(_, u)| !**u)
        .map(|(i, _)| i)
        .collect();
    if remaining_adapters.len() == 1 && remaining_devices.len() == 1 {
        let a_idx = remaining_adapters[0];
        let d_idx = remaining_devices[0];
        if !keys_conflict(
            adapters[a_idx].match_key.as_ref(),
            nvidia.devices[d_idx].match_key.as_ref(),
        ) {
            matched_adapter[a_idx] = true;
            used_device[d_idx] = true;
            apply_nvidia_match(&mut adapters[a_idx], &nvidia.devices[d_idx], nvidia);
        }
    }

    // Any remaining unmatched NVIDIA adapter gets driver-level metadata without bogus compute caps.
    for &a_idx in &eligible {
        if matched_adapter[a_idx] {
            continue;
        }
        let raw = &mut adapters[a_idx];
        if raw.adapter.vendor == Vendor::Nvidia {
            raw.adapter.cuda = Some(CudaInfo {
                driver_api_version: nvidia.driver_api_version,
                compute_major: None,
                compute_minor: None,
                driver_state: if nvidia.driver_state == DriverState::Available
                    && nvidia.devices.is_empty()
                {
                    DriverState::Missing
                } else {
                    nvidia.driver_state
                },
            });
        }
    }
}

#[cfg(target_os = "windows")]
pub fn probe_nvidia_in_process() -> NvidiaProbeOutput {
    use std::ffi::{CStr, c_char, c_void};
    use windows::{
        Win32::Foundation::FreeLibrary,
        Win32::System::LibraryLoader::{
            GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
        },
        core::{PCSTR, w},
    };

    type CuInit = unsafe extern "system" fn(u32) -> i32;
    type CuDriverGetVersion = unsafe extern "system" fn(*mut i32) -> i32;
    type CuDeviceGetCount = unsafe extern "system" fn(*mut i32) -> i32;
    type CuDeviceGet = unsafe extern "system" fn(*mut i32, i32) -> i32;
    type CuDeviceGetName = unsafe extern "system" fn(*mut c_char, i32, i32) -> i32;
    type CuDeviceTotalMemV2 = unsafe extern "system" fn(*mut usize, i32) -> i32;
    type CuDeviceGetAttribute = unsafe extern "system" fn(*mut i32, i32, i32) -> i32;
    type CuDeviceGetLuid = unsafe extern "system" fn(*mut c_char, *mut u32, i32) -> i32;

    let module = unsafe { LoadLibraryExW(w!("nvcuda.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32) };
    let Ok(module) = module else {
        return NvidiaProbeOutput {
            driver_state: DriverState::Missing,
            driver_api_version: None,
            devices: Vec::new(),
        };
    };

    struct LibraryGuard(windows::Win32::Foundation::HMODULE);
    impl Drop for LibraryGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = FreeLibrary(self.0);
            }
        }
    }
    let _guard = LibraryGuard(module);

    unsafe fn sym<T>(
        module: windows::Win32::Foundation::HMODULE,
        name: PCSTR,
    ) -> Option<T> {
        let ptr = unsafe { GetProcAddress(module, name)? } as *const c_void;
        Some(unsafe { std::mem::transmute_copy(&ptr) })
    }

    let (
        Some(cu_init),
        Some(cu_driver_get_version),
        Some(cu_device_get_count),
        Some(cu_device_get),
        Some(cu_device_get_name),
        Some(cu_device_total_mem),
        Some(cu_device_get_attribute),
    ) = (unsafe {
        (
            sym::<CuInit>(module, PCSTR(c"cuInit".as_ptr().cast())),
            sym::<CuDriverGetVersion>(module, PCSTR(c"cuDriverGetVersion".as_ptr().cast())),
            sym::<CuDeviceGetCount>(module, PCSTR(c"cuDeviceGetCount".as_ptr().cast())),
            sym::<CuDeviceGet>(module, PCSTR(c"cuDeviceGet".as_ptr().cast())),
            sym::<CuDeviceGetName>(module, PCSTR(c"cuDeviceGetName".as_ptr().cast())),
            sym::<CuDeviceTotalMemV2>(module, PCSTR(c"cuDeviceTotalMem_v2".as_ptr().cast())),
            sym::<CuDeviceGetAttribute>(module, PCSTR(c"cuDeviceGetAttribute".as_ptr().cast())),
        )
    })
    else {
        return NvidiaProbeOutput {
            driver_state: DriverState::Missing,
            driver_api_version: None,
            devices: Vec::new(),
        };
    };
    let cu_device_get_luid =
        unsafe { sym::<CuDeviceGetLuid>(module, PCSTR(c"cuDeviceGetLuid".as_ptr().cast())) };

    if unsafe { cu_init(0) } != 0 {
        return NvidiaProbeOutput {
            driver_state: DriverState::Missing,
            driver_api_version: None,
            devices: Vec::new(),
        };
    }

    let mut version_raw: i32 = 0;
    let driver_api_version = if unsafe { cu_driver_get_version(&mut version_raw) } == 0
        && version_raw > 0
    {
        Some(version_raw as u32)
    } else {
        None
    };

    let mut count: i32 = 0;
    if unsafe { cu_device_get_count(&mut count) } != 0 || count <= 0 {
        return NvidiaProbeOutput {
            driver_state: DriverState::Missing,
            driver_api_version,
            devices: Vec::new(),
        };
    }

    let mut devices = Vec::new();
    for ordinal in 0..count.min(MAX_ADAPTERS as i32) {
        let mut dev: i32 = 0;
        if unsafe { cu_device_get(&mut dev, ordinal) } != 0 {
            continue;
        }
        let mut name_buf = [0 as c_char; 256];
        let name = if unsafe { cu_device_get_name(name_buf.as_mut_ptr(), 256, dev) } == 0 {
            name_buf[255] = 0;
            let raw = unsafe { CStr::from_ptr(name_buf.as_ptr()) }.to_string_lossy();
            sanitize_name(&raw)
        } else {
            String::new()
        };

        let mut total_mem: usize = 0;
        let total_bytes = if unsafe { cu_device_total_mem(&mut total_mem, dev) } == 0
            && total_mem > 0
        {
            Some(total_mem as u64)
        } else {
            None
        };

        let mut major: i32 = 0;
        let mut minor: i32 = 0;
        let compute_major = if unsafe {
            cu_device_get_attribute(&mut major, CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR, dev)
        } == 0
            && major >= 0
        {
            Some(major as u32)
        } else {
            None
        };
        let compute_minor = if unsafe {
            cu_device_get_attribute(&mut minor, CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR, dev)
        } == 0
            && minor >= 0
        {
            Some(minor as u32)
        } else {
            None
        };

        let mut match_key = None;
        if let Some(get_luid) = cu_device_get_luid {
            let mut luid_bytes = [0 as c_char; 8];
            let mut node_mask: u32 = 0;
            if unsafe { get_luid(luid_bytes.as_mut_ptr(), &mut node_mask, dev) } == 0 {
                let raw = [
                    luid_bytes[0] as u8,
                    luid_bytes[1] as u8,
                    luid_bytes[2] as u8,
                    luid_bytes[3] as u8,
                    luid_bytes[4] as u8,
                    luid_bytes[5] as u8,
                    luid_bytes[6] as u8,
                    luid_bytes[7] as u8,
                ];
                let low = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
                let high = i32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]);
                match_key = Some(MatchKey::Luid { low, high });
            }
        }
        if match_key.is_none() {
            let (mut domain, mut bus, mut device_id) = (0i32, 0i32, 0i32);
            if unsafe {
                cu_device_get_attribute(&mut bus, CU_DEVICE_ATTRIBUTE_PCI_BUS_ID, dev) == 0
                    && cu_device_get_attribute(&mut device_id, CU_DEVICE_ATTRIBUTE_PCI_DEVICE_ID, dev)
                        == 0
            } {
                let _ = unsafe {
                    cu_device_get_attribute(&mut domain, CU_DEVICE_ATTRIBUTE_PCI_DOMAIN_ID, dev)
                };
                if domain >= 0 && bus >= 0 && device_id >= 0 {
                    match_key = Some(MatchKey::Pci {
                        domain: domain as u32,
                        bus: bus as u32,
                        device: device_id as u32,
                    });
                }
            }
        }

        devices.push(NvidiaDeviceRecord {
            name,
            total_bytes,
            compute_major,
            compute_minor,
            match_key,
        });
    }

    NvidiaProbeOutput {
        driver_state: DriverState::Available,
        driver_api_version,
        devices,
    }
}

#[cfg(target_os = "linux")]
pub fn probe_nvidia_in_process() -> NvidiaProbeOutput {
    use std::ffi::{CStr, c_char, c_void};

    type CuInit = unsafe extern "C" fn(u32) -> i32;
    type CuDriverGetVersion = unsafe extern "C" fn(*mut i32) -> i32;
    type CuDeviceGetCount = unsafe extern "C" fn(*mut i32) -> i32;
    type CuDeviceGet = unsafe extern "C" fn(*mut i32, i32) -> i32;
    type CuDeviceGetName = unsafe extern "C" fn(*mut c_char, i32, i32) -> i32;
    type CuDeviceTotalMemV2 = unsafe extern "C" fn(*mut usize, i32) -> i32;
    type CuDeviceGetAttribute = unsafe extern "C" fn(*mut i32, i32, i32) -> i32;

    // Load only the system soname (no CWD, PATH, or app dir; helper runs with env_clear).
    let handle = unsafe { libc::dlopen(c"libcuda.so.1".as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL) };
    if handle.is_null() {
        return NvidiaProbeOutput {
            driver_state: DriverState::Missing,
            driver_api_version: None,
            devices: Vec::new(),
        };
    }

    struct DlGuard(*mut c_void);
    impl Drop for DlGuard {
        fn drop(&mut self) {
            unsafe {
                libc::dlclose(self.0);
            }
        }
    }
    let _guard = DlGuard(handle);

    unsafe fn sym<T>(handle: *mut c_void, name: &CStr) -> Option<T> {
        let ptr = unsafe { libc::dlsym(handle, name.as_ptr()) };
        if ptr.is_null() {
            return None;
        }
        Some(unsafe { std::mem::transmute_copy(&ptr) })
    }

    let (
        Some(cu_init),
        Some(cu_driver_get_version),
        Some(cu_device_get_count),
        Some(cu_device_get),
        Some(cu_device_get_name),
        Some(cu_device_total_mem),
        Some(cu_device_get_attribute),
    ) = (unsafe {
        (
            sym::<CuInit>(handle, c"cuInit"),
            sym::<CuDriverGetVersion>(handle, c"cuDriverGetVersion"),
            sym::<CuDeviceGetCount>(handle, c"cuDeviceGetCount"),
            sym::<CuDeviceGet>(handle, c"cuDeviceGet"),
            sym::<CuDeviceGetName>(handle, c"cuDeviceGetName"),
            sym::<CuDeviceTotalMemV2>(handle, c"cuDeviceTotalMem_v2"),
            sym::<CuDeviceGetAttribute>(handle, c"cuDeviceGetAttribute"),
        )
    })
    else {
        return NvidiaProbeOutput {
            driver_state: DriverState::Missing,
            driver_api_version: None,
            devices: Vec::new(),
        };
    };

    if unsafe { cu_init(0) } != 0 {
        return NvidiaProbeOutput {
            driver_state: DriverState::Missing,
            driver_api_version: None,
            devices: Vec::new(),
        };
    }

    let mut version_raw: i32 = 0;
    let driver_api_version = if unsafe { cu_driver_get_version(&mut version_raw) } == 0
        && version_raw > 0
    {
        Some(version_raw as u32)
    } else {
        None
    };

    let mut count: i32 = 0;
    if unsafe { cu_device_get_count(&mut count) } != 0 || count <= 0 {
        return NvidiaProbeOutput {
            driver_state: DriverState::Missing,
            driver_api_version,
            devices: Vec::new(),
        };
    }

    let mut devices = Vec::new();
    for ordinal in 0..count.min(MAX_ADAPTERS as i32) {
        let mut dev: i32 = 0;
        if unsafe { cu_device_get(&mut dev, ordinal) } != 0 {
            continue;
        }
        let mut name_buf = [0 as c_char; 256];
        let name = if unsafe { cu_device_get_name(name_buf.as_mut_ptr(), 256, dev) } == 0 {
            name_buf[255] = 0;
            let raw = unsafe { CStr::from_ptr(name_buf.as_ptr()) }.to_string_lossy();
            sanitize_name(&raw)
        } else {
            String::new()
        };

        let mut total_mem: usize = 0;
        let total_bytes = if unsafe { cu_device_total_mem(&mut total_mem, dev) } == 0
            && total_mem > 0
        {
            Some(total_mem as u64)
        } else {
            None
        };

        let mut major: i32 = 0;
        let mut minor: i32 = 0;
        let compute_major = if unsafe {
            cu_device_get_attribute(&mut major, CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR, dev)
        } == 0
            && major >= 0
        {
            Some(major as u32)
        } else {
            None
        };
        let compute_minor = if unsafe {
            cu_device_get_attribute(&mut minor, CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR, dev)
        } == 0
            && minor >= 0
        {
            Some(minor as u32)
        } else {
            None
        };

        let (mut domain, mut bus, mut device_id) = (0i32, 0i32, 0i32);
        let match_key = if unsafe {
            cu_device_get_attribute(&mut bus, CU_DEVICE_ATTRIBUTE_PCI_BUS_ID, dev) == 0
                && cu_device_get_attribute(&mut device_id, CU_DEVICE_ATTRIBUTE_PCI_DEVICE_ID, dev)
                    == 0
        } {
            let _ = unsafe {
                cu_device_get_attribute(&mut domain, CU_DEVICE_ATTRIBUTE_PCI_DOMAIN_ID, dev)
            };
            if domain >= 0 && bus >= 0 && device_id >= 0 {
                Some(MatchKey::Pci {
                    domain: domain as u32,
                    bus: bus as u32,
                    device: device_id as u32,
                })
            } else {
                None
            }
        } else {
            None
        };

        devices.push(NvidiaDeviceRecord {
            name,
            total_bytes,
            compute_major,
            compute_minor,
            match_key,
        });
    }

    NvidiaProbeOutput {
        driver_state: DriverState::Available,
        driver_api_version,
        devices,
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub fn probe_nvidia_in_process() -> NvidiaProbeOutput {
    NvidiaProbeOutput {
        driver_state: DriverState::Missing,
        driver_api_version: None,
        devices: Vec::new(),
    }
}
