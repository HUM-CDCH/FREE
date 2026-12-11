"""Convert the frozen inference inputs through the normal native parser on local CPUs."""
from __future__ import annotations

import argparse
import json
import os
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path


def convert_run(root):
    from kei_exp.kie.passages import load
    from kei_exp.kie.runner import convert
    from kei_exp.transcription.types import Execution
    result = root / "result"
    if not (result / "result.json").exists():
        result.mkdir(exist_ok=True)
        job = Execution(pdf=root / "input.pdf", transcriber="native", model=None, repo=None, url=None, cut="none",
                        layout_model=None, crop_dpi=None, max_image_size=None, max_output_tokens=None,
                        stream=False, pages=None, debug_dir=None, result_dir=result, page_source="pdf", ingest_dir=None)
        convert(job, emit=lambda *_: None)
    canonical = load(root)
    return root.name, canonical.generation, canonical.page_count, len(canonical.passages)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--workers", type=int, default=3)
    args = parser.parse_args()
    if args.workers < 1:
        parser.error("--workers must be positive")
    os.environ.update(CUDA_VISIBLE_DEVICES="-1", DOCLING_DEVICE="cpu", HF_HUB_OFFLINE="1",
                      OMP_NUM_THREADS="2", MKL_NUM_THREADS="2", DOCLING_NUM_THREADS="2")
    cases = json.loads((args.root / "inference.json").read_bytes())["cases"]
    with ProcessPoolExecutor(max_workers=args.workers) as executor:
        futures = {executor.submit(convert_run, args.root / c["run"]): c["doc_id"] for c in cases}
        for future in as_completed(futures):
            print(*future.result(), flush=True)
