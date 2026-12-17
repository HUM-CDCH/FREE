//! Linux sysfs/procfs/devfs hardware scanner.
//!
//! `scan_sysfs` is compiled on all platforms so unit tests can exercise Linux sysfs
//! fixtures without requiring a Linux host.

use super::{
    Adapter, AdapterKind, BaseProbeOutput, CudaInfo, DriverInfo, DriverState, HardwareIssue,
    KfdAccessibility, MAX_ADAPTERS, MatchKey, RawAdapter, RocmInfo, Vendor, push_unique_issue,
    sanitize_name, vendor_from_pci_id,
};
use std::{fs, path::Path};

fn read_trimmed(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok().map(|s| s.trim().to_owned())
}

fn parse_hex_u32(s: &str) -> Option<u32> {
    let trimmed = s.trim();
    let hex = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    u32::from_str_radix(hex, 16).ok()
}

fn parse_meminfo_bytes(content: &str) -> Option<u64> {
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            let kib = rest.split_whitespace().next()?.parse::<u64>().ok()?;
            return kib.checked_mul(1024);
        }
    }
    None
}

fn parse_nvidia_proc_version(content: &str) -> Option<String> {
    // Example: "NVRM version: NVIDIA UNIX x86_64 Kernel Module  570.124.04  ..."
    for line in content.lines() {
        if let Some(idx) = line.find("Kernel Module") {
            let after = &line[idx + "Kernel Module".len()..];
            if let Some(ver) = after.split_whitespace().next() {
                let clean = sanitize_name(ver);
                if !clean.is_empty() {
                    return Some(clean);
                }
            }
        }
    }
    None
}

fn parse_pci_slot(name: &str) -> Option<MatchKey> {
    // Format: DDDD:BB:DD.F (e.g. "0000:01:00.0")
    let mut parts = name.split(':');
    let domain = u32::from_str_radix(parts.next()?, 16).ok()?;
    let bus = u32::from_str_radix(parts.next()?, 16).ok()?;
    let dev_fn = parts.next()?;
    let device = u32::from_str_radix(dev_fn.split('.').next()?, 16).ok()?;
    Some(MatchKey::Pci {
        domain,
        bus,
        device,
    })
}

fn read_driver_name(dev_dir: &Path) -> Option<String> {
    let driver_path = dev_dir.join("driver");
    if let Ok(target) = fs::read_link(&driver_path) {
        if let Some(name) = target.file_name().and_then(|n| n.to_str()) {
            return Some(sanitize_name(name));
        }
    }
    // Test fixture fallback when symlinks are unavailable (e.g., Windows test sandboxes):
    // allow a plain file named `driver_name` only in synthetic fixture roots.
    if let Some(name) = read_trimmed(&dev_dir.join("driver_name")) {
        let clean = sanitize_name(&name);
        if !clean.is_empty() {
            return Some(clean);
        }
    }
    None
}

fn check_kfd_accessibility(dev_root: &Path) -> KfdAccessibility {
    let kfd = dev_root.join("kfd");
    if !kfd.exists() {
        return KfdAccessibility::Missing;
    }
    #[cfg(unix)]
    {
        use std::fs::OpenOptions;
        match OpenOptions::new().read(true).write(true).open(&kfd) {
            Ok(_) => KfdAccessibility::Available,
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                KfdAccessibility::Denied
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => KfdAccessibility::Missing,
            Err(_) => KfdAccessibility::Unknown,
        }
    }
    #[cfg(not(unix))]
    {
        // On non-Unix unit test hosts, check a synthetic marker if present, else treat existing file as available.
        if let Some(marker) = read_trimmed(&kfd) {
            match marker.as_str() {
                "denied" => KfdAccessibility::Denied,
                "missing" => KfdAccessibility::Missing,
                "unknown" => KfdAccessibility::Unknown,
                _ => KfdAccessibility::Available,
            }
        } else {
            KfdAccessibility::Available
        }
    }
}

