"""Shared accelerator device and dtype selection for FREE Desktop Python workers."""
from contextlib import suppress

MIN_CUDA_COMPUTE_CAPABILITY = (7, 5)


def _cuda_memory_rank(torch_mod, index: int) -> tuple[int, int]:
    with suppress(AttributeError, RuntimeError, AssertionError, OSError, TypeError, ValueError):
        free_bytes, total_bytes = torch_mod.cuda.mem_get_info(index)
        if total_bytes > 0 and free_bytes >= 0:
            return int(free_bytes), int(total_bytes)
    with suppress(AttributeError, RuntimeError, AssertionError, OSError, TypeError, ValueError):
        props = torch_mod.cuda.get_device_properties(index)
        total = int(getattr(props, "total_memory", 0) or 0)
        if total > 0:
            return 0, total
    return 0, 0


def select_cuda_device(torch_mod=None) -> str | None:
    """Return the best CUDA 13.0-compatible device ('cuda:N') and set it active, or None."""
    if torch_mod is None:
        import torch as torch_mod
    if not torch_mod.cuda.is_available():
        return None
    count = int(torch_mod.cuda.device_count())
    if count <= 0:
        return None
    candidates = []
    for index in range(count):
        capability = tuple(torch_mod.cuda.get_device_capability(index))
        if capability < MIN_CUDA_COMPUTE_CAPABILITY:
            continue
        free_bytes, total_bytes = _cuda_memory_rank(torch_mod, index)
        candidates.append((free_bytes, total_bytes, -index, index))
    if not candidates:
        return None
    _, _, _, best_index = max(candidates)
    with suppress(AttributeError):
        torch_mod.cuda.set_device(best_index)
    return f"cuda:{best_index}"


def select_dtype(device: str, torch_mod=None):
    """Select native bfloat16 on supported CUDA devices, float16 otherwise; preserve CPU/MPS bfloat16."""
    if torch_mod is None:
        import torch as torch_mod
    if device.startswith("cuda"):
        try:
            bf16 = bool(torch_mod.cuda.is_bf16_supported(including_emulation=False))
        except TypeError:
            bf16 = bool(torch_mod.cuda.is_bf16_supported())
        return torch_mod.bfloat16 if bf16 else torch_mod.float16
    return torch_mod.bfloat16
