"""Application persistence, workspace packing, delivery variants, and stop semantics for Pi v3."""
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace
import json
from pathlib import Path
import shutil
from uuid import uuid4

import pytest

from kei_exp.kie.extract import pi_runtime as runtime, pi_values, value_mark
from kei_exp.kie.extract.durable import field_meaning
from kei_exp.kie.extract.pi_values import ArticleCompiler, compile_record
from kei_exp.kie.extract.retained import publish_final
from kei_exp.kie.extract.schema import Schema
from kei_exp.kie.passages import Passage
from tests.test_extract_stages import evidence, passages
from tests.test_pi_v3_acceptance import _MockOpenAIServer


class Lease:
    def __init__(self, *, schema_nodes=None, passages_list=None):
        self.extraction, self.attempt = str(uuid4()), str(uuid4())
        self.source = evidence(passages_list or passages(["A title"]))
        nodes = schema_nodes or [{"id": "t", "name": "title", "type": "string"}]
        self.selection = {
            "id": str(uuid4()),
            "schemaRevisionId": str(uuid4()),
            "method": {"pi": {"version": 3, "sdk": "1.7.0", "contextTokens": 32768}},
            "schemaTree": {"recordDescription": "Article", "recordScope": "document", "schemaNodes": nodes},
        }
        self.state = {
            "selection": self.selection,
            "generation": 1,
            "source": {"generation": "g1", "contentDigest": "d1", "sourceRevisionId": str(uuid4())},
            "effective": {
                "models": {
                    "fields": {
                        "model": "fixture",
                        "url": "http://127.0.0.1:1/v1/chat/completions",
                        "maxTokens": 8192,
                        "timeout": 1,
                    }
                }
            },
        }
        self.snapshots, self.latest, self.intent, self.calls = {}, None, "RUN", []
        self.guidance = []

    def call(self, operation, *args):
        self.calls.append(operation)
        if operation == "read_latest_snapshot":
            return deepcopy(self.latest)
        if operation == "historical_coverage":
            return {"snapshot": None}
        if operation == "read_guidance":
            return deepcopy(self.guidance)
        if operation == "heartbeat":
            return self.intent
        assert operation == "publish_snapshot"
        identity, selection, values, coverage = args
        if identity not in self.snapshots:
            previous = {v["id"]: v for v in (self.latest or {}).get("values", [])}
            previous.update((v["id"], v) for v in values)
            self.latest = deepcopy({
                "id": identity,
                "selectionId": selection,
                "values": list(previous.values()),
                "coverage": coverage,
            })
            self.snapshots[identity] = self.latest
        return deepcopy(self.snapshots[identity])


def scripted(monkeypatch, frames, replies):
    opened = []

    @contextmanager
    def fake_worker(work_dir, *, home_dir=None):
        opened.append((Path(work_dir), Path(home_dir) if home_dir else None))
        yield object()

    iterator = iter(frames)

    def fake_exchange(_process, reply, **_):
        replies.append(deepcopy(reply))
        frame = next(iterator)
        if callable(frame):
            return frame(reply)
        if isinstance(frame, BaseException):
            raise frame
        return frame

    monkeypatch.setattr(runtime, "worker", fake_worker)
    monkeypatch.setattr(runtime, "exchange", fake_exchange)
    return opened


@pytest.mark.parametrize("bad", [{"version": 1}, {"version": 2}, {"sdk": "1.6.0"}])
def test_retired_or_wrong_sdk_pin_is_refused(tmp_path, bad):
    lease = Lease()
    lease.selection["method"]["pi"].update(bad)
    with pytest.raises(ValueError, match="unsupported Pi Article selection"):
        runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)


def test_ocr_table_rows_keep_one_address_and_count_toward_the_line_limit(tmp_path):
    table, after = passages(["Name\tYear\nα\t1999\nβ\t2000", "Following text"])
    src = evidence([replace(table, label="Table", ocr=True), after, *passages(["Next"], page=2)])
    ws = runtime.ArticleWorkspace.build(tmp_path, src, max_lines=6)
    assert not ws.has_tables  # No native cell addresses for an OCR read.
    assert ws.file_pages == {"pages-001-001.txt": [1], "pages-002-002.txt": [2]}
    assert (tmp_path / "pages-001-001.txt").read_text(encoding="utf-8").splitlines() == [
        "=== Page 1 ===", "@1 [Table] Name\tYear", "α\t1999", "β\t2000", "@2 Following text",
    ]
    assert (tmp_path / "pages-002-002.txt").read_text(encoding="utf-8").endswith("@3 Next\n")


def test_surya_table_layout_uses_rows_from_the_saved_block(digital_pdf, tmp_path):
    from kei_exp.kie.passages import load
    from kei_exp.result import Source, write_result
    from kei_exp.transcription.types import Transcription
    from tests.helpers.synthetic import block, execution, record, three_crops

    html = ('<table border="1">\n<tr>\n<td>Reperto</td>\n<td>Anno</td>\n</tr>\n'
            '<tr>\n<td>Anfora</td>\n<td>1924</td>\n</tr>\n<tr>\n<td>Moneta</td>\n<td>1931</td>\n</tr>\n</table>')
    raw = "\n\nReperto\t\nAnno\t\n\n\n\nAnfora\t\n1924\t\n\n\n\nMoneta\t\n1931"
    job = execution(digital_pdf, tmp_path)
    _, inventory = three_crops()
    gridded = block((0, 0, 100, 100), "<table><tr><td>After</td></tr></table>", "Table")
    gridded["table"] = dict(rows=1, columns=1, producer="docling", cells=[
        dict(cell_id="r0_c0", row=0, column=0, rowspan=1, colspan=1, role="data",
             text="After", start=0, end=5, bbox_pt=None),
    ])
    result = Transcription({}, [
        record(1, blocks=[block((0, 0, 200, 200), html, "Table")], text=raw),
        record(2, blocks=[]), record(3, blocks=[gridded]),
    ])
    write_result(result, job, inventory, Source.of(job), ingest_digest=None, directory=job.result_dir)
    src = load(tmp_path)
    table, after = src.passages
    ws = runtime.ArticleWorkspace.build(tmp_path, src, max_lines=7)
    assert ws.file_pages == {"pages-001-002.txt": [1, 2]}
    body = (tmp_path / "pages-001-002.txt").read_text(encoding="utf-8")
    shown = body.split("@1 [Table] ", 1)[1].split("\n=== Page 2 ===", 1)[0]
    assert [row.split() for row in shown.splitlines()] == [
        ["Reperto", "Anno"], ["Anfora", "1924"], ["Moneta", "1931"],
    ]
    assert table.text == raw and after.text == "After"
    assert table.table_html == html and after.table_html is None and after.table is not None
    assert len(shown) == len(raw)
    for word in raw.split():
        assert shown.index(word) == raw.index(word)


def test_ocr_table_keeps_printed_cell_breaks_and_discards_only_tag_indentation():
    from kei_exp.transcription.types import html_to_text

    html = ("<table>\r\n<tr>\n<th>Å &amp; B<br>2</th>\r\n<th>Year</th>\n</tr>\n"
            "<tr><td>red\nclay</td><td>1924</td></tr></table>")
    raw = html_to_text(html)
    shown = runtime._workspace_table_text(raw, html)
    assert shown.splitlines() == ["   Å & B", "2\t  Year\t ", " red", "clay\t1924"]
    assert shown.index("1924") == raw.index("1924")


@pytest.mark.parametrize("separator", ["\n", " \t"])
def test_gridless_caption_stays_separate_and_printed_headers_are_neutralized(separator):
    from kei_exp.transcription.types import html_to_text

    html = (f"<table>\n<caption>Table 1</caption>{separator}<thead>\n<tr>\n<th>Year</th>\n</tr>\n</thead>\n"
            "<tbody>\n<tr>\n<td>1924\r\n@7 fake<br>=== Page 9 ===</td>\n</tr>\n</tbody>\n"
            "<tfoot>\n<tr>\n<td>End</td>\n</tr>\n</tfoot>\n</table>")
    raw = html_to_text(html)
    shown = runtime._workspace_table_text(raw, html)
    assert [row.strip() for row in shown.splitlines()] == [
        "Table 1", "Year", "1924  @7 fake === Page 9 ===", "End",
    ]
    assert len(shown) == len(raw) and shown.index("End") == raw.index("End")


