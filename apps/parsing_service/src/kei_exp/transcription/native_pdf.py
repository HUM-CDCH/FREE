"""Keep fully clipped PDF text out of the native decoder, without changing the source document."""
import math
from collections.abc import Collection
from ctypes import c_float, c_int
from io import BytesIO
from pathlib import Path

import pypdfium2 as pdfium
from docling.datamodel.base_models import DocumentStream
from PIL import ImageChops
from pypdf import PageObject, PdfReader, PdfWriter
from pypdf.errors import PyPdfError
from pypdf.generic import (ArrayObject, ByteStringObject, ContentStream, DecodedStreamObject, DictionaryObject,
                           IndirectObject, NameObject, NumberObject, RectangleObject, is_null_or_none)

from kei_exp._pdfium import pdfium_lock
from kei_exp.pages import MAX_RENDER_PIXELS

_MAX_PAGES_DEPTH = 32
_MAX_PAGES_NODES = 4096


def inspect_pages_tree(source: bytes) -> tuple[bytes | None, bool]:
    """Inspect `/Catalog -> /Pages` and repair duplicate empty `/Pages` sibling references when present.

    Returns `(repaired_bytes, has_tree_defect)`:
    - `(bytes, True)` when duplicate empty `/Pages` siblings were repaired and invariants verified;
    - `(None, False)` when the `/Pages` tree is valid and needs no repair;
    - `(None, True)` when the PDF is corrupt, encrypted, or has an unrepairable `/Pages` structural defect.
    """
    if not isinstance(source, (bytes, bytearray)):
        return None, True
    raw = bytes(source)
    try:
        reader = PdfReader(BytesIO(raw), strict=True)
    except Exception:
        return None, True
    if reader.is_encrypted:
        return None, True

    try:
        root_ref = reader.trailer.raw_get("/Root")
        if not isinstance(root_ref, IndirectObject):
            return None, True
        catalog = root_ref.get_object()
        if not isinstance(catalog, DictionaryObject) or catalog.get("/Type") != "/Catalog":
            return None, True
        pages_ref = catalog.raw_get("/Pages")
        if not isinstance(pages_ref, IndirectObject):
            return None, True
        root_pages = pages_ref.get_object()
        if not isinstance(root_pages, DictionaryObject) or root_pages.get("/Type") != "/Pages":
            return None, True
        if "/Parent" in root_pages and not is_null_or_none(root_pages.get("/Parent")):
            return None, True
    except Exception:
        return None, True

    budget = 0
    seen_pages: set[tuple[int, int]] = set()
    seen_empty: set[tuple[int, int]] = set()
    seen_nonempty: set[tuple[int, int]] = set()
    deduped: dict[tuple[int, int], ArrayObject] = {}

    def _int_value(obj: object) -> int | None:
        if isinstance(obj, NumberObject) or (isinstance(obj, int) and not isinstance(obj, bool)):
            return int(obj)
        return None

    def _resolve_array(dictionary: DictionaryObject, key: str) -> ArrayObject | None:
        raw_val = dictionary.raw_get(key) if key in dictionary else None
        resolved = raw_val.get_object() if isinstance(raw_val, IndirectObject) else raw_val
        return resolved if isinstance(resolved, ArrayObject) else None

    def _visit(node_ref: IndirectObject, depth: int, ancestors: set[tuple[int, int]]) -> int | None:
        nonlocal budget
        if depth > _MAX_PAGES_DEPTH:
            return None
        node_key = (node_ref.idnum, node_ref.generation)
        if node_key in ancestors:
            return None
        budget += 1
        if budget > _MAX_PAGES_NODES:
            return None
        node = node_ref.get_object()
        if not isinstance(node, DictionaryObject) or node.get("/Type") != "/Pages":
            return None
        declared = _int_value(node.get("/Count"))
        kids_obj = _resolve_array(node, "/Kids")
        if declared is None or declared < 0 or kids_obj is None:
            return None

        ancestors.add(node_key)
        total = 0
        new_kids = ArrayObject()
        try:
            for kid_raw in kids_obj:
                if not isinstance(kid_raw, IndirectObject):
                    return None
                kid_key = (kid_raw.idnum, kid_raw.generation)
                if kid_key in ancestors:
                    return None
                kid = kid_raw.get_object()
                if not isinstance(kid, DictionaryObject):
                    return None
                parent_raw = kid.raw_get("/Parent") if "/Parent" in kid else None
                if not isinstance(parent_raw, IndirectObject) or (parent_raw.idnum, parent_raw.generation) != node_key:
                    return None
                kid_type = kid.get("/Type")
                if kid_type == "/Page":
                    if depth + 1 > _MAX_PAGES_DEPTH:
                        return None
                    budget += 1
                    if budget > _MAX_PAGES_NODES:
                        return None
                    if kid_key in seen_pages:
                        return None
                    seen_pages.add(kid_key)
                    total += 1
                    new_kids.append(kid_raw)
                elif kid_type == "/Pages":
                    if kid_key in seen_nonempty:
                        return None
                    if kid_key in seen_empty:
                        kid_count = _int_value(kid.get("/Count"))
                        kid_kids = _resolve_array(kid, "/Kids")
                        if kid_count != 0 or kid_kids is None or len(kid_kids) != 0:
                            return None
                        budget += 1
                        if budget > _MAX_PAGES_NODES:
                            return None
                        continue
                    child_count = _visit(kid_raw, depth + 1, ancestors)
                    if child_count is None:
                        return None
                    kid_kids = _resolve_array(kid, "/Kids")
                    if child_count == 0 and kid_kids is not None and len(kid_kids) == 0:
                        seen_empty.add(kid_key)
                    else:
                        seen_nonempty.add(kid_key)
                    total += child_count
                    new_kids.append(kid_raw)
                else:
                    return None
        finally:
            ancestors.remove(node_key)

        if total != declared:
            return None
        if len(new_kids) < len(kids_obj):
            deduped[node_key] = new_kids
        return total

    try:
        root_count = _visit(pages_ref, 0, set())
    except Exception:
        return None, True
    if root_count is None:
        return None, True
    if not deduped:
        return None, False

    try:
        writer = PdfWriter(reader, incremental=True, strict=True)
        for (idnum, generation), new_kids in deduped.items():
            node_obj = IndirectObject(idnum, generation, writer).get_object()
            if not isinstance(node_obj, DictionaryObject):
                return None, True
            node_obj[NameObject("/Kids")] = new_kids
        output = BytesIO()
        writer.write(output)
        repaired = output.getvalue()
    except (PyPdfError, Exception):
        return None, True

    if not verify_repaired_pages_invariants(raw, repaired):
        return None, True
    return repaired, True