fn is_paravirtual_driver(driver: &str) -> bool {
    matches!(
        driver,
        "virtio-gpu"
            | "virtio_gpu"
            | "vmwgfx"
            | "qxl"
            | "bochs-drm"
            | "vboxvideo"
            | "hyperv_fb"
            | "hyperv_drm"
            | "xen-drmfront"
    )
}

fn display_name_for(vendor: Vendor, driver: Option<&str>, device_hex: Option<&str>) -> String {
    let vendor_label = match vendor {
        Vendor::Nvidia => "NVIDIA GPU",
        Vendor::Amd => "AMD Radeon GPU",
        Vendor::Intel => "Intel Graphics",
        Vendor::Apple => "Apple GPU",
        Vendor::Microsoft => "Microsoft Display Adapter",
        Vendor::Qualcomm => "Qualcomm Adreno GPU",
        Vendor::Virtual => "Virtual Display Adapter",
        Vendor::Other => "PCI Display Adapter",
    };
    match (driver, device_hex) {
        (Some(d), _) if !d.is_empty() => sanitize_name(&format!("{vendor_label} ({d})")),
        (None, Some(dev)) if !dev.is_empty() => sanitize_name(&format!("{vendor_label} ({dev})")),
        _ => vendor_label.to_owned(),
    }
}