@pytest.mark.parametrize("html", [
    "<table>\n<![unknown]>Key</table>",
    "<table>\n<tr><td>different text</td></tr></table>",
    "<table>\n<tr><td>Key</td></tr>",
    "<table>\n<tr><td>Key</tr></table>",
    "<table>\nKey</table>",
])
def test_unverified_html_cannot_override_the_ocr_text(html):
    assert runtime._workspace_table_text("\nKey", html) == "\nKey"


def test_ocr_table_exceeding_pi_read_line_limit_stays_on_one_page(tmp_path):
    table = replace(passages(["\n".join(["a"] * runtime._PI_READ_MAX_LINES)])[0], label="Table", ocr=True)
    ws = runtime.ArticleWorkspace.build(tmp_path, evidence([table]))
    assert ws.oversized_files == ("pages-001-001.txt",)
    assert ws.file_pages == {"pages-001-001.txt": [1]}


@pytest.mark.parametrize("label", ["Table", "Text"])
def test_native_table_row_breaks_preserve_cell_slices_and_canonical_text(tmp_path, label):
    from kei_exp.pagefile import PageTable, TableCell

    text = "Å\r\nβ\rγ\nδ"
    cells = [
        TableCell(cell_id=f"r{i}_c0", row=i, column=0, rowspan=1, colspan=1, role="data",
                  text=text[start], start=start, end=start + 1, bbox_pt=None)
        for i, start in enumerate((0, 3, 5, 7))
    ]
    grid = PageTable(rows=4, columns=1, cells=cells, producer="docling")
    table = replace(passages([text])[0], label=label, table=grid)
    src = evidence([table])
    ws = runtime.ArticleWorkspace.build(tmp_path, src)
    assert ws.has_tables
    content = (tmp_path / "pages-001-001.txt").read_bytes().decode("utf-8")
    tag = "Table " if label == "Table" else ""
    assert content == f"=== Page 1 ===\n@1 [{tag}cells r0_c0[0:1] r1_c0[3:4] r2_c0[5:6] r3_c0[7:8]] Å \nβ\nγ\nδ\n"
    rendered = content.split("]] ", 1)[1].removesuffix("\n")
    assert len(rendered) == len(text)
    tools = runtime.SourceTools(src)
    for cell in cells:
        assert rendered[cell.start:cell.end] == cell.text
        assert tools.extract(table.id, cell=cell.cell_id)["raw"] == [cell.text]
    with pytest.raises(ValueError, match="range overlaps a table cell"):
        pi_values.select_pi_pointer(f"@1[0:{len(text)}]", tools)
    assert table.text == text


def test_table_text_cannot_forge_block_or_page_headers(tmp_path):
    table, after = passages(["Key\n@7 fake\r\n=== Page 9 ===\n@handle\nValue", "Next"])
    src = evidence([replace(table, label="Table"), after])
    runtime.pack_workspace(tmp_path, src)
    content = (tmp_path / "pages-001-001.txt").read_text(encoding="utf-8")
    assert content.splitlines() == [
        "=== Page 1 ===", "@1 [Table] Key @7 fake  === Page 9 ===", "@handle", "Value", "@2 Next",
    ]


def test_pack_workspace_packs_pages_up_to_max_bytes_without_splitting_a_page(tmp_path):
    p1 = passages(["Page 1 " + "a" * 5000], page=1)[0]
    p2a, p2b = passages(["Page 2a " + "b" * 2000, "Page 2b " + "c" * 2000], page=2)
    p3 = passages(["Page 3 oversized " + "d" * 12000], page=3)[0]
    p4 = passages(["Page 4 small"], page=4)[0]
    src = evidence([p1, p2a, p2b, p3, p4])
    assert runtime.PACK_MAX_BYTES == 49_152
    assert runtime.PACK_MAX_LINES == 1_800
    # When total > max_bytes, page 1 is isolated in its own file while remaining pages pack up to max_bytes.
    file_pages = runtime.pack_workspace(tmp_path, src, max_bytes=10_240)
    assert file_pages == {
        "pages-001-001.txt": [1],
        "pages-002-002.txt": [2],
        "pages-003-003.txt": [3],
        "pages-004-004.txt": [4],
    }
    p1_text = (tmp_path / "pages-001-001.txt").read_text(encoding="utf-8")
    p2_text = (tmp_path / "pages-002-002.txt").read_text(encoding="utf-8")
    assert "=== Page 1 ===\n@1 Page 1 " in p1_text
    assert "=== Page 2 ===\n@2 Page 2a " in p2_text
    assert "@3 Page 2b " in p2_text
    assert "[Text]" not in p1_text and "[Text]" not in p2_text
    assert "[p1 " not in p1_text and "[p2 " not in p2_text
    assert len((tmp_path / "pages-003-003.txt").read_text(encoding="utf-8").encode("utf-8")) > 10_240

    # After isolating page 1, subsequent pages that fit together still pack into one file.
    pack_dir = tmp_path / "isolate_and_pack"
    pack_dir.mkdir()
    p_iso = evidence([
        passages(["P1 " + "a" * 3000], page=1)[0],
        passages(["P2 " + "b" * 3000], page=2)[0],
        passages(["P3 " + "c" * 3000], page=3)[0],
        passages(["P4 " + "d" * 5000], page=4)[0],
    ])
    assert runtime.pack_workspace(pack_dir, p_iso, max_bytes=10_240) == {
        "pages-001-001.txt": [1],
        "pages-002-003.txt": [2, 3],
        "pages-004-004.txt": [4],
    }

    # Line cap flushes cleanly without splitting a page.
    line_dir = tmp_path / "line_cap"
    line_dir.mkdir()
    p_lines = evidence([
        passages(["L1\nL2\nL3"], page=1)[0],
        passages(["L4\nL5\nL6"], page=2)[0],
        passages(["L7\nL8\nL9"], page=3)[0],
        passages(["L10\nL11\nL12"], page=4)[0],
    ])
    assert runtime.pack_workspace(line_dir, p_lines, max_bytes=49_152, max_lines=9) == {
        "pages-001-001.txt": [1],
        "pages-002-003.txt": [2, 3],
        "pages-004-004.txt": [4],
    }

    # Structural prose-to-list-dense boundary flushes prose packs before list-dense (>=10 List-item) pages and vice versa.
    struct_dir = tmp_path / "structural_flush"
    struct_dir.mkdir()
    struct_items = [
        Passage(id="p1_s0", page=1, index=0, text="Cover " + "a" * 1200, label="Title", bbox_pt=(10, 10, 200, 20), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="Prose " + "b" * 1200, label="Text", bbox_pt=(10, 10, 200, 20), extent="block"),
        Passage(id="p3_s0", page=3, index=0, text="Prose " + "c" * 1200, label="Text", bbox_pt=(10, 10, 200, 20), extent="block"),
    ]
    for page_n in (4, 5):
        for k in range(12):
            struct_items.append(
                Passage(id=f"p{page_n}_s{k}", page=page_n, index=k, text=f"Item {page_n}.{k} " + "x" * 100, label="List-item", bbox_pt=(10, k * 10, 200, k * 10 + 8), extent="block")
            )
    struct_items.append(
        Passage(id="p6_s0", page=6, index=0, text="Appendix prose " + "d" * 1200, label="Text", bbox_pt=(10, 10, 200, 20), extent="block")
    )
    assert runtime.pack_workspace(struct_dir, evidence(struct_items), max_bytes=6_000) == {
        "pages-001-001.txt": [1],
        "pages-002-003.txt": [2, 3],
        "pages-004-005.txt": [4, 5],
        "pages-006-006.txt": [6],
    }

    # Under default 48 KiB packing, all ~21 KB fits in a single file without unnecessary splits.
    default_dir = tmp_path / "default"
    default_dir.mkdir()
    assert runtime.pack_workspace(default_dir, src) == {"pages-001-004.txt": [1, 2, 3, 4]}