def repair_empty_pages_tree(source: bytes) -> bytes | None:
    """Deduplicate repeated empty `/Pages` sibling references (`/Count 0`, `/Kids []`) in memory."""
    repaired, _ = inspect_pages_tree(source)
    return repaired


def _inherited_page_attr(page_obj: DictionaryObject, key: str):
    seen: set[int] = set()
    node: object = page_obj
    while isinstance(node, DictionaryObject) and id(node) not in seen:
        seen.add(id(node))
        if key in node and not is_null_or_none(node.get(key)):
            return node.get(key)
        parent = node.get("/Parent")
        node = parent.get_object() if isinstance(parent, IndirectObject) else parent
    return None


def _norm_box(obj: object) -> tuple[float, ...] | None:
    if obj is None:
        return None
    if not isinstance(obj, ArrayObject) or len(obj) < 4:
        return None
    return tuple(float(item.get_object()) for item in obj[:4])


def _norm_rotate(obj: object) -> int:
    if obj is None:
        return 0
    return int(obj) % 360


def verify_repaired_pages_invariants(original: Path | bytes, repaired: bytes) -> bool:
    """Confirm via pypdf and PDFium that page count, inherited MediaBox/CropBox, /Rotate, rendered dimensions,
    and visible text are identical between the original and repaired PDFs."""
    orig_bytes = original.read_bytes() if isinstance(original, Path) else original
    try:
        orig_reader = PdfReader(BytesIO(orig_bytes), strict=False)
        rep_reader = PdfReader(BytesIO(repaired), strict=False)
        if len(orig_reader.pages) != len(rep_reader.pages):
            return False
        for orig_p, rep_p in zip(orig_reader.pages, rep_reader.pages):
            if (_norm_box(_inherited_page_attr(orig_p, "/MediaBox"))
                    != _norm_box(_inherited_page_attr(rep_p, "/MediaBox"))):
                return False
            if (_norm_box(_inherited_page_attr(orig_p, "/CropBox"))
                    != _norm_box(_inherited_page_attr(rep_p, "/CropBox"))):
                return False
            if (_norm_rotate(_inherited_page_attr(orig_p, "/Rotate"))
                    != _norm_rotate(_inherited_page_attr(rep_p, "/Rotate"))):
                return False
    except Exception:
        return False

    try:
        with pdfium_lock, pdfium.PdfDocument(orig_bytes) as orig_doc, pdfium.PdfDocument(repaired) as rep_doc:
            if len(orig_doc) != len(rep_doc):
                return False
            for index in range(len(orig_doc)):
                orig_page = orig_doc[index]
                rep_page = rep_doc[index]
                try:
                    if (orig_page.get_size() != rep_page.get_size()
                            or orig_page.get_bbox() != rep_page.get_bbox()
                            or orig_page.get_rotation() != rep_page.get_rotation()):
                        return False
                    orig_w, orig_h = orig_page.get_size()
                    rep_w, rep_h = rep_page.get_size()
                    if math.ceil(orig_w) * math.ceil(orig_h) > MAX_RENDER_PIXELS or math.ceil(rep_w) * math.ceil(rep_h) > MAX_RENDER_PIXELS:
                        return False
                    orig_bmp = orig_page.render(scale=1.0)
                    rep_bmp = rep_page.render(scale=1.0)
                    try:
                        if ((orig_bmp.width, orig_bmp.height) != (rep_bmp.width, rep_bmp.height)
                                or orig_bmp.width * orig_bmp.height > MAX_RENDER_PIXELS):
                            return False
                        orig_img = orig_bmp.to_pil()
                        rep_img = rep_bmp.to_pil()
                        try:
                            if orig_img.mode != rep_img.mode or ImageChops.difference(orig_img, rep_img).getbbox() is not None:
                                return False
                        finally:
                            orig_img.close()
                            rep_img.close()
                    finally:
                        orig_bmp.close()
                        rep_bmp.close()
                    orig_text = orig_page.get_textpage()
                    rep_text = rep_page.get_textpage()
                    try:
                        if orig_text.get_text_bounded() != rep_text.get_text_bounded():
                            return False
                    finally:
                        orig_text.close()
                        rep_text.close()
                finally:
                    orig_page.close()
                    rep_page.close()
    except Exception:
        return False
    return True


