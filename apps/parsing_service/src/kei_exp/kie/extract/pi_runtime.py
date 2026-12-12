"""One native Pi session; FREE packs the workspace, compiles values, and persists snapshots."""
from __future__ import annotations

from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
from itertools import groupby, pairwise
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
from typing import Any
from uuid import UUID

from kei_exp.transcription.types import table_row_view

from .contexts import HEADINGS
from .durable import _nodes_by_id, adapt_value, select_guidance
from .pi_values import (
    ArticleCompiler,
    CompileOutcome,
    SchemaIndex,
    any_saved_value,
    compute_hanging_indents,
    require_storable,
)
from .retained import publish_final
from .schema import Node, Schema, notes as schema_notes
from .source_tools import SourceTools
from .value_mark import ValueMarkPlacer

PACK_MAX_BYTES = 49_152
PACK_MAX_LINES = 1_800
MAX_OUTLINE_HEADINGS = 50
_PI_READ_MAX_BYTES = 51_200
_PI_READ_MAX_LINES = 2_000
_DEFAULT_BODY_LABELS = frozenset({"Text", "List-item"})
_LIST_DENSE_THRESHOLD = 10

SESSION = next(
    (p / "packages/pi-extraction/src/session.ts"
     for p in Path(__file__).resolve().parents
     if (p / "packages/pi-extraction/src/session.ts").is_file()),
    None,
)


