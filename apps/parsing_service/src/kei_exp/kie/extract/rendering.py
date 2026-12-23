"""Model-facing structure over canonical text; never a second evidence representation.

Markup wraps the original text, including captions and text between cells. Removing the
markup and unescaping entities recovers each passage exactly. Offsets remain canonical
code-point offsets, not positions in the rendered request. This is tagged model input,
not XML: source text can contain control characters that XML 1.0 cannot represent.
"""
from collections.abc import Sequence
from html import escape

from kei_exp.kie.passages import Passage

RENDERING_VERSION = 1
SPATIAL_RENDERING_VERSION = 1


def structured_source(passages: Sequence[Passage]) -> str:
    return "\n\n".join(_block(passage) for passage in passages)


def spatial_source(passages: Sequence[Passage]) -> str:
    """Layout-preserving form rendering over canonical passages without altering canonical text.

    Groups short, horizontally aligned form segments on the same visual band (` | `-separated left-to-right)
    and formats `PageTable` structures as column-aligned pipe rows with explicit empty cells so dense forms
    keep label-value, checkbox, and column alignment intact.
    """
    if not passages:
        return ""
    pages: list[tuple[int, list[Passage]]] = []
    for passage in passages:
        if pages and pages[-1][0] == passage.page:
            pages[-1][1].append(passage)
        else:
            pages.append((passage.page, [passage]))
    rendered_pages: list[str] = []
    multi_page = len(pages) > 1
    for page_num, page_passages in pages:
        lines: list[str] = [f"[Page {page_num}]"] if multi_page else []
        short_run: list[Passage] = []

        def flush_short_run():
            if not short_run:
                return
            lines.extend(_render_short_bands(short_run))
            short_run.clear()

        for passage in page_passages:
            if passage.table is not None:
                flush_short_run()
                lines.append(_render_spatial_table(passage))
            elif _is_form_band_candidate(passage):
                short_run.append(passage)
            else:
                flush_short_run()
                lines.append(passage.text.strip())
        flush_short_run()
        rendered_pages.append("\n\n".join(part for part in lines if part))
    return "\n\n".join(rendered_pages)


def _valid_box(bbox: tuple[float, float, float, float]) -> bool:
    left, top, right, bottom = bbox
    return right > left and bottom > top


def _is_form_band_candidate(passage: Passage) -> bool:
    if passage.label in ("Title", "SectionHeader", "Table") or not _valid_box(passage.bbox_pt):
        return False
    text = passage.text.strip()
    if not text or len(text) > 120 or text.count("\n") > 1:
        return False
    _, top, _, bottom = passage.bbox_pt
    return (bottom - top) <= 48.0


def _bands_overlap(a: Passage, b: Passage) -> bool:
    _, a_top, _, a_bottom = a.bbox_pt
    _, b_top, _, b_bottom = b.bbox_pt
    overlap = min(a_bottom, b_bottom) - max(a_top, b_top)
    min_h = min(a_bottom - a_top, b_bottom - b_top)
    return min_h > 0 and overlap >= 0.35 * min_h


def _render_short_bands(run: Sequence[Passage]) -> list[str]:
    bands: list[list[Passage]] = []
    extents: list[list[float]] = []  # each band's top and bottom: a passage outside them overlaps none of its members
    for passage in run:
        _, top, _, bottom = passage.bbox_pt
        for band, extent in zip(reversed(bands), reversed(extents)):
            if top < extent[1] and bottom > extent[0] and any(_bands_overlap(existing, passage) for existing in band):
                band.append(passage)
                extent[:] = min(extent[0], top), max(extent[1], bottom)
                break
        else:
            bands.append([passage])
            extents.append([top, bottom])
    bands.sort(key=lambda band: (min(p.bbox_pt[1] for p in band), min(p.bbox_pt[0] for p in band)))
    out: list[str] = []
    for band in bands:
        ordered = sorted(band, key=lambda p: (p.bbox_pt[0], p.page, p.index))
        out.append(" | ".join(" ".join(p.text.strip().splitlines()) for p in ordered))
    return out


def _render_spatial_table(passage: Passage) -> str:
    table = passage.table
    assert table is not None
    cells = sorted(table.cells, key=lambda cell: (cell.start, cell.end))
    cursor = 0
    outside: list[str] = []
    for cell in cells:
        if cell.start < cursor or cell.end > len(passage.text) or passage.text[cell.start:cell.end] != cell.text:
            raise ValueError(f"{passage.id}/{cell.cell_id}: cell does not preserve canonical text")
        gap = passage.text[cursor:cell.start].strip()
        if gap:
            outside.append(gap)
        cursor = cell.end
    tail = passage.text[cursor:].strip()
    if tail:
        outside.append(tail)

    rows = max(table.rows, max((cell.row + cell.rowspan for cell in cells), default=0))
    cols = max(table.columns, max((cell.column + cell.colspan for cell in cells), default=0))
    if rows <= 0 or cols <= 0:
        return passage.text.strip()
    grid = [["" for _ in range(cols)] for _ in range(rows)]
    header_rows: set[int] = set()
    for cell in cells:
        cell_text = " ".join(cell.text.strip().split())
        if 0 <= cell.row < rows and 0 <= cell.column < cols:
            if grid[cell.row][cell.column]:
                grid[cell.row][cell.column] += " " + cell_text
            else:
                grid[cell.row][cell.column] = cell_text
            if cell.role == "column_header":
                header_rows.add(cell.row)
    table_lines = ["| " + " | ".join(row) + " |" for row in grid]
    if header_rows and max(header_rows) + 1 < len(table_lines):
        sep_after = max(header_rows) + 1
        table_lines.insert(sep_after, "| " + " | ".join("---" for _ in range(cols)) + " |")
    if outside:
        return "\n".join([*outside, *table_lines])
    return "\n".join(table_lines)


def _block(passage: Passage) -> str:
    opening = (f'<block id="{escape(passage.id, quote=True)}" '
               f'label="{escape(passage.label, quote=True)}" page="{passage.page}">')
    table = passage.table
    if table is None:
        return opening + escape(passage.text, quote=False) + "</block>"
    parts = [opening, f'<table rows="{table.rows}" columns="{table.columns}">']
    cursor = 0
    for cell in sorted(table.cells, key=lambda cell: (cell.start, cell.end)):
        if cell.start < cursor or cell.end > len(passage.text) or passage.text[cell.start:cell.end] != cell.text:
            raise ValueError(f"{passage.id}/{cell.cell_id}: cell does not preserve canonical text")
        parts.append(escape(passage.text[cursor:cell.start], quote=False))
        role = f' role="{escape(cell.role, quote=True)}"' if cell.role is not None else ""
        parts.append(f'<cell id="{escape(cell.cell_id, quote=True)}" row="{cell.row}" column="{cell.column}" '
                     f'rowspan="{cell.rowspan}" colspan="{cell.colspan}"{role}>'
                     + escape(cell.text, quote=False) + "</cell>")
        cursor = cell.end
    parts.extend([escape(passage.text[cursor:], quote=False), "</table></block>"])
    return "".join(parts)