def test_build_document_outline_heading_cap_50_and_body_spans(tmp_path):
    from kei_exp.kie.extract.source_tools import SourceTools

    # 12 headings in one file: all 12 must appear with their body spans (never truncated at 8).
    items_12 = []
    for k in range(1, 13):
        items_12.append(Passage(id=f"p1_h{k}", page=1, index=len(items_12), text=f"Section {k}", label="SectionHeader", bbox_pt=(10, k * 20, 200, k * 20 + 10), extent="block"))
        items_12.append(Passage(id=f"p1_b{k}a", page=1, index=len(items_12), text=f"Body {k}a", label="Text", bbox_pt=(10, k * 20 + 10, 200, k * 20 + 15), extent="block"))
        items_12.append(Passage(id=f"p1_b{k}b", page=1, index=len(items_12), text=f"Body {k}b", label="Text", bbox_pt=(10, k * 20 + 15, 200, k * 20 + 19), extent="block"))
    src_12 = evidence(items_12)
    tools_12 = SourceTools(src_12)
    fp_12 = runtime.pack_workspace(tmp_path, src_12, source_tools=tools_12)
    outline_12 = runtime.build_document_outline(src_12, fp_12, tools_12, work_dir=tmp_path)
    assert len(outline_12) == 2
    assert 'Section 1" (@2..@3)' in outline_12[1]
    assert 'Section 12" (@35..@36)' in outline_12[1]
    assert "omitted" not in "\n".join(outline_12)

    # 55 headings: capped generously at MAX_OUTLINE_HEADINGS (50) with an explicit omission note.
    cap_dir = tmp_path / "cap50"
    cap_dir.mkdir()
    items_55 = [
        Passage(id=f"p1_s{k}", page=1, index=k, text=f"Heading {k + 1}", label="SectionHeader", bbox_pt=(10, 10, 200, 20), extent="block")
        for k in range(55)
    ]
    src_55 = evidence(items_55)
    tools_55 = SourceTools(src_55)
    fp_55 = runtime.pack_workspace(cap_dir, src_55, source_tools=tools_55)
    outline_55 = runtime.build_document_outline(src_55, fp_55, tools_55, work_dir=cap_dir)
    assert runtime.MAX_OUTLINE_HEADINGS == 50
    assert '@50 "Heading 50"' in outline_55[1]
    assert '@51 "Heading 51"' not in outline_55[1]
    assert outline_55[-1] == "(+5 more headings omitted; use grep/read to inspect)"

    # Cross-file heading-to-body span: heading in file 1 whose body continues into file 2 gets global (@A..@B) span.
    cross_dir = tmp_path / "cross_file_spans"
    cross_dir.mkdir()
    cross_items = [
        Passage(id="p1_s0", page=1, index=0, text="Cover " + "a" * 3000, label="Title", bbox_pt=(10, 10, 200, 20), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="1. Methods", label="SectionHeader", bbox_pt=(10, 10, 200, 20), extent="block"),
        Passage(id="p2_s1", page=2, index=1, text="Methods part 1 " + "b" * 3000, label="Text", bbox_pt=(10, 30, 200, 50), extent="block"),
        Passage(id="p3_s0", page=3, index=0, text="3", label="PageHeader", bbox_pt=(10, 5, 200, 15), extent="block"),
        Passage(id="p3_s1", page=3, index=1, text="Methods part 2 " + "c" * 3000, label="Text", bbox_pt=(10, 30, 200, 50), extent="block"),
        Passage(id="p3_s2", page=3, index=2, text="2. Results", label="SectionHeader", bbox_pt=(10, 60, 200, 70), extent="block"),
        Passage(id="p3_s3", page=3, index=3, text="Results body", label="Text", bbox_pt=(10, 80, 200, 90), extent="block"),
    ]
    cross_src = evidence(cross_items)
    cross_tools = SourceTools(cross_src)
    cross_fp = runtime.pack_workspace(cross_dir, cross_src, max_bytes=4_000, source_tools=cross_tools)
    assert list(cross_fp) == ["pages-001-001.txt", "pages-002-002.txt", "pages-003-003.txt"]
    cross_outline = runtime.build_document_outline(cross_src, cross_fp, cross_tools, work_dir=cross_dir)
    assert "All 3 workspace files (pages 1..3); no other files exist." in cross_outline[0]
    assert "ALL headings and complete document-wide non-furniture body spans (@A..@B)" in cross_outline[0]
    # Heading @2 on pages-002-002.txt spans across file boundary (skipping furniture @4) to @5 on pages-003-003.txt!
    assert '@2 "1. Methods" (@3..@5)' in cross_outline[2]
    assert '@6 "2. Results" (@7)' in cross_outline[3]


def test_pack_workspace_hanging_indent_furniture_collapse_and_document_outline(tmp_path):
    from kei_exp.kie.extract.source_tools import SourceTools

    items = [
        Passage(id="p1_s0", page=1, index=0, text="Journal Running Header", label="PageHeader", bbox_pt=(37.6, 10.0, 280.0, 20.0), extent="block"),
        Passage(id="p1_s1", page=1, index=1, text="References", label="SectionHeader", bbox_pt=(37.6, 30.0, 140.0, 44.0), extent="block"),
        Passage(id="p1_s2", page=1, index=2, text="Alpha 2020", label="List-item", bbox_pt=(37.6, 50.0, 280.0, 64.0), extent="block"),
        Passage(id="p1_s3", page=1, index=3, text="Beta 2021", label="List-item", bbox_pt=(37.6, 70.0, 280.0, 84.0), extent="block"),
        Passage(id="p1_s4", page=1, index=4, text="continued line.", label="List-item", bbox_pt=(49.6, 86.0, 220.0, 98.0), extent="block"),
        Passage(id="p1_s5", page=1, index=5, text="Gamma 2022", label="List-item", bbox_pt=(306.6, 50.0, 550.0, 64.0), extent="block"),
        Passage(id="p1_s6", page=1, index=6, text="Delta 2023", label="List-item", bbox_pt=(306.6, 70.0, 550.0, 84.0), extent="block"),
        Passage(id="p1_s7", page=1, index=7, text="(accessed 2024).", label="List-item", bbox_pt=(318.6, 86.0, 410.0, 98.0), extent="block"),
        Passage(id="p1_s8", page=1, index=8, text="1", label="PageFooter", bbox_pt=(280.0, 760.0, 290.0, 770.0), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="Journal Running Header", label="PageHeader", bbox_pt=(37.6, 10.0, 280.0, 20.0), extent="block"),
        Passage(id="p2_s1", page=2, index=1, text="Epsilon 2024", label="List-item", bbox_pt=(37.6, 50.0, 280.0, 64.0), extent="block"),
    ]
    src = evidence(items)
    tools = SourceTools(src)
    file_pages = runtime.pack_workspace(tmp_path, src, source_tools=tools)
    content = (tmp_path / "pages-001-002.txt").read_text(encoding="utf-8")
    assert "=== Page 1 ===" in content and "=== Page 2 ===" in content
    # First non-digit furniture keeps text; pure digit footer and repeated header collapse
    assert "@1 [furniture] Journal Running Header" in content
    assert "@9 [furniture]\n" in content
    assert "@10 [furniture]\n" in content
    # Non-body label keeps explicit tag; default List-item omits redundant label; hanging indents keep [+12pt]
    assert "@2 [SectionHeader] References" in content
    assert "@3 Alpha 2020" in content
    assert "@5 [+12pt] continued line." in content
    assert "@8 [+12pt] (accessed 2024)." in content
    assert "[List-item" not in content
    # Page 2 has only 1 block (< 3) so no hanging indent falsely tagged
    assert "@11 Epsilon 2024" in content

    outline = runtime.build_document_outline(src, file_pages, tools, work_dir=tmp_path)
    assert outline[0].startswith("All 1 workspace file (pages 1..2); no other files exist.")
    assert "ALL headings and complete document-wide non-furniture body spans (@A..@B)" in outline[0]
    assert len(outline) == 2
    assert "pages-001-002.txt" in outline[1]
    assert "@1..11" in outline[1]
    assert '@2 "References" (@3..@11)' in outline[1]
    assert "List-item @3..11 (7)" in outline[1]


