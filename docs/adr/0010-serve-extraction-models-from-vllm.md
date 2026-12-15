# 0010: Serve extraction models from vLLM, one server per model

Date: 2026-09-23. Status: accepted; amends the model-server part of
[0009](0009-own-parsing-and-extraction-service-in-free.md). Amended on
2026-10-26 (NuExtract processor) and 2026-12-07 (Qwen4 repository code).

## Context

Extraction called an Ollama container (`qwen3:8b`) through its
OpenAI-compatible route, while scanned OCR already ran on a vLLM server. The
extraction work needs larger models and higher throughput than the Ollama
setup gave. It also needs a count of every request's tokens before sending,
which Ollama provides only through a reconstructed tokenizer. The target
machine is an NVIDIA DGX Spark (GB10, ARM64, 128 GB of memory shared by CPU
and GPU).

## Decision

Extraction models run in vLLM, one Compose service per model, on the GPU
overlay beside the OCR server and from the same `VLLM_IMAGE`. They are not
embedded in the Python service: vLLM pins its own torch version (the service
runs torch, Docling and Surya on Python 3.13), the API and worker are separate
processes, the development watch restarts them on every edit, and the Python
side stays on the CPU so that the model servers own the GPU. Each server loads
one model, so the engines start one after another (each profiles free GPU
memory as it starts) and are sized by fixed KV-cache budgets rather than
fractions of the GPU.

Two models serve extraction by default, in FP8:
`numind/NuExtract3-FP8`, a template extractor, fills fields (document, record
and grounded entry calls), and `Qwen/Qwen3.8-27B-FP8`, an instruction model,
does the reasoning calls (record discovery, grounding and arbitration), whose
replies are label enums a NuExtract template cannot express. A run may route
the fields role to the instruction model too; Studio offers the choice
(per run here; deployment-wide in [0011](0011-one-model-configuration-page.md);
per Researcher Account since [0013](0013-per-researcher-model-configuration.md),
sent with each start and pinned at admission since
[0015](0015-extraction-method-pinned-at-admission.md)). Thinking is switched
off per request through the chat template, and NuExtract's template and
instructions travel only in the chat template's arguments. Token budgets are
counted on vLLM's `/tokenize` with the same rendered request.

## Consequences

`FREE_GPU=off` no longer extracts: without the GPU overlay only native PDF
parsing is available, unless an operator points extraction at another
OpenAI-compatible vLLM endpoint. The Ollama service, its pull job and its
volume are removed; Studio's own Ollama Model Connections are unaffected
(raw NuExtract on Ollama is retired in [0011](0011-one-model-configuration-page.md)).
First GPU startup downloads about 38 GB of extraction weights, and the image
must support the `qwen3_5` architecture and FP8 on the target GPU. The
NuExtract server originally ran its repository's processor code.
Extraction results record the model per role, so results from different
routings stay distinguishable.

## Amendment (2026-10-26)

Commit `6e14b47f` removed `--trust-remote-code` from the NuExtract server.
It uses the architecture, tokenizer and processor supplied by vLLM and
Transformers. No code from the model repository runs.

## Amendment (2026-12-07)

The DGX Spark instruction server of `compose.qwen4.yaml` serves
`Qwen/Qwen4-35B-A3B-FP8` with `--trust-remote-code`, the one exception to
running no code from a model repository. The flag lets the server import the
model's tokenizer, chat encoding, processor and tool-call detector from the
repository: `tokenization_qwen4.py`, `encoding_qwen4.py`, `processing_qwen4.py`
and `qwen4_detector.py`. The code
that runs is bounded by the pinned commit
(`4d35041fcd017a5608bd83bb65388757919d029c`) and by the image digest
(`vllm/vllm-openai:qwen4@sha256:63a160daa7b2c7eac713d2097c6d84d52d4ccf9a935788acdd610a563d39d286`);
`tests/safety.test.mjs` admits the flag on this instruction server only.
Changing either pin requires reviewing these files again. The OCR and NuExtract
servers, and the NVFP4 rollback in `compose.nvfp4.yaml`, still run no
repository code.