def _drawn_xobjects(contents: ContentStream | None) -> set[str]:
    if contents is None:
        return set()
    return {str(operands[0]) for operands, operator in contents.operations if operator == b'Do' and operands}


def _visible_text_stream(reader: PdfReader, pages: tuple[int, int] | None = None, *,
                         exclude_pages: Collection[int] = ()) -> BytesIO | None:
    first, last = pages if pages is not None else (1, len(reader.pages))
    excluded = set(exclude_pages)
    selected = [(pno, reader.pages[pno - 1]) for pno in range(first, last + 1) if pno not in excluded]
    if not selected:
        return None
    forms: list = []
    seen_forms: set[int] = set()
    unsafe: set[int] = set()
    self_unsafe: set[int] = set()
    safe_page_chains: list[tuple[int, tuple[tuple[str, IndirectObject], ...]]] = []
    form_cache: dict[int, tuple[ContentStream, set[str], bool]] = {}

    def collect(resources, drawn: set[str], *, mark_unsafe: bool, page_no: int,
                seen_on_page: dict[tuple[int, bool], list[tuple[tuple[str, IndirectObject], ...]]],
                ancestors: frozenset[int]) -> list[tuple[tuple[str, IndirectObject], ...]]:
        if not drawn:
            return []
        resources = resources.get_object()
        collected: list[tuple[tuple[str, IndirectObject], ...]] = []
        for name, reference in resources.get('/XObject', {}).items():
            if str(name) not in drawn or not isinstance(reference, IndirectObject):
                continue
            form = reference.get_object()
            if form.get('/Subtype') != '/Form':
                continue
            idnum = reference.idnum
            if idnum in ancestors:
                continue
            cached = form_cache.get(idnum)
            if cached is None:
                form_contents = ContentStream(form, reader)
                cached = (form_contents, _drawn_xobjects(form_contents), _text_clips(form_contents))
                form_cache[idnum] = cached
            _, form_drawn, form_self_clips = cached
            if form_self_clips:
                self_unsafe.add(idnum)
            effective_unsafe = mark_unsafe or form_self_clips
            if effective_unsafe:
                unsafe.add(idnum)
            if idnum not in seen_forms:
                seen_forms.add(idnum)
                forms.append(reference)
            state = (idnum, effective_unsafe)
            subchains = seen_on_page.get(state)
            if subchains is None:
                subchains = [()]
                descendants = collect(
                    form.get('/Resources', DictionaryObject()), form_drawn, mark_unsafe=effective_unsafe,
                    page_no=page_no, seen_on_page=seen_on_page, ancestors=ancestors | {idnum},
                )
                if not effective_unsafe:
                    subchains.extend(descendants)
                seen_on_page[state] = subchains
            if not effective_unsafe:
                edge = (str(name), reference)
                for sub in subchains:
                    collected.append((edge, *sub))
        return collected

    for pno, page in selected:
        page_contents = page.get_contents()
        page_clips = _text_clips(page_contents)
        top_chains = collect(page.get('/Resources', DictionaryObject()), _drawn_xobjects(page_contents),
                             mark_unsafe=page_clips, page_no=pno, seen_on_page={}, ancestors=frozenset())
        safe_page_chains.extend((pno, chain) for chain in top_chains)

    global_safe = [ref for ref in forms if ref.idnum not in unsafe]
    page_local_safe = [(pno, chain) for pno, chain in safe_page_chains
                       if chain[-1][1].idnum in unsafe and chain[-1][1].idnum not in self_unsafe]
    if not global_safe and not page_local_safe:
        return None
    cleaned_cache: dict[int, DecodedStreamObject | None] = {}

    def clean_once(reference: IndirectObject) -> DecodedStreamObject | None:
        if reference.idnum not in cleaned_cache:
            cleaned_cache[reference.idnum] = _clean_form(reference.get_object())
        return cleaned_cache[reference.idnum]

    replacements = []
    for reference in global_safe:
        replacement = clean_once(reference)
        if replacement is not None:
            replacements.append((reference, replacement))
    local_replacements = []
    for pno, chain in page_local_safe:
        replacement = clean_once(chain[-1][1])
        if replacement is not None:
            local_replacements.append((pno, chain, replacement))
    if not replacements and not local_replacements:
        return None
    # Reading an ordinary PDF or an unmodified selection must not clone the entire document.
    writer = PdfWriter(clone_from=reader)
    for reference, replacement in replacements:
        target = reference.clone(writer)
        if '/Resources' in replacement:
            replacement[NameObject('/Resources')] = replacement['/Resources'].clone(writer)
        writer._replace_object(target, replacement)

    cloned_forms: dict[tuple[int, int], tuple[DecodedStreamObject, IndirectObject]] = {}

    def _copy_form(source_obj) -> DecodedStreamObject:
        copy = DecodedStreamObject()
        copy.update({key: value for key, value in source_obj.items()
                     if key not in ('/Filter', '/DecodeParms', '/Length')})
        if '/Resources' in copy:
            copy[NameObject('/Resources')] = copy['/Resources'].clone(writer)
        copy.set_data(source_obj.get_data())
        return copy

    for pno, chain, replacement in sorted(local_replacements, key=lambda item: (item[0], len(item[1]))):
        parent_dict = writer.pages[pno - 1]
        for step_name, step_ref in chain[:-1]:
            key = (pno, step_ref.idnum)
            parent_res = DictionaryObject(parent_dict.get('/Resources', DictionaryObject()).get_object())
            parent_xobj = DictionaryObject(parent_res.get('/XObject', DictionaryObject()).get_object())
            if key not in cloned_forms:
                step_stream = _copy_form(step_ref.clone(writer).get_object())
                step_new_ref = writer._add_object(step_stream)
                cloned_forms[key] = (step_stream, step_new_ref)
            parent_xobj[NameObject(step_name)] = cloned_forms[key][1]
            parent_res[NameObject('/XObject')] = parent_xobj
            parent_dict[NameObject('/Resources')] = parent_res
            parent_dict = cloned_forms[key][0]
        leaf_name, leaf_ref = chain[-1]
        leaf_key = (pno, leaf_ref.idnum)
        parent_res = DictionaryObject(parent_dict.get('/Resources', DictionaryObject()).get_object())
        parent_xobj = DictionaryObject(parent_res.get('/XObject', DictionaryObject()).get_object())
        if leaf_key in cloned_forms:
            leaf_ref_new = cloned_forms[leaf_key][1]
        else:
            leaf_copy = _copy_form(replacement)
            leaf_ref_new = writer._add_object(leaf_copy)
            cloned_forms[leaf_key] = (leaf_copy, leaf_ref_new)
        parent_xobj[NameObject(leaf_name)] = leaf_ref_new
        parent_res[NameObject('/XObject')] = parent_xobj
        parent_dict[NameObject('/Resources')] = parent_res
    stream = BytesIO()
    writer.write(stream)
    stream.seek(0)
    return stream