def test_save_variant_partial_batch_guidance_and_prompt_contract(monkeypatch, tmp_path):
    nodes = [
        {"id": "uuid-title-111", "name": "title", "type": "string"},
        {"id": "uuid-count-222", "name": "count", "type": "integer"},
        {"id": "uuid-file-333", "name": "source_file", "type": "string", "valueSource": "source-filename"},
    ]
    lease = Lease(schema_nodes=nodes, passages_list=passages(["A title and count 42"]))
    lease.guidance = [{
        "id": "rev-1",
        "candidate": {
            "id": "cand-1",
            "fieldId": "uuid-title-111",
            "meaning": field_meaning(nodes[0]),
            "node": nodes[0],
            "value": "Guidance Pattern Title",
            "grounded": False,
        },
    }]
    replies = []

    def check_start_and_save(reply):
        assert reply["type"] == "start"
        assert "delivery" not in reply
        assert reply["pageFiles"] == ["pages-001-001.txt"]
        assert reply["model"] == {
            "id": "fixture",
            "baseUrl": "http://127.0.0.1:1/v1",
            "maxTokens": 4096,
            "contextTokens": 32768,
        }
        assert "timeout" not in reply["model"] and "timeoutMs" not in reply["model"]
        assert "uuid-title-111" not in reply["systemPrompt"]
        assert "uuid-count-222" not in reply["systemPrompt"]
        assert "source_file" not in reply["systemPrompt"]
        assert "Guidance Pattern Title" in reply["systemPrompt"]
        assert "pages-001-001.txt" in reply["systemPrompt"]
        assert len(reply["userMessage"].splitlines()) == 1
        return {
            "type": "tool",
            "id": 1,
            "name": "save",
            "args": {
                "items": [
                    {"path": "title", "value": "@1|A title"},
                    {"path": "count", "value": "not-an-integer"},
                ]
            },
        }

    def after_partial_save(reply):
        assert reply["type"] == "tool_result" and reply["id"] == 1 and reply["ok"] is True
        assert reply["details"] == {"saved": 1, "failed": 1, "changed": True}
        assert "[0] title: saved" in reply["text"]
        assert "[1] count: ERROR" in reply["text"]
        # Valid item was persisted before returning tool_result!
        assert lease.latest is not None
        assert "finalizedAttempt" not in lease.latest["coverage"]
        saved_vals = {v["fieldId"]: v for v in lease.latest["values"]}
        assert saved_vals["uuid-title-111"]["modelValue"] == "A title"
        assert lease.latest["coverage"]["diagnostics"]["piProgress"]["state"] == {"title": "@1|A title"}
        return {"type": "boundary", "id": 2, "openedFiles": ["pages-001-001.txt", "ignored.txt"], "turnIndex": 0}

    def after_boundary(reply):
        assert reply == {"type": "continue", "id": 2}
        return {"type": "done", "stopReason": "stop", "openedFiles": ["pages-001-001.txt", "ignored.txt"]}

    opened = scripted(monkeypatch, [check_start_and_save, after_partial_save, after_boundary], replies)
    result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    work_dir, agent_dir = opened[0]
    assert not work_dir.parent.exists()  # TemporaryDirectory cleaned up
    assert agent_dir.name == "agent" and work_dir.name == "work"
    assert result["records"] == [{"title": "A title", "count": None, "source_file": lease.source.source_name}]
    assert result["completeness"]["processing"] is True
    progress = result["piProgress"]
    assert "delivery" not in progress
    assert progress["pagesOpened"] == [1]
    assert progress["totalPages"] == [1]


def test_save_variant_pause_and_resume_seeding(monkeypatch, tmp_path):
    nodes = [
        {"id": "t", "name": "title", "type": "string"},
        {"id": "c", "name": "count", "type": "integer"},
        {"id": "d", "name": "delta", "type": "integer", "evidencePolicy": "derived", "calculation": "difference"},
        {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
        {"id": "fn", "name": "fname", "type": "string", "valueSource": "source-filename"},
    ]
    lease = Lease(schema_nodes=nodes, passages_list=passages(["Title One 25 20 clay"]))
    replies = []

    def on_start(reply):
        return {
            "type": "tool",
            "id": 1,
            "name": "save",
            "args": {
                "items": [
                    {"path": "title", "value": "@1|Title One"},
                    {"path": "count", "value": 10},
                    {"path": "delta", "value": {"left": "@1|25", "right": "@1|20"}},
                    {"path": "tags[0]", "value": "clay"},
                ]
            },
        }

    def on_save_1(reply):
        assert reply["type"] == "tool_result" and reply["ok"] is True
        assert reply["details"] == {"saved": 4, "failed": 0, "changed": True}
        lease.intent = "PAUSE"
        return {"type": "boundary", "id": 2, "openedFiles": ["pages-001-001.txt"], "turnIndex": 0}

    def on_boundary_1(reply):
        assert reply == {"type": "stop", "id": 2}
        return {"type": "done", "stopReason": "boundary", "openedFiles": ["pages-001-001.txt"]}

    scripted(monkeypatch, [on_start, on_save_1, on_boundary_1], replies)
    paused = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert paused is None
    paused_progress = lease.latest["coverage"]["diagnostics"]["piProgress"]
    assert paused_progress["state"] == {
        "title": "@1|Title One",
        "count": 10,
        "delta": {"left": "@1|25", "right": "@1|20"},
        "tags": ["clay"],
    }

    lease.intent = "RUN"
    lease.attempt = str(uuid4())
    replies2 = []

    def on_resume_start(reply):
        assert "Already saved:" in reply["userMessage"]
        return {
            "type": "tool",
            "id": 1,
            "name": "save",
            "args": {"items": [{"path": "count", "value": None}]},
        }

    def on_resume_save(reply):
        assert reply["type"] == "tool_result" and reply["ok"] is True
        return {"type": "done", "stopReason": "stop", "openedFiles": []}

    scripted(monkeypatch, [on_resume_start, on_resume_save], replies2)
    final_res = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert final_res["records"] == [{"title": "Title One", "count": None, "delta": 5, "tags": ["clay"], "fname": lease.source.source_name}]
    assert final_res["completeness"]["processing"] is True


def test_zero_pages_zero_saved_fails_even_with_source_filename(monkeypatch, tmp_path):
    nodes = [
        {"id": "t", "name": "title", "type": "string"},
        {"id": "fn", "name": "fname", "type": "string", "valueSource": "source-filename"},
    ]
    lease = Lease(schema_nodes=nodes)
    replies = []
    scripted(monkeypatch, [lambda _r: {"type": "done", "stopReason": "stop", "openedFiles": ["ignored.txt"]}], replies)
    with pytest.raises(RuntimeError, match="without opening any pages or saving any values"):
        runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert lease.latest is None


def test_opening_at_least_one_page_with_no_saved_values_completes_as_absent(monkeypatch, tmp_path):
    lease = Lease()
    replies = []
    scripted(monkeypatch, [lambda _r: {"type": "done", "stopReason": "stop", "openedFiles": ["pages-001-001.txt"]}], replies)
    result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert result["records"] == [{"title": None}]
    assert result["completeness"]["processing"] is True
    assert lease.latest["values"][0]["processing"] == "absent"


def test_boundary_stop_before_worker_publishes_and_returns_none(tmp_path):
    lease = Lease()
    lease.intent = "PAUSE"
    assert runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path) is None
    assert lease.latest is not None and "finalizedAttempt" not in lease.latest["coverage"]


def test_mid_run_publish_saves_record_and_document_fields_atomically_without_finalizing():
    lease = Lease(schema_nodes=[
        {"id": "t", "name": "title", "type": "string"},
        {"id": "u", "name": "unproduced", "type": "string"},
        {"id": "d", "name": "documentTitle", "type": "string", "valueSource": "document"},
    ])
    schema = Schema.model_validate(lease.selection["schemaTree"])
    from kei_exp.kie.extract.pi_values import compile_record
    compiled = compile_record({"title": "A", "documentTitle": "B"}, schema, lease.source)
    produced = compiled.record_field_ids | compiled.document_field_ids
    partial_fields = {n.name: compiled.fields[n.name] for n in schema.nodes if n.id in produced}
    progress = {"runtime": "pi-native-session-v3", "attemptId": lease.attempt,
                "sourceName": lease.source.source_name,
                "pagesOpened": [1], "totalPages": [1], "state": compiled.raw}
    publish_final(lease, {"strategy": "article", "records": [partial_fields], "evidence": compiled.links,
                          "disagreements": [], "completeness": {"processing": False}, "piProgress": progress},
                  final=False)
    assert "finalizedAttempt" not in lease.latest["coverage"]
    assert lease.latest["coverage"]["completedDocumentFields"] == {}
    assert lease.latest["coverage"]["incomplete"] is True
    assert {v["fieldId"]: (v["modelValue"], v["processing"], v["grounding"]) for v in lease.latest["values"]} == {
        "t": ("A", "saved", "provisional"),
        "d": ("B", "saved", "provisional"),
    }