pub fn scan_sysfs(sys_root: &Path, dev_root: &Path, proc_root: &Path) -> BaseProbeOutput {
    let mut issues = Vec::new();
    let memory_bytes = fs::read_to_string(proc_root.join("meminfo"))
        .ok()
        .and_then(|s| parse_meminfo_bytes(&s));
    if memory_bytes.is_none() {
        push_unique_issue(&mut issues, HardwareIssue::MemoryUnavailable);
    }

    let nvidia_version = fs::read_to_string(proc_root.join("driver/nvidia/version"))
        .ok()
        .and_then(|s| parse_nvidia_proc_version(&s));

    let kfd_accessibility = check_kfd_accessibility(dev_root);
    let has_dxg = dev_root.join("dxg").exists();
    if has_dxg {
        push_unique_issue(&mut issues, HardwareIssue::WslDxgDetected);
    }

    let mut adapters: Vec<RawAdapter> = Vec::new();
    let mut any_virtual = false;
    let mut any_physical = false;

    let pci_root = sys_root.join("bus/pci/devices");
    match fs::read_dir(&pci_root) {
        Ok(entries) => {
            let mut dirs: Vec<_> = entries.flatten().map(|e| e.path()).collect();
            dirs.sort();
            for dev_dir in dirs {
                let Some(class_str) = read_trimmed(&dev_dir.join("class")) else {
                    continue;
                };
                let Some(class_code) = parse_hex_u32(&class_str) else {
                    continue;
                };
                // PCI Display controller class is 0x03xxxx.
                if (class_code >> 16) != 0x03 {
                    continue;
                }
                let vendor_id = read_trimmed(&dev_dir.join("vendor"))
                    .and_then(|s| parse_hex_u32(&s))
                    .unwrap_or(0);
                let device_hex = read_trimmed(&dev_dir.join("device"));
                let driver_name = read_driver_name(&dev_dir);
                let boot_vga = read_trimmed(&dev_dir.join("boot_vga")).as_deref() == Some("1");
                let match_key = dev_dir
                    .file_name()
                    .and_then(|n| n.to_str())
                    .and_then(parse_pci_slot)
                    .or_else(|| {
                        read_trimmed(&dev_dir.join("pci_slot")).and_then(|s| parse_pci_slot(&s))
                    });

                let mut vendor = vendor_from_pci_id(vendor_id);
                let paravirtual = driver_name
                    .as_deref()
                    .is_some_and(is_paravirtual_driver);
                if paravirtual && vendor == Vendor::Other {
                    vendor = Vendor::Virtual;
                }

                let vram_total = read_trimmed(&dev_dir.join("mem_info_vram_total"))
                    .and_then(|s| s.parse::<u64>().ok())
                    .filter(|&v| v > 0);
                let vram_used = read_trimmed(&dev_dir.join("mem_info_vram_used"))
                    .and_then(|s| s.parse::<u64>().ok());
                let budget_remaining = match (vram_total, vram_used) {
                    (Some(total), Some(used)) => Some(total.saturating_sub(used)),
                    _ => None,
                };

                let kind = if paravirtual || vendor == Vendor::Virtual {
                    any_virtual = true;
                    AdapterKind::Virtual
                } else {
                    any_physical = true;
                    match vendor {
                        Vendor::Nvidia => AdapterKind::Discrete,
                        Vendor::Amd => {
                            if vram_total.is_some_and(|v| v < 1024 * 1024 * 1024)
                                || (boot_vga && vram_total.is_none())
                            {
                                AdapterKind::Integrated
                            } else {
                                AdapterKind::Discrete
                            }
                        }
                        Vendor::Intel => {
                            if driver_name.as_deref() == Some("xe") && !boot_vga {
                                AdapterKind::Discrete
                            } else {
                                AdapterKind::Integrated
                            }
                        }
                        _ => AdapterKind::Unknown,
                    }
                };

                let is_nouveau = driver_name.as_deref() == Some("nouveau");
                if vendor == Vendor::Nvidia && is_nouveau {
                    push_unique_issue(&mut issues, HardwareIssue::NvidiaNouveauDriver);
                }

                let needs_nvidia =
                    vendor == Vendor::Nvidia && driver_name.as_deref() == Some("nvidia");
                let cuda = if vendor == Vendor::Nvidia {
                    Some(CudaInfo {
                        driver_api_version: None,
                        compute_major: None,
                        compute_minor: None,
                        driver_state: if needs_nvidia {
                            DriverState::Unknown
                        } else {
                            DriverState::Missing
                        },
                    })
                } else {
                    None
                };

                let rocm = if vendor == Vendor::Amd {
                    Some(RocmInfo {
                        kfd_accessible: kfd_accessibility,
                    })
                } else {
                    None
                };

                let driver = driver_name.as_ref().map(|d| DriverInfo {
                    name: d.clone(),
                    version: if d == "nvidia" {
                        nvidia_version.clone()
                    } else {
                        None
                    },
                });

                let raw = RawAdapter {
                    adapter: Adapter {
                        vendor,
                        kind,
                        name: display_name_for(
                            vendor,
                            driver_name.as_deref(),
                            device_hex.as_deref(),
                        ),
                        dedicated_bytes: vram_total,
                        shared_bytes: None,
                        budget_remaining_bytes: budget_remaining,
                        driver,
                        cuda,
                        rocm,
                    },
                    match_key,
                    needs_nvidia_enrichment: needs_nvidia,
                };

                if adapters.len() < MAX_ADAPTERS {
                    adapters.push(raw);
                } else {
                    push_unique_issue(&mut issues, HardwareIssue::AdapterLimitReached);
                }
            }
        }
        Err(_) if !has_dxg => {
            push_unique_issue(&mut issues, HardwareIssue::BaseProbeFailed);
        }
        Err(_) => {}
    }

    // WSL2 paravirtualized GPU (/dev/dxg) has no PCI device in sysfs; keep vendor Virtual until
    // NVIDIA enrichment confirms CUDA is actually available on the host.
    if has_dxg && adapters.is_empty() {
        any_virtual = true;
        adapters.push(RawAdapter {
            adapter: Adapter {
                vendor: Vendor::Virtual,
                kind: AdapterKind::Virtual,
                name: "WSL2 GPU (dxg)".to_owned(),
                dedicated_bytes: None,
                shared_bytes: None,
                budget_remaining_bytes: None,
                driver: Some(DriverInfo {
                    name: "dxg".to_owned(),
                    version: nvidia_version,
                }),
                cuda: None,
                rocm: None,
            },
            match_key: None,
            needs_nvidia_enrichment: true,
        });
    }

    let virtualized = if has_dxg || (any_virtual && !any_physical) {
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

#[cfg(target_os = "linux")]
pub fn probe_linux_base() -> BaseProbeOutput {
    scan_sysfs(Path::new("/sys"), Path::new("/dev"), Path::new("/proc"))
}
