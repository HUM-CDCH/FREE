"""Unit tests for shared multi-GPU selection and native bf16 dtype selection."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
import accelerator_device


def _fake_torch(*, available=True, devices=(), bf16_native=True, bf16_emulated=True, mem_error=False):
    selected = []
    bf16_calls = []

    class FakeCuda:
        @staticmethod
        def is_available():
            return available

        @staticmethod
        def device_count():
            return len(devices)

        @staticmethod
        def get_device_capability(index):
            return devices[index]["cc"]

        @staticmethod
        def mem_get_info(index):
            if mem_error:
                raise RuntimeError("mem_get_info unavailable")
            return devices[index]["free"], devices[index]["total"]

        @staticmethod
        def get_device_properties(index):
            return SimpleNamespace(total_memory=devices[index]["total"])

        @staticmethod
        def set_device(index):
            selected.append(index)

        @staticmethod
        def is_bf16_supported(including_emulation=True):
            bf16_calls.append(including_emulation)
            return bf16_emulated if including_emulation else bf16_native

    return SimpleNamespace(cuda=FakeCuda, bfloat16="bf16", float16="fp16"), selected, bf16_calls


class AcceleratorDeviceTests(unittest.TestCase):
    def test_prefers_larger_compatible_secondary_gpu(self):
        fake, selected, _ = _fake_torch(devices=[
            {"cc": (7, 5), "free": 3 * 1024**3, "total": 4 * 1024**3},
            {"cc": (8, 6), "free": 11 * 1024**3, "total": 12 * 1024**3},
        ])
        self.assertEqual(accelerator_device.select_cuda_device(fake), "cuda:1")
        self.assertEqual(selected, [1])

    def test_excludes_pre_turing_devices(self):
        fake, selected, _ = _fake_torch(devices=[
            {"cc": (6, 1), "free": 12 * 1024**3, "total": 12 * 1024**3},
            {"cc": (7, 0), "free": 16 * 1024**3, "total": 16 * 1024**3},
        ])
        self.assertIsNone(accelerator_device.select_cuda_device(fake))
        self.assertEqual(selected, [])

    def test_picks_turing_when_primary_is_pre_turing(self):
        fake, selected, _ = _fake_torch(devices=[
            {"cc": (6, 1), "free": 11 * 1024**3, "total": 11 * 1024**3},
            {"cc": (7, 5), "free": 6 * 1024**3, "total": 8 * 1024**3},
        ])
        self.assertEqual(accelerator_device.select_cuda_device(fake), "cuda:1")
        self.assertEqual(selected, [1])

    def test_falls_back_to_total_memory_when_mem_get_info_fails(self):
        fake, selected, _ = _fake_torch(
            devices=[
                {"cc": (8, 0), "free": 0, "total": 6 * 1024**3},
                {"cc": (8, 9), "free": 0, "total": 16 * 1024**3},
            ],
            mem_error=True,
        )
        self.assertEqual(accelerator_device.select_cuda_device(fake), "cuda:1")
        self.assertEqual(selected, [1])

    def test_tie_breaks_to_lowest_index(self):
        fake, selected, _ = _fake_torch(devices=[
            {"cc": (8, 6), "free": 8 * 1024**3, "total": 8 * 1024**3},
            {"cc": (8, 6), "free": 8 * 1024**3, "total": 8 * 1024**3},
        ])
        self.assertEqual(accelerator_device.select_cuda_device(fake), "cuda:0")
        self.assertEqual(selected, [0])

    def test_unavailable_cuda_returns_none(self):
        fake, selected, _ = _fake_torch(available=False, devices=[{"cc": (8, 6), "free": 8, "total": 8}])
        self.assertIsNone(accelerator_device.select_cuda_device(fake))
        self.assertEqual(selected, [])

    def test_select_dtype_uses_native_bf16_without_emulation(self):
        fake_no_native, _, calls1 = _fake_torch(bf16_native=False, bf16_emulated=True)
        self.assertEqual(accelerator_device.select_dtype("cuda:0", fake_no_native), "fp16")
        self.assertEqual(calls1, [False])

        fake_native, _, calls2 = _fake_torch(bf16_native=True, bf16_emulated=True)
        self.assertEqual(accelerator_device.select_dtype("cuda:1", fake_native), "bf16")
        self.assertEqual(calls2, [False])

        self.assertEqual(accelerator_device.select_dtype("cpu", fake_no_native), "bf16")
        self.assertEqual(accelerator_device.select_dtype("mps", fake_no_native), "bf16")


if __name__ == "__main__":
    unittest.main(verbosity=2)