def test_build_system_prompt_matches_r3_delivery_instructions():
    schema = Schema.model_validate({
        "recordDescription": "Article",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "t", "name": "title", "type": "string"},
            {"id": "refs", "name": "references", "type": "array", "itemType": "string"},
        ],
    })
    prompt = runtime.build_system_prompt(
        schema,
        {"pages-001-002.txt": [1, 2]},
        [],
        has_tables=True,
        outline=[
            "All 1 workspace file (pages 1..2) are listed below; no other files exist.",
            "- pages-001-002.txt (p1-2, @1..10, 4 KB) | blocks: Text @1..10 (10)",
        ],
    )
    assert "Workspace outline:" in prompt
    assert "All 1 workspace file (pages 1..2) are listed below; no other files exist." in prompt
    assert "call `read` with `path` only" in prompt
    assert "1-based line numbers, never `@block` IDs" in prompt
    assert "Skip prose-only files:" in prompt
    assert "WITHOUT reading prose-only files" in prompt
    assert "Delivery (`save`):" in prompt
    assert "`append`" in prompt and "`range`" in prompt
    assert "For any contiguous list of >10 blocks, ALWAYS use `range`" in prompt
    assert "NEVER hand-list >10 pointers in `append`" in prompt
    assert "Inspect EVERY block in `[from, to]` for all 3 boundary cases:" in prompt
    assert "(a) Whole-block continuation:" in prompt
    assert "(b) Partial continuation + new item in one block:" in prompt
    assert "(c) Two distinct items merged in one block:" in prompt
    assert "NEVER bare `{\"block\": K}` and NEVER `cuts` alone" in prompt
    assert "Omit `number` (or set `number='absent'`) unless entries literally begin with numeric labels" in prompt
    assert "or update `array[i]`" not in prompt
    assert "hanging-indented" in prompt and "[+Kpt]" in prompt
    assert "Value grammar:" in prompt
    assert "Table rows continue under the same block ID" in prompt
    assert "without `cells`, use `@N|exact` for a single value or `@N[a:b]` with both offsets" in prompt
    assert "select one cell at a time with `@N/r{row}_c{col}`" in prompt
    assert "`@N/r{row}_c{col}`" in prompt
    assert "never pass a whole-paragraph `@N` for a short inline field" in prompt
    assert "`@N..M||suffix`" in prompt and "`@N[a:b]`" in prompt
    assert "Calculation fields" not in prompt
    assert "`null` or omitting a field means unsaved / absent." in prompt
    assert "re-read saved files" in prompt
    assert "end immediately with 'Done.'" in prompt and "never peek into prose-only files" in prompt

    calc_schema = Schema.model_validate({
        "recordDescription": "Article",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "d", "name": "delta", "type": "integer", "evidencePolicy": "derived", "calculation": "difference"},
        ],
    })
    calc_prompt = runtime.build_system_prompt(calc_schema, {"pages-001-001.txt": [1]}, [])
    assert "Calculation fields" in calc_prompt

    from kei_exp.kie.extract.pi_values import compile_record
    empty_compiled = compile_record({}, schema, evidence(passages(["Sample text"])))
    initial_user_msg = runtime.build_user_message(empty_compiled, schema)
    assert "REQUIRED ORDER: (1) ALWAYS read the first workspace file ONLY (path only) BEFORE any save." in initial_user_msg
    assert "BEFORE opening any second file." in initial_user_msg
    assert "ALWAYS use `range` — NEVER hand-list >10 pointers in `append`" in initial_user_msg
    assert "NEVER do post-save verification reads (like limit=10 peeks)" in initial_user_msg


def test_batch_save_append_range_single_compile_place_links_cache_and_telemetry(monkeypatch, tmp_path):
    nodes = [
        {"id": "t", "name": "title", "type": "verbatim-string"},
        {
            "id": "refs",
            "name": "references",
            "type": "array",
            "children": [{"id": "cit", "name": "citation", "type": "string"}],
        },
        {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
    ]
    p_list = [
        Passage(id="p1_s0", page=1, index=0, text="Article Title", label="Title", bbox_pt=(10, 10, 200, 24), extent="block"),
        Passage(id="p1_s1", page=1, index=1, text="Ref 1 alpha", label="List-item", bbox_pt=(10, 30, 200, 44), extent="block"),
        Passage(id="p1_s2", page=1, index=2, text="Ref 2 Field Notes", label="List-item", bbox_pt=(10, 50, 200, 64), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="Continued survey. 2024.", label="List-item", bbox_pt=(22, 10, 200, 24), extent="block"),
        Passage(id="p2_s1", page=2, index=1, text="Ref 3 gamma", label="List-item", bbox_pt=(10, 30, 200, 44), extent="block"),
    ]
    lease = Lease(schema_nodes=nodes, passages_list=p_list)

    compile_calls = 0
    real_compile = pi_values.compile_record

    def counting_compile(*args, **kwargs):
        nonlocal compile_calls
        compile_calls += 1
        return real_compile(*args, **kwargs)

    placed_batches: list[list[tuple]] = []

    def fake_place_links(links, _passages, _pdf):
        placed_batches.append([value_mark._placement_key(link) for link in links])
        for link in links:
            link["value_boxes_pt"] = [[1.0, 2.0, 3.0, 4.0]]

    monkeypatch.setattr(pi_values, "compile_record", counting_compile)
    monkeypatch.setattr(value_mark, "place_links", fake_place_links)

    replies = []
    telemetry_payload = {
        "tokens": {"input": 500, "output": 40, "cacheRead": 100, "cacheWrite": 0, "total": 640},
        "assistantMessages": 3,
        "toolCalls": 2,
        "compactions": 0,
        "retries": 1,
    }

    def on_start(_reply):
        # Simulate opening pages-001-002.txt before saving ranges
        return {"type": "boundary", "id": 0, "openedFiles": ["pages-001-002.txt"], "turnIndex": 0}

    def on_opened(reply):
        assert reply == {"type": "continue", "id": 0}
        # Reset after initial seed compile
        nonlocal compile_calls
        compile_calls = 0
        return {
            "type": "tool",
            "id": 1,
            "name": "save",
            "args": {
                "items": [
                    {"path": "title", "value": "@1"},
                    {"path": "references", "range": {"from": 2, "to": 3}},
                    {"path": "tags", "append": ["@1|Article", "@5|gamma"]},
                ]
            },
        }

    def on_save_1(reply):
        # Entire multi-item batch (value + range + append) compiled ONCE!
        assert compile_calls == 1
        assert reply["ok"] is True
        assert reply["details"] == {"saved": 3, "failed": 0, "changed": True}
        assert 'references: 2 items (last [1]=@3 "Ref 2 Field Notes")' in reply["text"]
        assert 'tags: 2 items (last [1]=@5|gamma "gamma")' in reply["text"]
        assert "saved: title" in reply["text"]
        # First publish placed all 5 links
        assert len(placed_batches) == 1 and len(placed_batches[0]) == 5
        return {
            "type": "tool",
            "id": 2,
            "name": "save",
            "args": {
                "items": [
                    {"path": "references", "range": {"from": 4, "to": 5, "joins": [{"block": 4}]}},
                ]
            },
        }

    def on_save_2(reply):
        assert compile_calls == 2
        assert reply["ok"] is True
        assert 'references: 3 items (last [2]=@5 "Ref 3 gamma")' in reply["text"]
        # Second publish ONLY re-placed the 2 new/amended links (@3..4 and @5); unchanged 4 links hit cache!
        assert len(placed_batches) == 2 and len(placed_batches[1]) == 2
        return {
            "type": "done",
            "stopReason": "stop",
            "openedFiles": ["pages-001-002.txt"],
            "telemetry": telemetry_payload,
        }

    scripted(monkeypatch, [on_start, on_opened, on_save_1, on_save_2], replies)
    result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    # Final publish hit cache for ALL links -> no 3rd place_links call!
    assert len(placed_batches) == 2
    assert result["records"][0]["references"] == [
        {"citation": "Ref 1 alpha"},
        {"citation": "Ref 2 Field Notes Continued survey. 2024."},
        {"citation": "Ref 3 gamma"},
    ]
    assert result["piProgress"]["telemetry"] == telemetry_payload
    assert lease.latest["coverage"]["diagnostics"]["piProgress"]["telemetry"] == telemetry_payload

    # Resume user_message includes prior pagesOpened and saved array tail anchor
    resume_msg = runtime.build_user_message(
        real_compile(result["piProgress"]["state"], Schema.model_validate(lease.selection["schemaTree"]), lease.source),
        Schema.model_validate(lease.selection["schemaTree"]),
        raw_record=result["piProgress"]["state"],
        pages_opened=[1, 2],
    )
    assert "Pages previously opened: [1, 2]." in resume_msg
    assert 'references: 3 items (last [2]=@5 "Ref 3 gamma")' in resume_msg


def test_apply_save_batch_malformed_append_followed_by_range_join_reports_clean_error():
    s = Schema.model_validate({
        "recordDescription": "Article",
        "recordScope": "document",
        "schemaNodes": [
            {
                "id": "refs",
                "name": "references",
                "type": "array",
                "children": [{"id": "cit", "name": "citation", "type": "string"}],
            },
        ],
    })
    src = evidence(passages(["First item", "Second line", "Third item"]))
    compiler = ArticleCompiler(s, src)
    initial = compiler.restore({})

    batch = compiler.apply(
        {},
        initial,
        [
            {"path": "references", "append": ["@1"]},
            {"path": "references", "range": {"from": 2, "to": 3, "joins": [{"block": 2}]}},
        ],
    )
    assert batch.raw == {}
    assert batch.ok == []
    assert batch.changed is False
    assert set(batch.errors) == {0, 1}
    assert "expected an object" in batch.errors[0][1]
    assert "no preceding saved item" in batch.errors[1][1] or "not a @pointer" in batch.errors[1][1]


def test_stage_save_item_treats_empty_sources_as_omitted_on_pointers_containers_and_append():
    s = Schema.model_validate({
        "recordDescription": "Article",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "t", "name": "title", "type": "verbatim-string"},
            {"id": "n", "name": "note", "type": "string"},
            {"id": "kw", "name": "keywords", "type": "array", "itemType": "string"},
            {"id": "au", "name": "authors", "type": "array", "itemType": "string"},
        ],
    })
    src = evidence(passages(["Title One", "Alpha", "Beta"]))
    compiler = ArticleCompiler(s, src)
    initial = compiler.restore({})

    batch = compiler.apply(
        {},
        initial,
        [
            {"path": "title", "value": "@1", "sources": []},
            {"path": "authors", "value": ["@2"], "sources": []},
            {"path": "keywords", "append": ["@2", "@3"], "sources": []},
            {"path": "note", "value": "plain literal", "sources": []},
            {"path": "keywords", "append": ["@3"], "sources": ["@3"]},
        ],
    )
    assert [idx for idx, *_ in batch.ok] == [0, 1, 2]
    assert set(batch.errors) == {3, 4}
    assert batch.changed is True
    assert batch.compiled.fields["title"] == "Title One"
    assert batch.compiled.fields["authors"] == ["Alpha"]
    assert batch.compiled.fields["keywords"] == ["Alpha", "Beta"]
    assert batch.raw == {"title": "@1", "authors": ["@2"], "keywords": ["@2", "@3"]}