def visible_text_source(path: Path, pages: tuple[int, int] | None = None, *,
                        exclude_pages: Collection[int] = ()) -> Path | DocumentStream:
    """Docling reads text outside a Form's clip, including drafts embedded beside a figure.

    PDFium exposes clips in the object's parent coordinate space. Empty only text blocks wholly disjoint
    from a clip's enclosing box; partially visible blocks and nonrectangular interiors stay untouched.
    Text-clipping documents stay unchanged: removing their text can reveal graphics drawn afterward, and a form
    can inherit that rendering mode from its caller. The native decoder alone reads the in-memory copy;
    rendering, source hashes and published inputs stay original.
    """
    reader = PdfReader(path)
    stream = _visible_text_stream(reader, pages, exclude_pages=exclude_pages)
    if stream is None:
        return path
    return DocumentStream(name=path.name, stream=stream)


def visible_text_source_bytes(source: bytes, name: str, pages: tuple[int, int] | None = None, *,
                              exclude_pages: Collection[int] = ()) -> DocumentStream:
    """Apply `visible_text_source` clipped-form filtering to an in-memory PDF buffer."""
    reader = PdfReader(BytesIO(source))
    stream = _visible_text_stream(reader, pages, exclude_pages=exclude_pages)
    if stream is None:
        return DocumentStream(name=name, stream=BytesIO(source))
    return DocumentStream(name=name, stream=stream)