def encode(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


@contextmanager
def worker(work_dir: Path | str, *, home_dir: Path | str | None = None):
    node = shutil.which("node")
    if node is None or SESSION is None or not SESSION.is_file():
        raise RuntimeError("the Pi worker and Node must be installed")
    node_dir = os.path.dirname(node)
    base_path = os.environ.get("PATH", "")
    path_value = node_dir if not base_path else f"{node_dir}{os.pathsep}{base_path}"
    # Windows iterates keys in uppercase, but lookup is case-insensitive. Node needs SystemRoot to start.
    env = {key: os.environ[key] for key in ("SystemRoot", "COMSPEC", "PATHEXT", "WINDIR") if key in os.environ}
    env.update({
        "HOME": str(home_dir or work_dir),
        "PATH": path_value,
        "LANG": "C.UTF-8",
        "PI_OFFLINE": "1",
    })
    process = subprocess.Popen(
        [node, str(SESSION)],
        cwd=str(work_dir),
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        encoding="utf-8",
    )
    try:
        yield process
    finally:
        if process.poll() is None:
            process.kill()
        process.wait()
        if process.stdout is not None:
            process.stdout.close()
        if process.stdin is not None:
            try:
                process.stdin.close()
            except BrokenPipeError:
                pass


def exchange(process, reply: dict) -> dict:
    """Send one JSON-lines frame to the Node worker and read the next frame back."""
    require_storable(reply)
    frame = encode(reply).replace("\u2028", r"\u2028").replace("\u2029", r"\u2029")
    try:
        process.stdin.write(frame + "\n")
        process.stdin.flush()
        line = process.stdout.readline()
    except (BrokenPipeError, ConnectionResetError):
        line = ""
    except UnicodeDecodeError:
        raise RuntimeError("Pi worker emitted invalid UTF-8") from None
    if not line or not line.endswith("\n"):
        raise RuntimeError("Pi worker closed before a complete protocol frame")
    try:
        message = json.loads(line)
    except (ValueError, RecursionError):
        raise RuntimeError("Pi worker emitted invalid protocol JSON") from None
    if not isinstance(message, dict) or not isinstance(message.get("type"), str):
        raise RuntimeError("Pi worker emitted an invalid protocol envelope")
    if message["type"] == "error":
        raise RuntimeError("Pi SDK reported a session failure")
    if message["type"] != "done" and type(message.get("id")) is not int:
        raise RuntimeError("Pi worker omitted the protocol frame ID")
    return message


def validate_evidence_storable(evidence) -> None:
    for p in evidence.passages:
        require_storable(p.text)
        if p.table:
            for c in p.table.cells:
                require_storable(c.text)


def _workspace_table_text(text: str, html: str | None = None) -> str:
    """Keep row breaks and canonical cell offsets, including both code points of CRLF."""
    if html:
        text = table_row_view(html, text)
    rows = text.replace("\r\n", " \n").replace("\r", "\n")
    # A printed row must not introduce a second workspace address or a page header.
    return re.sub(r"\n(?=@[0-9]+(?:\s|$)|=== Page [0-9]+ ===)", " ", rows)


def _render_workspace_block(
    i: int,
    p: Any,
    *,
    has_tables: bool,
    is_furniture: bool,
    seen_furniture: set[str],
    indent_pt: int | None,
) -> str:
    rendered_text = _workspace_table_text(p.text, p.table_html) if p.table or p.label == "Table" else p.text
    if is_furniture:
        stripped = p.text.strip()
        if not stripped or stripped.isdigit() or stripped in seen_furniture:
            return f"@{i} [furniture]"
        seen_furniture.add(stripped)
        return f"@{i} [furniture] {rendered_text}"
    tags: list[str] = []
    if p.label not in _DEFAULT_BODY_LABELS:
        tags.append(p.label)
    if indent_pt is not None:
        tags.append(f"+{indent_pt}pt")
    if has_tables and p.table:
        tags.append("cells " + " ".join(f"{c.cell_id}[{c.start}:{c.end}]" for c in p.table.cells))
    return f"@{i} [{' '.join(tags)}] {rendered_text}" if tags else f"@{i} {rendered_text}"


def _build_outline(
    evidence,
    file_pages: dict[str, list[int]],
    source_tools: SourceTools,
    *,
    file_sizes: dict[str, int] | None = None,
    work_dir: Path | None = None,
) -> tuple[list[str], int]:
    """Build a compact per-file outline of pages, block ranges, heading-to-body spans, and label summaries."""
    by_page: dict[int, list[tuple[int, Any]]] = {}
    visible: list[tuple[int, Any]] = []
    for i, p in enumerate(evidence.passages, 1):
        by_page.setdefault(p.page, []).append((i, p))
        if p.id not in source_tools.furniture:
            visible.append((i, p))

    heading_positions = [
        pos for pos, (_i, p) in enumerate(visible)
        if p.label in HEADINGS and p.text.strip()
    ]
    heading_body_spans: dict[int, str] = {}
    for pos, next_pos in pairwise([*heading_positions, len(visible)]):
        body = visible[pos + 1 : next_pos]
        if body:
            first_b, last_b = body[0][0], body[-1][0]
            heading_body_spans[visible[pos][0]] = f"(@{first_b}..@{last_b})" if first_b != last_b else f"(@{first_b})"

    all_pages = sorted({p for pages in file_pages.values() for p in pages})
    page_span_text = (
        f"page {all_pages[0]}"
        if len(all_pages) == 1
        else f"pages {all_pages[0]}..{all_pages[-1]}" if all_pages else "no pages"
    )
    file_count = len(file_pages)
    file_word = "file" if file_count == 1 else "files"
    lines: list[str] = [""]

    headings_emitted = 0
    headings_omitted = 0
    for fname, pages in file_pages.items():
        blks = [pair for page in pages for pair in by_page.get(page, ())]
        span_label = f"p{pages[0]}" if len(pages) == 1 else f"p{pages[0]}-{pages[-1]}"
        meta_parts = [span_label]
        if blks:
            meta_parts.append(f"@{blks[0][0]}..{blks[-1][0]}" if blks[0][0] != blks[-1][0] else f"@{blks[0][0]}")
        size_bytes = file_sizes.get(fname) if file_sizes is not None else None
        if size_bytes is None and work_dir is not None and (work_dir / fname).is_file():
            size_bytes = (work_dir / fname).stat().st_size
        if size_bytes is not None:
            meta_parts.append(f"{max(1, round(size_bytes / 1024))} KB")

        headings: list[str] = []
        runs: list[tuple[str, int, int, int]] = []
        for i, p in blks:
            if p.id in source_tools.furniture:
                continue
            if p.label in HEADINGS and p.text.strip():
                if headings_emitted < MAX_OUTLINE_HEADINGS:
                    title_text = " ".join(p.text.split())
                    if len(title_text) > 60:
                        title_text = title_text[:57] + "..."
                    body_span = heading_body_spans.get(i, "")
                    headings.append(f'@{i} "{title_text}"' + (f" {body_span}" if body_span else ""))
                    headings_emitted += 1
                else:
                    headings_omitted += 1
            if runs and runs[-1][0] == p.label:
                lbl, first_i, _last_i, count = runs[-1]
                runs[-1] = (lbl, first_i, i, count + 1)
            else:
                runs.append((p.label, i, i, 1))

        parts = [f"- {fname} ({', '.join(meta_parts)})"]
        if headings:
            parts.append("headings: " + ", ".join(headings))
        if runs:
            if len(runs) <= 8:
                run_strs = [
                    f"{lbl} @{a}" if count == 1 else f"{lbl} @{a}..{b} ({count})"
                    for lbl, a, b, count in runs
                ]
            else:
                counts = Counter()
                large: list[str] = []
                for lbl, a, b, count in runs:
                    counts[lbl] += count
                    if count >= 10:
                        large.append(f"{lbl} @{a}..{b} ({count})")
                run_strs = [f"{lbl} x{c}" for lbl, c in counts.items()] + large[:4]
            parts.append("blocks: " + ", ".join(run_strs))
        lines.append(" | ".join(parts))

    if headings_omitted:
        lines[0] = (
            f"All {file_count} workspace {file_word} ({page_span_text}); no other files exist. "
            "Each heading's (@A..@B) is its document-wide non-furniture body span (crossing file breaks when needed)."
        )
        lines.append(f"(+{headings_omitted} more headings omitted; use grep/read to inspect)")
    elif heading_positions:
        lines[0] = (
            f"All {file_count} workspace {file_word} ({page_span_text}); no other files exist. "
            "ALL headings and complete document-wide non-furniture body spans (@A..@B) follow:"
        )
    else:
        lines[0] = f"All {file_count} workspace {file_word} ({page_span_text}); no other files exist."
    return lines, headings_omitted


@dataclass(frozen=True)
class ArticleWorkspace:
    """Deep module building workspace page files, document outline, and hanging-indent metadata in one pass."""

    file_pages: dict[str, list[int]]
    page_to_file: dict[int, str]
    outline: list[str]
    has_tables: bool
    indents: dict[str, int]
    oversized_files: tuple[str, ...]
    headings_omitted: int

    @classmethod
    def build(
        cls,
        work_dir: Path,
        evidence,
        *,
        max_bytes: int | None = None,
        max_lines: int | None = None,
        source_tools: SourceTools | None = None,
    ) -> ArticleWorkspace:
        byte_limit = PACK_MAX_BYTES if max_bytes is None else max_bytes
        line_limit = PACK_MAX_LINES if max_lines is None else max_lines
        validate_evidence_storable(evidence)
        tools = source_tools or SourceTools(evidence)
        has_tables = any(p.table for p in evidence.passages)
        indents = compute_hanging_indents(tools)
        seen_furniture: set[str] = set()
        page_groups: list[tuple[int, str, int, int, bool]] = []
        for page_num, group in groupby(enumerate(evidence.passages, 1), key=lambda pair: pair[1].page):
            pairs = list(group)
            block_lines = [
                _render_workspace_block(
                    i,
                    p,
                    has_tables=has_tables,
                    is_furniture=p.id in tools.furniture,
                    seen_furniture=seen_furniture,
                    indent_pt=indents.get(p.id),
                )
                for i, p in pairs
            ]
            rendered = "\n".join((f"=== Page {page_num} ===", *block_lines))
            page_bytes = len(rendered.encode("utf-8")) + 1
            page_lines = rendered.count("\n") + 1
            list_items = sum(1 for _i, p in pairs if p.id not in tools.furniture and p.label == "List-item")
            page_groups.append((page_num, rendered, page_bytes, page_lines, list_items >= _LIST_DENSE_THRESHOLD))

        total_bytes = sum(n_bytes for _, _, n_bytes, _, _ in page_groups)
        total_lines = sum(n_lines for _, _, _, n_lines, _ in page_groups)
        multi_file = len(page_groups) > 1 and (total_bytes > byte_limit or total_lines > line_limit)

        file_pages: dict[str, list[int]] = {}
        page_to_file: dict[int, str] = {}
        file_sizes: dict[str, int] = {}
        oversized: list[str] = []
        buf_pages: list[int] = []
        buf_texts: list[str] = []
        buf_bytes = 0
        buf_lines = 0
        buf_is_list_dense: bool | None = None

        def flush() -> None:
            nonlocal buf_pages, buf_texts, buf_bytes, buf_lines, buf_is_list_dense
            if not buf_pages:
                return
            name = f"pages-{buf_pages[0]:03d}-{buf_pages[-1]:03d}.txt"
            content = "\n".join(buf_texts) + "\n"
            (work_dir / name).write_text(content, encoding="utf-8", newline="\n")
            file_pages[name] = list(buf_pages)
            for p_num in buf_pages:
                page_to_file[p_num] = name
            file_sizes[name] = buf_bytes
            if buf_bytes > _PI_READ_MAX_BYTES or buf_lines > _PI_READ_MAX_LINES:
                oversized.append(name)
            buf_pages, buf_texts, buf_bytes, buf_lines, buf_is_list_dense = [], [], 0, 0, None

        for idx, (page_num, text, text_bytes, page_lines, page_is_list_dense) in enumerate(page_groups):
            if buf_pages and (
                buf_bytes + text_bytes > byte_limit
                or buf_lines + page_lines > line_limit
                or (multi_file and buf_is_list_dense is not None and buf_is_list_dense != page_is_list_dense)
            ):
                flush()
            buf_pages.append(page_num)
            buf_texts.append(text)
            buf_bytes += text_bytes
            buf_lines += page_lines
            buf_is_list_dense = page_is_list_dense
            if multi_file and idx == 0:
                flush()
        flush()

        outline, headings_omitted = _build_outline(evidence, file_pages, tools, file_sizes=file_sizes)
        return cls(
            file_pages=file_pages,
            page_to_file=page_to_file,
            outline=outline,
            has_tables=has_tables,
            indents=indents,
            oversized_files=tuple(oversized),
            headings_omitted=headings_omitted,
        )


def pack_workspace(
    work_dir: Path,
    evidence,
    *,
    max_bytes: int | None = None,
    max_lines: int | None = None,
    source_tools: SourceTools | None = None,
) -> dict[str, list[int]]:
    """Pack consecutive-page text files into work_dir and return the file-to-pages map."""
    return ArticleWorkspace.build(
        work_dir, evidence, max_bytes=max_bytes, max_lines=max_lines, source_tools=source_tools
    ).file_pages


def build_document_outline(
    evidence,
    file_pages: dict[str, list[int]],
    source_tools: SourceTools,
    *,
    work_dir: Path | None = None,
) -> list[str]:
    """Build a compact per-file outline of pages, block ranges, heading-to-body spans, and label summaries."""
    outline, _ = _build_outline(evidence, file_pages, source_tools, work_dir=work_dir)
    return outline


def _schema_shape(nodes: list[Node]) -> dict[str, Any]:
    def shape_of(node: Node) -> Any:
        if node.type == "object":
            return {c.name: shape_of(c) for c in node.children or ()}
        if node.type == "array":
            return [node.item_type if node.item_type is not None else {c.name: shape_of(c) for c in node.children or ()}]
        tags = [" | ".join(json.dumps(v, ensure_ascii=False) for v in node.allowed_values) if node.allowed_values is not None else node.type]
        if node.calculation:
            tags.append(f"calculation: {node.calculation}")
        if node.evidence_policy == "derived" and not node.calculation:
            tags.append("derived")
        if node.value_source == "document":
            tags.append("document")
        return f"{tags[0]}{' (' + ', '.join(tags[1:]) + ')' if len(tags) > 1 else ''} | null"

    return {node.name: shape_of(node) for node in nodes if node.value_source != "source-filename"}


def _project_guidance(selection: dict, candidates: list[dict], max_bytes: int) -> list[dict[str, Any]]:
    if not candidates:
        return []
    examples, _, _ = select_guidance(
        selection["schemaTree"],
        candidates,
        lambda text: len(text.encode("utf-8")) <= max_bytes,
    )
    if not examples:
        return []
    nodes_by_id = _nodes_by_id(selection["schemaTree"])
    return [
        {"field": target_node["name"], "value": adapt_value(candidate["node"], target_node, candidate["value"])}
        for candidate in examples
        if (target_node := nodes_by_id.get(candidate["fieldId"])) is not None
    ]


def _has_calculations(nodes: list[Node]) -> bool:
    return any(
        node.calculation is not None or (node.children is not None and _has_calculations(node.children))
        for node in nodes
    )


def build_system_prompt(
    schema: Schema,
    file_pages: dict[str, list[int]],
    guidance_examples: list[dict[str, Any]],
    *,
    has_tables: bool = False,
    outline: list[str] | None = None,
    oversized_files: tuple[str, ...] = (),
    headings_omitted: int = 0,
) -> str:
    extractable = [node for node in schema.nodes if node.value_source != "source-filename"]
    has_calc = _has_calculations(extractable)
    if outline is not None:
        file_section = "Workspace outline:\n" + "\n".join(outline)
    else:
        file_section = "Workspace files:\n" + "\n".join(
            f"- {fname} ({f'page {pages[0]}' if len(pages) == 1 else f'pages {pages[0]}-{pages[-1]}'})"
            for fname, pages in file_pages.items()
        )
    read_guidance = (
        "Always call `read` with `path` only first (`offset`/`limit` are 1-based line numbers, never `@block` IDs; "
        "only pass `offset` if `read` reports truncation on an oversized page)."
        if oversized_files
        else "Always call `read` with `path` only (omit `offset`/`limit` — every packed file fits in one read; `offset`/`limit` are 1-based line numbers, never `@block` IDs)."
    )
    outline_guidance = (
        "Skip prose-only files: headings and document-wide non-furniture body spans `(@A..@B)` are in the outline below. "
        "Save structured section/prose fields (`heading` + `content`/`subsections`) directly from the outline in your first `save` alongside page-1 metadata WITHOUT reading prose-only files; "
        "only `read` the first file and files with dense lists, tables, omitted headings, or inline facts not in the outline."
        if headings_omitted
        else "Skip prose-only files: ALL headings and full document-wide body spans `(@A..@B)` are in the outline below. "
        "Save structured section/prose fields (`heading` + `content`/`subsections`) directly from the outline in your first `save` alongside page-1 metadata WITHOUT reading prose-only files; "
        "only `read` the first file and files with dense lists, tables, or inline facts not in the outline."
    )

    schema_note_lines = schema_notes(extractable, include_undescribed=True)
    shape_json = json.dumps(_schema_shape(extractable), ensure_ascii=False, separators=(",", ":"))

    sections = [
        "Extract Article fields solely from this workspace.\n"
        f"Tools: `read`, `grep`, `save`. {read_guidance}\n"
        f"{outline_guidance}\n\n"
        + file_section,

        "Target schema:\n"
        f"Record: {schema.record_description}\n"
        + ("\n".join(schema_note_lines) + "\n" if schema_note_lines else "")
        + "Shape (omit/null if absent): "
        + shape_json,

        "Value grammar:\n"
        "Pages start with `=== Page P ===`; blocks start with `@N text` (`[Tag]` for non-body labels like `[Title]`/`[SectionHeader]`/`[Table]`; `[+Kpt]` hanging-indented continuation; `@N [furniture]` auto-skipped by ranges).\n"
        "Table rows continue under the same block ID until the next block or page header.\n"
        "For `[Table]` without `cells`, use `@N|exact` for a single value or `@N[a:b]` with both offsets across cells. Displayed spacing may differ from the source.\n"
        "For non-table text, ALWAYS pass `@N` / `@N..M` (or `range` for >10 blocks) directly as `value` (omit `sources`) for any field matching a whole block or multi-block span.\n"
        "ONLY use `{\"value\": \"<exact verbatim substring>\", \"sources\": [\"@N\"]}` (or `@N|first|last` for prose) when extracting a short inline fragment embedded inside a longer paragraph/block (never copy a whole block as a literal, and never pass a whole-paragraph `@N` for a short inline field):\n"
        "- `@N` whole block; `@N..M` range (auto-skips furniture); `@N[a:b]`, `@N[a:]..M`, `@N..M[:b]` code-point slices.\n"
        "- `@N|exact`, `@N|prefix|`, `@N..M||suffix`, `@N..M|first|last` exact boundaries (<=96 chars).\n"
        + (
            "- For blocks listing `cells r0_c0[...]`, select one cell at a time with `@N/r{row}_c{col}` (optional `|exact` or `|first|last` within that cell).\n"
            if has_tables else ""
        )
        + "- `{\"value\": <literal>, \"sources\": [\"@N...\"]}` for normalized/inferred/derived fields (dates, enums, language, summaries) or exact verbatim substrings on `verbatim-string` (must match `@N` verbatim; `@@` escapes `@` on non-verbatim strings only).\n"
        + (
            "- Calculation fields (`calculation`): `{\"left\": <op>, \"right\": <op>}` with `\"@N|...\"` (or `{\"source\": N, \"quote\": \"...\", \"number\": \"...\"}`) at two distinct locations (`difference=left-right`, `ratio=left/right`, `sum=left+right`, `product=left*right`); `null` if uncertain.\n"
            if has_calc else ""
        )
        + "- `null` or omitting a field means unsaved / absent.",
    ]

    if guidance_examples:
        sections.append(
            "Researcher correction examples (patterns only; never supply target facts or anchors):\n"
            + encode(guidance_examples)
        )

    sections.append(
        "Delivery (`save`):\n"
        "Pass `items: [...]`, each with `path` + one of `value` (optional `sources` for literals only), `append` (`[@N...]` or objects, never top-level `sources`), or `range` (`{from, to, field?, joins?, cuts?, exclude?, keepWhole?, number?, numberField?, replace?}`).\n"
        "For any contiguous list of >10 blocks, ALWAYS use `range` (`from`/`to`/`joins`/`cuts`) — NEVER hand-list >10 pointers in `append`. Inspect EVERY block in `[from, to]` for all 3 boundary cases:\n"
        "- (a) Whole-block continuation: `joins: [{\"block\": K}]` when block K continues the previous item (`[+Kpt]` hanging indent or mid-sentence opening) and starts no new item (across a file break, pass `joins: [{\"block\": firstBlock}]` using `last [i]=@N \"...tail\"`).\n"
        "- (b) Partial continuation + new item in one block: `joins: [{\"block\": K, \"through\": \"<end of fragment>\"}]` when block K starts with a trailing URL/DOI/fragment of the previous item and then starts a new item — NEVER bare `{\"block\": K}` and NEVER `cuts` alone.\n"
        "- (c) Two distinct items merged in one block: `cuts: [{\"block\": K, \"before\": \"<exact start of 2nd item>\"}]` when block K starts a new item and contains another item later in the same block; compose with `joins: [{\"block\": K+1}]` if block K+1 continues that 2nd item (never put block K in `joins` when K starts a new item).\n"
        "Omit `number` (or set `number='absent'`) unless entries literally begin with numeric labels like `'1.'` or `'[1]'`; only use `number='prefix'` for numbered entries.\n"
        "Read only needed files one at a time, save immediately after each, and fix any `ERROR`."
    )

    sections.append(
        "Stop rule:\n"
        "Leave absent fields unsaved (never map an unrelated section, re-read saved files, probe filenames/`@id`s, or repeat a grep). Once present schema fields are saved, end immediately with 'Done.' (under 15 words; never summarize or list saved fields) — never peek into prose-only files or grep already-read files to double-check absent optional fields/subfields."
    )
    return "\n\n".join(sections)


def _raw_anchor_pointer(raw_val: Any) -> str | None:
    if isinstance(raw_val, str) and raw_val.startswith("@") and not raw_val.startswith("@@"):
        return raw_val
    if isinstance(raw_val, dict) and isinstance(raw_val.get("sources"), list) and len(raw_val["sources"]) == 1:
        src = raw_val["sources"][0]
        if isinstance(src, str) and src.startswith("@") and not src.startswith("@@"):
            return src
    return None


def _array_tail_summary(
    array_name: str,
    compiled: CompileOutcome,
    raw_record: dict[str, Any] | None,
) -> str:
    compiled_arr = compiled.fields.get(array_name)
    if not isinstance(compiled_arr, list) or not compiled_arr:
        return f"{array_name}: 0 items"
    n = len(compiled_arr)
    last_val = compiled_arr[-1]
    raw_arr = raw_record.get(array_name) if isinstance(raw_record, dict) else None
    last_raw = raw_arr[-1] if isinstance(raw_arr, list) and len(raw_arr) == n else None

    ptr: str | None = None
    tail_text: str | None = None
    if isinstance(last_val, str):
        tail_text = last_val
        ptr = _raw_anchor_pointer(last_raw)
    elif isinstance(last_val, dict):
        if isinstance(last_raw, dict):
            for k, rv in last_raw.items():
                if (cand := _raw_anchor_pointer(rv)) is not None and isinstance(last_val.get(k), str):
                    ptr, tail_text = cand, last_val[k]
                    break
        if tail_text is None:
            tail_text = next((v for v in last_val.values() if isinstance(v, str) and v), None)
    if tail_text is None:
        tail_text = encode(last_val)
    compact_tail = " ".join(tail_text.splitlines())
    if len(compact_tail) > 80:
        compact_tail = "..." + compact_tail[-77:]
    tail_json = json.dumps(compact_tail, ensure_ascii=False)
    if ptr is not None:
        return f"{array_name}: {n} items (last [{n - 1}]={ptr} {tail_json})"
    return f"{array_name}: {n} items (last [{n - 1}]={tail_json})"


def _summarize_saved(
    compiled: CompileOutcome,
    schema: Schema,
    raw_record: dict[str, Any] | None = None,
) -> str:
    filename_ids = {node.id for node in schema.filename_nodes}
    parts: list[str] = []
    for node in schema.nodes:
        if node.id in filename_ids:
            continue
        val = compiled.fields.get(node.name)
        if val is None:
            continue
        if isinstance(val, list):
            parts.append(_array_tail_summary(node.name, compiled, raw_record))
        elif isinstance(val, dict):
            populated = sum(1 for v in val.values() if v is not None)
            parts.append(f"{node.name}={{{populated} fields}}")
        else:
            rendered = encode(val)
            parts.append(f"{node.name}={rendered[:57] + '...' if len(rendered) > 60 else rendered}")
    return "; ".join(parts)


def build_user_message(
    compiled: CompileOutcome,
    schema: Schema,
    *,
    raw_record: dict[str, Any] | None = None,
    pages_opened: list[int] | None = None,
) -> str:
    base = (
        "REQUIRED ORDER: (1) ALWAYS read the first workspace file ONLY (path only) BEFORE any save. "
        "(2) Immediately call save for all schema fields found in it plus any outline-mapped sections BEFORE opening any second file. "
        "(3) Only if another file contains dense lists/tables or target fields not yet found, read one file at a time (path only) "
        "and save immediately after each read (for any contiguous list of >10 blocks, ALWAYS use `range` — NEVER hand-list >10 pointers in `append`). "
        "(4) As soon as all present fields are saved, reply 'Done.' immediately — NEVER do post-save verification reads (like limit=10 peeks), "
        "open prose-only body files post-save, or grep for absent optional fields/subfields in files already read."
    )
    has_saved = any_saved_value(compiled, schema)
    prior_pages = sorted({p for p in (pages_opened or ()) if type(p) is int})
    if not has_saved and not prior_pages:
        return base
    lines = [base]
    if prior_pages:
        lines.append(f"Pages previously opened: {prior_pages}.")
    if has_saved:
        summary = _summarize_saved(compiled, schema, raw_record if raw_record is not None else compiled.raw)
        lines.append(f"Already saved: {summary}.")
    return "\n".join(lines)


def _format_save_reply(
    items: list[Any],
    ok_entries: list[tuple[int, str, tuple[str | int, ...], str]],
    errors: dict[int, tuple[str, str]],
    compiled: CompileOutcome,
    raw_record: dict[str, Any],
    index: SchemaIndex,
) -> str:
    compact = any(mode in ("append", "range") for _, _, _, mode in ok_entries) or len(items) > 6
    if not compact:
        ok_by_idx = {idx: label for idx, label, _, _ in ok_entries}
        return "\n".join(
            f"[{idx}] {ok_by_idx[idx]}: saved"
            if idx in ok_by_idx
            else f"[{idx}] {errors[idx][0]}: ERROR - {errors[idx][1]}"
            for idx in range(len(items))
            if idx in ok_by_idx or idx in errors
        )

    lines: list[str] = []
    touched_arrays: list[str] = []
    other_saved: list[str] = []
    for _idx, label, steps, _mode in ok_entries:
        top_name = str(steps[0])
        top_node = index.nodes_by_name.get((top_name,))
        if top_node is not None and top_node.type == "array":
            if top_name not in touched_arrays:
                touched_arrays.append(top_name)
        else:
            other_saved.append(label)

    for arr_name in touched_arrays:
        lines.append(_array_tail_summary(arr_name, compiled, raw_record))
    if other_saved:
        lines.append(
            "saved: " + ", ".join(other_saved)
            if len(other_saved) <= 6
            else f"saved {len(other_saved)} fields ({', '.join(other_saved[:4])}, ...)"
        )
    for idx in sorted(errors):
        label, err = errors[idx]
        lines.append(f"[{idx}] {label}: ERROR - {err}")
    return "\n".join(lines)


def run_article(lease, evidence, selection, *, run_dir: Path) -> dict | None:
    pin = selection["method"]["pi"]
    if type(pin.get("version")) is not int or pin["version"] != 3 or pin.get("sdk") != "1.7.0":
        raise ValueError("unsupported Pi Article selection")

    schema = Schema.model_validate(selection["schemaTree"])
    compiler = ArticleCompiler(schema, evidence)
    source_incomplete = bool(
        any(p.text.strip() for p in evidence.withheld)
        or evidence.order_issues
        or not any(p.text.strip() for p in evidence.passages)
        or any(p.status != "ok" for p in evidence.passages)
    )
    if source_incomplete:
        raise ValueError("Pi Article requires a complete, readable source in canonical order")

    validate_evidence_storable(evidence)
    source_tools = compiler.source_tools
    total_pages = sorted({p.page for p in evidence.passages})

    latest = lease.call("read_latest_snapshot") or {}
    saved = (
        latest.get("coverage", {}).get("diagnostics", {}).get("piProgress")
        if latest.get("selectionId") == selection["id"]
        else None
    )
    seed_raw = saved.get("state", {}) if isinstance(saved, dict) and isinstance(saved.get("state"), dict) else {}
    prior_pages_opened = sorted({
        p for p in (saved.get("pagesOpened", ()) if isinstance(saved, dict) and isinstance(saved.get("pagesOpened"), list) else ())
        if type(p) is int
    })
    compiled = compiler.restore(seed_raw)
    raw_record: dict[str, Any] = compiled.raw
    published_field_ids: set[str] = {
        v["fieldId"]
        for v in (latest.get("values") or ())
        if v.get("selectionId") == selection["id"]
        and (v.get("modelValue") is not None or v.get("processing") == "saved")
    }
    published_field_ids.update(compiled.record_field_ids | compiled.document_field_ids)
    pages_opened: list[int] = list(prior_pages_opened)
    placer = ValueMarkPlacer(evidence.passages, run_dir / "input.pdf" if run_dir is not None else None)
    session_telemetry: dict[str, Any] | None = None

    def artifact(*, final: bool = False) -> dict[str, Any]:
        if compiled.links:
            placer.place(compiled.links)
        published_field_ids.update(compiled.record_field_ids | compiled.document_field_ids)
        if final:
            fields = compiled.fields
        else:
            produced = compiled.record_field_ids | compiled.document_field_ids | published_field_ids
            fields = {node.name: compiled.fields[node.name] for node in schema.nodes if node.id in produced}
        progress: dict[str, Any] = {
            "runtime": "pi-native-session-v3",
            "attemptId": lease.attempt,
            "sourceName": evidence.source_name,
            "pagesOpened": pages_opened,
            "totalPages": total_pages,
            "state": raw_record,
        }
        if session_telemetry is not None:
            progress["telemetry"] = session_telemetry
        return {
            "strategy": "article",
            "records": [fields],
            "evidence": compiled.links,
            "disagreements": [],
            "unverified": [n.name for n in schema.document_nodes],
            "completeness": {"processing": final},
            "complete": False,
            **({"articleItemSegments": [[list(p), sorted(s)] for p, s in compiled.item_segments.items()]}
               if compiled.item_segments else {}),
            "piProgress": progress,
        }

    def publish(*, final: bool = False) -> dict[str, Any]:
        art = artifact(final=final)
        publish_final(lease, art, final=final)
        return art

    if lease.call("heartbeat") != "RUN":
        publish(final=False)
        return None

    provider, context = lease.state["effective"]["models"]["fields"], pin["contextTokens"]
    max_tokens = min(provider["maxTokens"], max(1, context // 8))
    guidance_candidates = lease.call("read_guidance") or []
    guidance_examples = _project_guidance(selection, guidance_candidates, max(1024, context // 4))

    with TemporaryDirectory(prefix="kei-pi-") as tmp_root_str:
        tmp_root = Path(tmp_root_str)
        work_dir = tmp_root / "work"
        agent_dir = tmp_root / "agent"
        work_dir.mkdir(parents=True, exist_ok=True)
        agent_dir.mkdir(parents=True, exist_ok=True)

        workspace = ArticleWorkspace.build(work_dir, evidence, source_tools=source_tools)
        compiler.indents = workspace.indents
        file_pages = workspace.file_pages

        def update_opened_files(msg: dict[str, Any]) -> bool:
            nonlocal pages_opened
            raw_opened = msg.get("openedFiles") or ()
            session_pages = {p for f in raw_opened if f in file_pages for p in file_pages[f]}
            next_pages = sorted(set(prior_pages_opened) | session_pages)
            changed = next_pages != pages_opened
            pages_opened = next_pages
            return changed

        system_prompt = build_system_prompt(
            schema,
            file_pages,
            guidance_examples,
            has_tables=workspace.has_tables,
            outline=workspace.outline,
            oversized_files=workspace.oversized_files,
            headings_omitted=workspace.headings_omitted,
        )
        user_message = build_user_message(
            compiled,
            schema,
            raw_record=raw_record,
            pages_opened=prior_pages_opened,
        )

        reply: dict[str, Any] = {
            "type": "start",
            "workDir": str(work_dir),
            "agentDir": str(agent_dir),
            "runDir": str(run_dir),
            "pageFiles": list(file_pages),
            "extractionId": str(UUID(lease.extraction)),
            "selectionId": str(UUID(selection["id"])),
            "model": {
                "id": provider["model"],
                "baseUrl": provider["url"].removesuffix("/chat/completions"),
                "maxTokens": max_tokens,
                "contextTokens": context,
            },
            "systemPrompt": system_prompt,
            "userMessage": user_message,
        }

        with worker(work_dir, home_dir=agent_dir) as process:
            while True:
                message = exchange(process, reply)
                kind = message["type"]
                if kind == "done":
                    update_opened_files(message)
                    raw_telemetry = message.get("telemetry")
                    if isinstance(raw_telemetry, dict):
                        require_storable(raw_telemetry)
                        session_telemetry = raw_telemetry
                    stop_reason = message.get("stopReason")
                    if stop_reason == "boundary":
                        publish(final=False)
                        return None
                    if stop_reason in ("stop", "length"):
                        if len(pages_opened) == 0 and not any_saved_value(compiled, schema):
                            raise RuntimeError("Pi stopped without opening any pages or saving any values")
                        return publish(final=True)
                    raise RuntimeError(f"Pi worker stopped with unexpected reason: {stop_reason!r}")

                req_id = message["id"]
                if kind == "boundary":
                    pages_changed = update_opened_files(message)
                    stop = lease.call("heartbeat") != "RUN"
                    if stop and pages_changed:
                        publish(final=False)
                    reply = {"type": "stop" if stop else "continue", "id": req_id}
                elif kind == "tool":
                    if message.get("name") != "save":
                        reply = {
                            "type": "tool_result",
                            "id": req_id,
                            "ok": False,
                            "error": f"unsupported Pi Article tool: {message.get('name')}",
                        }
                        continue
                    if message.get("error"):
                        reply = {
                            "type": "tool_result",
                            "id": req_id,
                            "ok": False,
                            "error": "save tool bridge error",
                        }
                        continue
                    args = message.get("args")
                    if not isinstance(args, dict) or not isinstance(args.get("items"), list) or not args["items"] or not set(args) <= {"items"}:
                        reply = {
                            "type": "tool_result",
                            "id": req_id,
                            "ok": True,
                            "text": "ERROR - save requires exact key 'items' with a non-empty array",
                            "details": {"saved": 0, "failed": 1, "changed": False},
                        }
                        continue
                    if isinstance(message.get("openedFiles"), list):
                        update_opened_files(message)
                    batch = compiler.apply(
                        raw_record,
                        compiled,
                        args["items"],
                        opened_pages=set(pages_opened),
                        page_to_file=workspace.page_to_file,
                    )
                    if batch.changed:
                        raw_record = batch.raw
                        compiled = batch.compiled
                        publish(final=False)
                    reply_text = _format_save_reply(
                        args["items"], batch.ok, batch.errors, compiled, raw_record, compiler.index
                    )
                    reply = {
                        "type": "tool_result",
                        "id": req_id,
                        "ok": True,
                        "text": reply_text,
                        "details": {"saved": len(batch.ok), "failed": len(batch.errors), "changed": batch.changed},
                    }
                else:
                    raise RuntimeError("Pi worker sent an unexpected message")