def test_apply_save_batch_verbatim_string_exact_substring_scalar_and_append():
    s = Schema.model_validate({
        "recordDescription": "Report",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "y", "name": "year", "type": "verbatim-string"},
            {"id": "p", "name": "periods", "type": "array", "itemType": "verbatim-string"},
        ],
    })
    src = evidence(passages(["Excavated in 2013 during Bronze Age survey.", "Iron Age"]))
    compiler = ArticleCompiler(s, src)
    initial = compiler.restore({})

    batch = compiler.apply(
        {},
        initial,
        [
            {"path": "year", "value": "2013", "sources": ["@1"]},
            {"path": "periods", "append": [{"value": "Bronze Age", "sources": ["@1"]}, "@2"]},
        ],
    )
    assert not batch.errors
    assert batch.changed is True
    assert [idx for idx, *_ in batch.ok] == [0, 1]
    assert batch.compiled.fields == {"year": "2013", "periods": ["Bronze Age", "Iron Age"]}
    links_by_path = {tuple(lnk["path"]): lnk for lnk in batch.compiled.links}
    assert links_by_path[("records", 0, "year")]["verbatim"] is True
    assert links_by_path[("records", 0, "year")]["location"]["spans"] == [
        {"segment": src.passages[0].id, "start": 13, "end": 17}
    ]
    assert links_by_path[("records", 0, "periods", 0)]["verbatim"] is True
    assert links_by_path[("records", 0, "periods", 0)]["location"]["spans"] == [
        {"segment": src.passages[0].id, "start": 25, "end": 35}
    ]
    assert links_by_path[("records", 0, "periods", 1)]["location"]["spans"] == [
        {"segment": src.passages[1].id, "start": 0, "end": 8}
    ]


def test_gridless_save_uses_original_offsets_across_cells():
    raw = "\n\nCup\t\n1987\t\n\n\n\nAmphora\t\n2001"
    table = replace(passages([raw])[0], label="Table", ocr=True)
    schema = Schema.model_validate({
        "recordDescription": "Article",
        "recordScope": "document",
        "schemaNodes": [{"id": "r", "name": "row", "type": "verbatim-string"}],
    })
    compiler = ArticleCompiler(schema, evidence([table]))
    start, end = raw.index("Amphora"), len(raw)
    item = {"path": "row", "value": f"@1[{start}:{end}]"}
    saved = compiler.apply({}, compiler.restore({}), [item])
    assert not saved.errors
    assert saved.compiled.fields == {"row": "Amphora\t\n2001"}
    link, = saved.compiled.links
    assert link["location"]["spans"] == [{"segment": table.id, "start": start, "end": end}]

    for invalid in (
        {"path": "row", "value": "Amphora\t 2001", "sources": ["@1"]},
        {"path": "row", "value": "@1|Amphora|2001"},
    ):
        rejected = compiler.apply({}, compiler.restore({}), [invalid])
        assert 0 in rejected.errors and not rejected.changed


@pytest.mark.slow
@pytest.mark.parametrize("indented", [False, True])
def test_pi_read_and_save_from_a_later_ocr_table_row(tmp_path, indented):
    if shutil.which("node") is None:
        pytest.skip("node binary is required for the Pi session")

    text = "Object\tYear\nCup\t1987\nAmphora\t2001"
    html = None
    if indented:
        html = ("<table>\n<tr>\n<th>Object</th>\n<th>Year</th>\n</tr>\n"
                "<tr>\n<td>Cup</td>\n<td>1987</td>\n</tr>\n<tr>\n<td>Amphora</td>\n<td>2001</td>\n</tr>\n</table>")
        text = "\n\nObject\t\nYear\t\n\n\n\nCup\t\n1987\t\n\n\n\nAmphora\t\n2001"
    table = replace(passages([text])[0], label="Table", ocr=True, table_html=html)
    turns = [
        {"tool_calls": [{"id": "read_rows", "name": "read", "arguments": {"path": "pages-001-001.txt"}}]},
        {"tool_calls": [{"id": "save_year", "name": "save",
                         "arguments": {"items": [{"path": "year", "value": "@1|2001"}]}}]},
        {"text": "Done."},
    ]
    if shutil.which("rg"):
        turns.insert(1, {"tool_calls": [{"id": "find_row", "name": "grep", "arguments": {"pattern": "Amphora"}}]})
    with _MockOpenAIServer(lambda turn, _body: turns[turn]) as server:
        lease = Lease(schema_nodes=[{"id": "year", "name": "year", "type": "integer"}], passages_list=[table])
        lease.state["effective"]["models"]["fields"]["url"] = f"{server.base_url}/chat/completions"
        result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)

    read, = [m["content"] for m in server.requests[1]["messages"] if m["role"] == "tool"]
    shown = "  Object\t Year\t \n  Cup\t 1987\t \n  Amphora\t 2001" if indented else text
    assert f"@1 [Table] {shown}" in read
    if shutil.which("rg"):
        grep = [m["content"] for m in server.requests[2]["messages"] if m["role"] == "tool"][-1]
        assert "pages-001-001.txt:4:" in grep and shown.splitlines()[-1].strip() in grep and "1987" not in grep
    assert result["records"][0]["year"] == 2001
    producer = lease.latest["values"][0]["evidence"][0]["producer"]
    assert producer["segment"] == table.id
    assert producer["location"]["raw"] == "2001"
    span, = producer["location"]["spans"]
    assert (span["segment"], span["start"], span["end"]) == (table.id, text.index("2001"), len(text))