def _text_clips(contents: ContentStream | None) -> bool:
    return contents is not None and any(operator == b'Tr' and 4 <= int(operands[0]) <= 7
                                        for operands, operator in contents.operations)


def _clean_form(form):
    # Keep the original graphics operators: PDFium content regeneration can change ICC-coloured paths.
    contents = ContentStream(form, form.indirect_reference.pdf)
    probe = ContentStream(None, form.indirect_reference.pdf)
    marked = []
    block = -1
    for operands, operator in contents.operations:
        if operator == b'BT':
            block += 1
            marked.append(([NameObject('/Span'), DictionaryObject({NameObject('/FREEClipBlock'): NumberObject(block)})],
                           b'BDC'))
        marked.append((operands, operator))
        if operator == b'ET':
            marked.append(([], b'EMC'))
    if block < 0:
        return None
    probe.operations = marked
    left, bottom, right, top = map(float, form['/BBox'])
    left, right = sorted((left, right))
    bottom, top = sorted((bottom, top))
    page = PageObject.create_blank_page(width=right - left, height=top - bottom)
    page.mediabox = RectangleObject((left, bottom, right, top))
    page[NameObject('/Resources')] = form.get('/Resources', DictionaryObject())
    page[NameObject('/Contents')] = probe
    isolated = PdfWriter()
    isolated.add_page(page)
    data = BytesIO()
    isolated.write(data)
    data.seek(0)
    seen, visible = set(), set()
    with pdfium_lock, pdfium.PdfDocument(data) as document:
        page = document[0]
        try:
            for obj in page.get_objects(max_depth=1):
                if obj.type != pdfium.raw.FPDF_PAGEOBJ_TEXT:
                    continue
                x0, y0, x1, y1 = obj.get_bounds()
                # Space-like Unicode is not evidence of blank ink: Type3 fonts can paint a mapped space.
                if x0 == x1 and y0 == y1:
                    continue
                for index in range(pdfium.raw.FPDFPageObj_CountMarks(obj.raw)):
                    mark = pdfium.raw.FPDFPageObj_GetMark(obj.raw, index)
                    identity = c_int()
                    if not pdfium.raw.FPDFPageObjMark_GetParamIntValue(mark, b'FREEClipBlock', identity):
                        continue
                    seen.add(identity.value)
                    if not (x1 < left or x0 > right or y1 < bottom or y0 > top or _outside_clip(obj)):
                        visible.add(identity.value)
        finally:
            page.close()
    hidden = seen - visible
    # shortcut: mixed visible/clipped BT blocks remain intact; split shows only with exact text-advance preservation.
    if not hidden:
        return None
    block = -1
    filtered = []
    for operands, operator in contents.operations:
        if operator == b'BT':
            block += 1
        if block in hidden and operator in (b'Tj', b'TJ', b"'", b'"'):
            # Empty the show, retaining font/spacing state. The next BT resets text positioning.
            operands = [*operands[:-1], ArrayObject() if operator == b'TJ' else ByteStringObject(b'')]
        filtered.append((operands, operator))
    contents.operations = filtered
    replacement = DecodedStreamObject()
    replacement.update({key: value for key, value in form.items()
                        if key not in ('/Filter', '/DecodeParms', '/Length')})
    replacement.set_data(contents.get_data())
    return replacement


def _outside_clip(obj: pdfium.PdfObject) -> bool:
    clip = pdfium.raw.FPDFPageObj_GetClipPath(obj.raw)
    if not clip:
        return False
    left, bottom, right, top = obj.get_bounds()
    for index in range(pdfium.raw.FPDFClipPath_CountPaths(clip)):
        points = []
        for ordinal in range(pdfium.raw.FPDFClipPath_CountPathSegments(clip, index)):
            segment = pdfium.raw.FPDFClipPath_GetPathSegment(clip, index, ordinal)
            x, y = c_float(), c_float()
            if pdfium.raw.FPDFPathSegment_GetPoint(segment, x, y):
                points.append((x.value, y.value))
        if points and (right < min(x for x, _ in points) or left > max(x for x, _ in points)
                       or top < min(y for _, y in points) or bottom > max(y for _, y in points)):
            return True
    return False