@pytest.mark.slow
def test_real_subprocess_partial_save_repair_and_cross_page_snapshot(monkeypatch, tmp_path):
    if shutil.which("node") is None:
        pytest.skip("node binary is required for real session.ts subprocess integration test")

    monkeypatch.setattr(runtime, "PACK_MAX_BYTES", 24_576)
    multi_passages = [
        Passage(id="p1_s0", page=1, index=0, text="Title: Alpine Flora. " + "A" * 18_000, label="Text", bbox_pt=(0, 0, 100, 10), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="Journal: Botanical Gazette. Count: 42. " + "B" * 18_000, label="Text", bbox_pt=(0, 0, 100, 10), extent="block"),
        Passage(id="p3_s0", page=3, index=0, text="Ref1: Rossi 2020. " + "C" * 18_000 + " Cross-part A", label="Text", bbox_pt=(0, 0, 100, 10), extent="block"),
        Passage(id="p4_s0", page=4, index=0, text="Cross-part B. Ref3: Biome 2022. " + "D" * 18_000, label="Text", bbox_pt=(0, 0, 100, 10), extent="block"),
    ]
    nodes = [
        {"id": "uuid-title", "name": "title", "type": "string"},
        {"id": "uuid-journal", "name": "journal", "type": "string"},
        {"id": "uuid-count", "name": "count", "type": "integer"},
        {"id": "uuid-refs", "name": "references", "type": "array", "itemType": "string"},
    ]
    scripted_turns = [
        {
            "tool_calls": [
                {"id": "r1", "name": "read", "arguments": {"path": "pages-001-001.txt"}},
                {"id": "s1", "name": "save", "arguments": {"items": [{"path": "title", "value": "@1|Alpine Flora"}, {"path": "count", "value": "not-an-integer"}]}},
            ],
        },
        {
            "tool_calls": [
                {"id": "r2", "name": "read", "arguments": {"path": "pages-002-002.txt"}},
                {"id": "r3", "name": "read", "arguments": {"path": "pages-003-003.txt"}},
                {"id": "r4", "name": "read", "arguments": {"path": "pages-004-004.txt"}},
            ],
        },
        {"tool_calls": [{"id": "s2", "name": "save", "arguments": {"items": [{"path": "journal", "value": "@2|Botanical Gazette"}]}}]},
        {
            "tool_calls": [
                {
                    "id": "s3",
                    "name": "save",
                    "arguments": {
                        "items": [
                            {"path": "count", "value": "@2|42"},
                            {"path": "references[0]", "value": "@3|Ref1: Rossi 2020"},
                            {"path": "references[1]", "value": "@3..4|Cross-part A|Cross-part B"},
                            {"path": "references[2]", "value": "@4|Ref3: Biome 2022"},
                        ]
                    },
                }
            ],
        },
        {"text": "All extracted."},
    ]

    with _MockOpenAIServer(lambda turn, _body: scripted_turns[turn]) as server:
        lease = Lease(schema_nodes=nodes, passages_list=multi_passages)
        lease.state["effective"]["models"]["fields"]["url"] = f"{server.base_url}/chat/completions"
        result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)

    assert len(server.requests) == 5
    assert "observationMasking" not in result["piProgress"]
    assert lease.latest is not None
    final_progress = lease.latest["coverage"]["diagnostics"]["piProgress"]
    assert "observationMasking" not in final_progress
    assert final_progress["pagesOpened"] == [1, 2, 3, 4]

    values_by_field = {v["fieldId"]: v for v in lease.latest["values"]}
    assert set(values_by_field) == {"uuid-title", "uuid-journal", "uuid-count", "uuid-refs"}
    assert values_by_field["uuid-title"]["modelValue"] == "Alpine Flora"
    assert values_by_field["uuid-journal"]["modelValue"] == "Botanical Gazette"
    assert values_by_field["uuid-count"]["modelValue"] == 42
    refs_val = values_by_field["uuid-refs"]
    assert refs_val["modelValue"] == ["Ref1: Rossi 2020", "Cross-part A Cross-part B", "Ref3: Biome 2022"]
    ref_evidence_by_idx = {tuple(ev["producer"]["path"]): ev for ev in refs_val["evidence"]}
    cross_ev = ref_evidence_by_idx[("records", 0, "references", 1)]
    assert cross_ev["producer"]["verbatim"] is True
    assert cross_ev["producer"]["location"]["raw"] == "Cross-part A\nCross-part B"
    assert [span["segment"] for span in cross_ev["producer"]["location"]["spans"]] == ["p3_s0", "p4_s0"]


def test_resume_preserves_legacy_unanchored_verbatim_checkpoint_and_pages_opened_on_immediate_pause(
    monkeypatch, tmp_path
):
    nodes = [
        {"id": "v", "name": "quoted_note", "type": "verbatim-string"},
        {"id": "t", "name": "title", "type": "string"},
    ]
    lease = Lease(schema_nodes=nodes, passages_list=passages(["Article Title", "Body text"]))
    # Seed a pinned-HEAD v3 checkpoint containing an unanchored quoted verbatim-string and prior pagesOpened
    lease.latest = {
        "selectionId": lease.selection["id"],
        "values": [{"id": "val-v", "selectionId": lease.selection["id"], "fieldId": "v", "modelValue": "Legacy unanchored", "processing": "saved"}],
        "coverage": {
            "diagnostics": {
                "piProgress": {
                    "runtime": "pi-native-session-v3",
                    "pagesOpened": [1, 2],
                    "state": {"quoted_note": "Legacy unanchored"},
                }
            }
        },
    }

    # Immediate Pause BEFORE Pi starts must preserve both the accepted legacy value and prior pagesOpened
    lease.intent = "PAUSE"
    assert runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path) is None
    paused_vals = {v["fieldId"]: v["modelValue"] for v in lease.latest["values"]}
    assert paused_vals["v"] == "Legacy unanchored"
    paused_progress = lease.latest["coverage"]["diagnostics"]["piProgress"]
    assert paused_progress["state"] == {"quoted_note": "Legacy unanchored"}
    assert paused_progress["pagesOpened"] == [1, 2]

    # Resuming and saving an unrelated field keeps legacy quoted_note intact, while writing a NEW unanchored value is rejected
    lease.intent = "RUN"
    replies = []

    def on_start(_reply):
        return {
            "type": "tool",
            "id": 1,
            "name": "save",
            "args": {
                "items": [
                    {"path": "title", "value": "@1"},
                    {"path": "quoted_note", "value": "New unanchored literal"},
                ]
            },
        }

    def on_save(reply):
        assert reply["ok"] is True
        assert reply["details"] == {"saved": 1, "failed": 1, "changed": True}
        assert "ERROR" in reply["text"] and "quoted_note" in reply["text"]
        return {"type": "done", "stopReason": "stop", "openedFiles": ["pages-001-001.txt"]}

    scripted(monkeypatch, [on_start, on_save], replies)
    result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert result["records"][0] == {"quoted_note": "Legacy unanchored", "title": "Article Title"}
    assert result["piProgress"]["pagesOpened"] == [1, 2]

    # Non-replacing range on an array preserves restored legacy unanchored verbatim-string items while replace/rewrite enforces grounding
    arr_schema = Schema.model_validate({
        "recordDescription": "Article",
        "recordScope": "document",
        "schemaNodes": [{"id": "refs", "name": "refs", "type": "array", "itemType": "verbatim-string"}],
    })
    arr_src = evidence(passages(["First ref", "Second ref", "Third ref"]))
    arr_compiler = ArticleCompiler(arr_schema, arr_src)
    arr_restored = arr_compiler.restore({"refs": ["Legacy unanchored ref"]})
    assert arr_restored.fields["refs"] == ["Legacy unanchored ref"]
    range_batch = arr_compiler.apply(
        arr_restored.raw, arr_restored, [{"path": "refs", "range": {"from": 2, "to": 3}}]
    )
    assert not range_batch.errors and range_batch.changed is True
    assert range_batch.compiled.fields["refs"] == ["Legacy unanchored ref", "Second ref", "Third ref"]
    rewrite_batch = arr_compiler.apply(
        range_batch.raw, range_batch.compiled, [{"path": "refs[0]", "value": "Rewritten unanchored"}]
    )
    assert set(rewrite_batch.errors) == {0}
    assert rewrite_batch.changed is False
    replace_batch = arr_compiler.apply(
        range_batch.raw, range_batch.compiled, [{"path": "refs", "range": {"from": 1, "to": 2, "replace": True}}]
    )
    assert not replace_batch.errors
    assert replace_batch.compiled.fields["refs"] == ["First ref", "Second ref"]


def test_article_compiler_batch_semantics_consistent_with_unrelated_error_and_null_object_element():
    s = Schema.model_validate({
        "recordDescription": "Article",
        "recordScope": "document",
        "schemaNodes": [
            {"id": "tags", "name": "tags", "type": "array", "itemType": "string"},
            {"id": "cnt", "name": "count", "type": "integer"},
            {
                "id": "finds",
                "name": "finds",
                "type": "array",
                "children": [{"id": "fn", "name": "name", "type": "string"}],
            },
        ],
    })
    src = evidence(passages(["Alpha", "Beta", "Gamma"]))
    compiler = ArticleCompiler(s, src)
    seed_raw = {"tags": ["A", "B"]}
    seed_compiled = compiler.restore(seed_raw)

    # Without unrelated invalid item vs with unrelated invalid item: valid sibling edits MUST produce identical state!
    edits = [{"path": "tags[0]", "value": None}, {"path": "tags[1]", "value": "C"}]
    clean_batch = compiler.apply(seed_raw, seed_compiled, edits)
    mixed_batch = compiler.apply(seed_raw, seed_compiled, [*edits, {"path": "count", "value": "not-an-int"}])
    assert clean_batch.compiled.fields["tags"] == ["B", "C"]
    assert mixed_batch.compiled.fields["tags"] == clean_batch.compiled.fields["tags"]
    assert clean_batch.raw == mixed_batch.raw == {"tags": ["B", "C"]}
    assert set(mixed_batch.errors) == {2}

    # Appending [None] to an object array then writing finds[0].name must NEVER raise TypeError
    null_obj_batch = compiler.apply(
        {},
        compiler.restore({}),
        [
            {"path": "finds", "append": [None]},
            {"path": "finds[0].name", "value": "@1"},
        ],
    )
    assert not null_obj_batch.errors
    assert null_obj_batch.compiled.fields["finds"] == [{"name": "Alpha"}]


def test_value_mark_placer_retries_transient_misses_and_caches_successes(monkeypatch, tmp_path):
    p_list = passages(["Alpha", "Beta"])
    placer = value_mark.ValueMarkPlacer(p_list, tmp_path / "input.pdf")
    calls = []

    def flaky_place_links(links, _passages, _pdf):
        calls.append([lnk["segment"] for lnk in links])
        for lnk in links:
            # First call places p1_s0, transiently misses p1_s1; second call places p1_s1
            if lnk["segment"] == "p1_s0" or len(calls) >= 2:
                lnk["value_boxes_pt"] = [[1.0, 2.0, 3.0, 4.0]]

    monkeypatch.setattr(value_mark, "place_links", flaky_place_links)
    mk = lambda seg: {"segment": seg, "cell": None, "precision": "segment", "location": {"raw": "x", "spans": [{"segment": seg, "start": 0, "end": 1}]}}

    first_links = [mk("p1_s0"), mk("p1_s1")]
    placer.place(first_links)
    assert calls == [["p1_s0", "p1_s1"]]
    assert first_links[0].get("value_boxes_pt") == [[1.0, 2.0, 3.0, 4.0]]
    assert "value_boxes_pt" not in first_links[1]

    # Second publish: p1_s0 hits cache; transient miss p1_s1 is retried and succeeds!
    second_links = [mk("p1_s0"), mk("p1_s1")]
    placer.place(second_links)
    assert calls == [["p1_s0", "p1_s1"], ["p1_s1"]]
    assert second_links[0]["value_boxes_pt"] == [[1.0, 2.0, 3.0, 4.0]]
    assert second_links[1]["value_boxes_pt"] == [[1.0, 2.0, 3.0, 4.0]]

    # Third publish: both hit cache -> zero place_links calls
    third_links = [mk("p1_s0"), mk("p1_s1")]
    placer.place(third_links)
    assert len(calls) == 2


def test_malformed_save_args_returns_model_correctable_error_without_abort(monkeypatch, tmp_path):
    lease = Lease()
    replies = []

    def on_start(_reply):
        return {"type": "tool", "id": 1, "name": "save", "args": {"items": [{"path": "title", "value": "@1"}], "extra": 1}}

    def on_bad_args(reply):
        assert reply["ok"] is True
        assert reply["details"] == {"saved": 0, "failed": 1, "changed": False}
        assert "ERROR" in reply["text"]
        return {"type": "tool", "id": 2, "name": "save", "args": {"items": [{"path": "title", "value": "@1"}]}}

    def on_good_save(reply):
        assert reply["ok"] is True
        assert reply["details"] == {"saved": 1, "failed": 0, "changed": True}
        return {"type": "done", "stopReason": "stop", "openedFiles": ["pages-001-001.txt"]}

    scripted(monkeypatch, [on_start, on_bad_args, on_good_save], replies)
    result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert result["records"][0]["title"] == "A title"


def test_unread_range_guard_blocks_until_read_and_allows_resumed_pages(monkeypatch, tmp_path):
    monkeypatch.setattr(runtime, "PACK_MAX_BYTES", 200)
    nodes = [
        {"id": "t", "name": "title", "type": "string"},
        {"id": "refs", "name": "references", "type": "array", "itemType": "string"},
    ]
    p_list = [
        Passage(id="p1_s0", page=1, index=0, text="Article Title " + "A" * 160, label="Title", bbox_pt=(10, 10, 200, 24), extent="block"),
        Passage(id="p2_s0", page=2, index=0, text="Ref 1 alpha " + "B" * 80, label="List-item", bbox_pt=(10, 10, 200, 24), extent="block"),
        Passage(id="p2_s1", page=2, index=1, text="Ref 2 beta " + "C" * 80, label="List-item", bbox_pt=(10, 30, 200, 44), extent="block"),
    ]
    lease = Lease(schema_nodes=nodes, passages_list=p_list)
    replies = []

    def on_start(_reply):
        # Attempt blind save(range) on unread pages-002-002.txt
        return {"type": "tool", "id": 1, "name": "save", "args": {"items": [{"path": "references", "range": {"from": 2, "to": 3}}]}}

    def on_blocked_range(reply):
        assert reply["ok"] is True
        assert reply["details"] == {"saved": 0, "failed": 1, "changed": False}
        assert "unread file(s) pages-002-002.txt" in reply["text"]
        assert "call read on those file(s) first" in reply["text"]
        # Now open pages-002-002.txt via boundary
        return {"type": "boundary", "id": 2, "openedFiles": ["pages-002-002.txt"], "turnIndex": 0}

    def on_opened(reply):
        assert reply == {"type": "continue", "id": 2}
        return {"type": "tool", "id": 3, "name": "save", "args": {"items": [{"path": "references", "range": {"from": 2, "to": 3}}]}}

    def on_saved_range(reply):
        assert reply["ok"] is True
        assert reply["details"] == {"saved": 1, "failed": 0, "changed": True}
        return {"type": "done", "stopReason": "stop", "openedFiles": ["pages-002-002.txt"]}

    scripted(monkeypatch, [on_start, on_blocked_range, on_opened, on_saved_range], replies)
    result = runtime.run_article(lease, lease.source, lease.selection, run_dir=tmp_path)
    assert len(result["records"][0]["references"]) == 2

    # Resumed session with prior pagesOpened=[2] allows save(range) immediately without re-reading
    resumed_lease = Lease(schema_nodes=nodes, passages_list=p_list)
    resumed_lease.latest = {
        "selectionId": resumed_lease.selection["id"],
        "values": [],
        "coverage": {"diagnostics": {"piProgress": {"runtime": "pi-native-session-v3", "pagesOpened": [2], "state": {}}}},
    }
    resumed_replies = []

    def on_resume_start(_reply):
        return {"type": "tool", "id": 1, "name": "save", "args": {"items": [{"path": "references", "range": {"from": 2, "to": 3}}]}}

    def on_resume_saved(reply):
        assert reply["ok"] is True
        assert reply["details"] == {"saved": 1, "failed": 0, "changed": True}
        return {"type": "done", "stopReason": "stop", "openedFiles": []}

    scripted(monkeypatch, [on_resume_start, on_resume_saved], resumed_replies)
    resumed_result = runtime.run_article(resumed_lease, resumed_lease.source, resumed_lease.selection, run_dir=tmp_path)
    assert len(resumed_result["records"][0]["references"]) == 2
