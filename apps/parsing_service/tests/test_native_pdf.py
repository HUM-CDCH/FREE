"""Synthetic embedded figures: clipped drafts must never become native evidence."""
from io import BytesIO
import hashlib
from types import SimpleNamespace

import pypdfium2 as pdfium
import pytest
from docling.datamodel.base_models import ConversionStatus, DoclingComponentType, DocumentStream, ErrorItem, FailureCategory, InputFormat
from docling.datamodel.document import InputDocument
from docling.document_converter import PdfFormatOption
from pypdf import PdfReader, PdfWriter
from pypdf.generic import ArrayObject, DecodedStreamObject, DictionaryObject, FloatObject, NameObject, NumberObject

from kei_exp.transcription.native import NativeText
from kei_exp.transcription.native_pdf import (
    inspect_pages_tree,
    repair_empty_pages_tree,
    verify_repaired_pages_invariants,
    visible_text_source,
    visible_text_source_bytes,
)
from kei_exp.transcription.types import Execution
from tests.helpers.pdfs import text_pdf


@pytest.fixture
def clipped_figure_pdf(tmp_path, request):
    """A figure PDF retains a draft paragraph outside its BBox, as some publisher exports do."""
    writer = PdfWriter()
    page = writer.add_blank_page(width=600, height=800)
    font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'),
                             NameObject('/BaseFont'): NameObject('/Helvetica')})
    resources = DictionaryObject({NameObject('/Font'): DictionaryObject({NameObject('/F1'): writer._add_object(font)})})

    def stream(data):
        obj = DecodedStreamObject()
        obj.set_data(data)
        return obj

    figure = stream(b'q 1 0 0 rg 20 20 150 70 re f Q\n'
                    b'BT /F1 11 Tf 30 150 Td (Temperature 34.51) Tj ET\n'
                    b'BT /F1 11 Tf 30 170 Td (Draft value 99.99) Tj ET\n'
                    b'BT /F1 11 Tf 30 30 Td (Visible figure label 12.75) Tj ET\n'
                    b'BT /F1 11 Tf 30 95 Td (Partially clipped label) Tj ET')
    figure.update({NameObject('/Type'): NameObject('/XObject'), NameObject('/Subtype'): NameObject('/Form'),
                   NameObject('/BBox'): ArrayObject([FloatObject(v) for v in (0, 0, 200, 100)]),
                   NameObject('/Resources'): resources})
    # Both an inner and an outer transform exercise the clip's parent coordinate space.
    outer = stream(b'q 1 0 0 1 10 20 cm /Figure Do Q')
    outer.update({NameObject('/Type'): NameObject('/XObject'), NameObject('/Subtype'): NameObject('/Form'),
                  NameObject('/BBox'): ArrayObject([FloatObject(v) for v in (0, 0, 250, 250)]),
                  NameObject('/Resources'): DictionaryObject({NameObject('/XObject'): DictionaryObject({
                      NameObject('/Figure'): writer._add_object(figure)})})})
    placed = outer if getattr(request, 'param', False) else figure
    page[NameObject('/Resources')] = DictionaryObject({**resources, NameObject('/XObject'): DictionaryObject({
        NameObject('/Outer'): writer._add_object(placed)})})
    page[NameObject('/Contents')] = writer._add_object(stream(
        b'BT /F1 11 Tf 72 730 Td (Temperature 34.51) Tj ET\n'
        b'BT /F1 11 Tf 72 700 Td (Repeated visible note) Tj 0 -20 Td (Repeated visible note) Tj ET\n'
        b'q 0.8 0 0 0.8 120 300 cm /Outer Do Q'))
    path = tmp_path / 'clipped-figure.pdf'
    writer.write(path)
    return path


def decoded_text(source):
    stream = BytesIO(source.stream.getvalue()) if isinstance(source, DocumentStream) else source
    document = InputDocument(stream, InputFormat.PDF, PdfFormatOption.model_fields['backend'].default,
                             filename='fixture.pdf')
    try:
        return '\n'.join(cell.text for page in document._backend.iter_pages()
                         for cell in page.get_segmented_page().textline_cells)
    finally:
        document._backend.unload()


def rendered(source):
    stream = source.stream if isinstance(source, DocumentStream) else source
    with pdfium.PdfDocument(stream) as document:
        page = document[0]
        try:
            bitmap = page.render(scale=1)
            try:
                return bytes(bitmap.buffer)
            finally:
                bitmap.close()
        finally:
            page.close()


@pytest.mark.parametrize('clipped_figure_pdf', [False, True], indirect=True)
def test_clipped_draft_is_removed_without_deduplicating_visible_text(clipped_figure_pdf):
    original = clipped_figure_pdf.read_bytes()
    assert 'Draft value 99.99' in decoded_text(clipped_figure_pdf)
    source = visible_text_source(clipped_figure_pdf)
    text = decoded_text(source)
    assert text.count('Temperature 34.51') == 1
    assert '99.99' not in text
    assert 'Visible figure label 12.75' in text
    assert 'Partially clipped label' in text
    assert text.count('Repeated visible note') == 2
    source.stream.seek(0)
    assert rendered(source) == rendered(clipped_figure_pdf)
    assert clipped_figure_pdf.read_bytes() == original


def test_native_pdf_without_clipped_text_is_not_rewritten(tmp_path, monkeypatch):
    path = tmp_path / 'ordinary.pdf'
    text_pdf(path, [['A printed value: 34.51']])
    monkeypatch.setattr('kei_exp.transcription.native_pdf.PdfWriter',
                        lambda **_: pytest.fail('an ordinary native PDF must not be cloned'))
    assert visible_text_source(path) == path


def test_only_forms_on_selected_pages_are_inspected(clipped_figure_pdf, tmp_path, monkeypatch):
    from kei_exp.transcription import native_pdf

    plain = tmp_path / 'plain.pdf'
    text_pdf(plain, [['A printed value: 34.51']])
    writer = PdfWriter(clone_from=plain)
    writer.append(clipped_figure_pdf)
    path = tmp_path / 'selected.pdf'
    writer.write(path)
    original = native_pdf._clean_form
    calls = []
    def clean(form):
        calls.append(form)
        return original(form)
    monkeypatch.setattr(native_pdf, '_clean_form', clean)
    assert visible_text_source(path, (1, 1)) == path
    assert calls == []
    source = visible_text_source(path, (2, 2))
    assert len(calls) == 1
    assert '99.99' not in decoded_text(source)


@pytest.mark.parametrize('clipped_figure_pdf', [False, True], indirect=True)
def test_indirect_resource_dictionaries_are_resolved(clipped_figure_pdf):
    writer = PdfWriter(clone_from=clipped_figure_pdf)
    resources = writer.pages[0]['/Resources']
    resources[NameObject('/XObject')] = writer._add_object(resources['/XObject'])
    writer.pages[0][NameObject('/Resources')] = writer._add_object(resources)
    path = clipped_figure_pdf.with_name('indirect.pdf')
    writer.write(path)
    source = visible_text_source(path)
    assert '99.99' not in decoded_text(source)
    assert rendered(source) == rendered(path)


@pytest.mark.parametrize('mode', [4, 5, 6, 7])
def test_text_used_as_a_clip_keeps_its_graphics_effect(clipped_figure_pdf, mode):
    writer = PdfWriter(clone_from=clipped_figure_pdf)
    form = writer.pages[0]['/Resources']['/XObject']['/Outer']
    form.set_data(form.get_data() + (
        f'\nBT /F1 11 Tf {mode} Tr 30 170 Td (Clip outside figure) Tj ET\n'
        '0 0 1 rg 0 0 200 100 re f\n').encode())
    path = clipped_figure_pdf.with_name(f'text-clip-{mode}.pdf')
    writer.write(path)
    source = visible_text_source(path)
    assert source == path
    assert rendered(source) == rendered(path)


def test_mixed_visible_and_hidden_text_block_is_kept(clipped_figure_pdf):
    writer = PdfWriter(clone_from=clipped_figure_pdf)
    form = writer.pages[0]['/Resources']['/XObject']['/Outer']
    form.set_data(form.get_data() + b'\nBT /F1 11 Tf 30 170 Td (Hidden mixed value 77.77) Tj '
                                  b'0 -110 Td (Visible mixed value 22.22) Tj ET\n')
    path = clipped_figure_pdf.with_name('mixed.pdf')
    writer.write(path)
    source = visible_text_source(path)
    text = decoded_text(source)
    assert '77.77' in text and '22.22' in text
    assert rendered(source) == rendered(path)


def test_a_form_can_inherit_text_clipping_from_its_caller(clipped_figure_pdf):
    writer = PdfWriter(clone_from=clipped_figure_pdf)
    form = writer.pages[0]['/Resources']['/XObject']['/Outer']
    form.set_data(b'BT /F1 11 Tf 30 170 Td (Clip outside figure) Tj ET\n'
                  b'0 0 1 rg 0 0 200 100 re f\n')
    contents = DecodedStreamObject()
    contents.set_data(b'BT 7 Tr ET\nq 0.8 0 0 0.8 120 300 cm /Outer Do Q')
    writer.pages[0][NameObject('/Contents')] = writer._add_object(contents)
    path = clipped_figure_pdf.with_name('inherited-text-clip.pdf')
    writer.write(path)
    source = visible_text_source(path)
    assert source == path
    assert rendered(source) == rendered(path)


def test_a_visible_glyph_mapped_to_space_is_not_discarded(clipped_figure_pdf):
    writer = PdfWriter(clone_from=clipped_figure_pdf)
    form = writer.pages[0]['/Resources']['/XObject']['/Outer']
    glyph = DecodedStreamObject()
    glyph.set_data(b'500 0 0 0 500 700 d1 0 0 500 700 re f')
    font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type3'),
        NameObject('/FontBBox'): ArrayObject([FloatObject(v) for v in (0, 0, 500, 700)]),
        NameObject('/FontMatrix'): ArrayObject([FloatObject(v) for v in (.001, 0, 0, .001, 0, 0)]),
        NameObject('/CharProcs'): DictionaryObject({NameObject('/space'): writer._add_object(glyph)}),
        NameObject('/Encoding'): DictionaryObject({NameObject('/Differences'): ArrayObject([
            NumberObject(32), NameObject('/space')])}),
        NameObject('/FirstChar'): NumberObject(32), NameObject('/LastChar'): NumberObject(32),
        NameObject('/Widths'): ArrayObject([FloatObject(500)]), NameObject('/Resources'): DictionaryObject()})
    form['/Resources']['/Font'][NameObject('/F2')] = writer._add_object(font)
    form.set_data(form.get_data() + b'\nBT /F1 11 Tf 30 170 Td (Hidden value 88.88) Tj '
                                  b'/F2 20 Tf 1 0 0 1 30 50 Tm ( ) Tj ET\n')
    path = clipped_figure_pdf.with_name('painted-space.pdf')
    writer.write(path)
    source = visible_text_source(path)
    assert rendered(source) == rendered(path)


def _inject_duplicate_empty_pages_sibling(source_bytes: bytes, *, nested: bool = False) -> bytes:
    reader = PdfReader(BytesIO(source_bytes))
    writer = PdfWriter(clone_from=reader)
    root_pages_ref = writer._root_object['/Pages'].indirect_reference
    root_pages = root_pages_ref.get_object()
    if nested:
        page_ref = root_pages['/Kids'][0]
        mid = DictionaryObject({
            NameObject('/Type'): NameObject('/Pages'),
            NameObject('/Parent'): root_pages_ref,
            NameObject('/Kids'): ArrayObject([page_ref]),
            NameObject('/Count'): NumberObject(1),
        })
        mid_ref = writer._add_object(mid)
        page_ref.get_object()[NameObject('/Parent')] = mid_ref
        target_ref, target_obj = mid_ref, mid
        root_pages[NameObject('/Kids')][0] = mid_ref
    else:
        target_ref, target_obj = root_pages_ref, root_pages
    empty = DictionaryObject({
        NameObject('/Type'): NameObject('/Pages'),
        NameObject('/Parent'): target_ref,
        NameObject('/Kids'): ArrayObject(),
        NameObject('/Count'): NumberObject(0),
    })
    empty_ref = writer._add_object(empty)
    target_obj[NameObject('/Kids')].append(empty_ref)
    target_obj[NameObject('/Kids')].append(empty_ref)
    out = BytesIO()
    writer.write(out)
    return out.getvalue()


@pytest.mark.parametrize('nested', [False, True], ids=['root-level', 'nested-pages'])
def test_repair_empty_pages_tree_repairs_and_preserves_geometry_rotation_and_clipping(clipped_figure_pdf, nested):
    writer = PdfWriter(clone_from=PdfReader(clipped_figure_pdf))
    writer.pages[0][NameObject('/Rotate')] = NumberObject(90)
    writer.pages[0][NameObject('/CropBox')] = ArrayObject([FloatObject(v) for v in (10, 10, 590, 790)])
    base_buf = BytesIO()
    writer.write(base_buf)
    broken = _inject_duplicate_empty_pages_sibling(base_buf.getvalue(), nested=nested)

    broken_doc = InputDocument(BytesIO(broken), InputFormat.PDF, PdfFormatOption.model_fields['backend'].default,
                               filename='broken.pdf')
    assert not broken_doc.valid

    repaired = repair_empty_pages_tree(broken)
    assert repaired is not None
    repaired_doc = InputDocument(BytesIO(repaired), InputFormat.PDF, PdfFormatOption.model_fields['backend'].default,
                                 filename='repaired.pdf')
    assert repaired_doc.valid and repaired_doc.page_count == 1
    try:
        repaired_doc._backend.unload()
    except Exception:
        pass

    with pdfium.PdfDocument(broken) as orig_pdf, pdfium.PdfDocument(repaired) as rep_pdf:
        assert len(orig_pdf) == len(rep_pdf) == 1
        assert orig_pdf[0].get_size() == rep_pdf[0].get_size()
        assert orig_pdf[0].get_bbox() == rep_pdf[0].get_bbox()
        assert orig_pdf[0].get_rotation() == rep_pdf[0].get_rotation() == 90
    assert rendered(BytesIO(repaired)) == rendered(BytesIO(broken))

    filtered = visible_text_source_bytes(repaired, 'repaired.pdf')
    text = decoded_text(filtered)
    assert 'Temperature 34.51' in text
    assert 'Draft value 99.99' not in text


def test_repair_empty_pages_tree_returns_none_on_valid_pdf_and_negative_controls(tmp_path):
    plain = tmp_path / 'plain.pdf'
    text_pdf(plain, [['Healthy native page']])
    raw = plain.read_bytes()
    assert repair_empty_pages_tree(raw) is None

    # Single (non-duplicated) empty /Pages node: untouched
    reader = PdfReader(BytesIO(raw))
    writer = PdfWriter(clone_from=reader)
    pages_ref = writer._root_object['/Pages'].indirect_reference
    empty = DictionaryObject({
        NameObject('/Type'): NameObject('/Pages'),
        NameObject('/Parent'): pages_ref,
        NameObject('/Kids'): ArrayObject(),
        NameObject('/Count'): NumberObject(0),
    })
    pages_ref.get_object()[NameObject('/Kids')].append(writer._add_object(empty))
    single_buf = BytesIO()
    writer.write(single_buf)
    assert repair_empty_pages_tree(single_buf.getvalue()) is None

    # Corrupt / truncated bytes
    assert repair_empty_pages_tree(b'%PDF-1.4 truncated') is None
    assert repair_empty_pages_tree(raw[:len(raw) // 2]) is None

    # Encrypted PDF
    enc_writer = PdfWriter(clone_from=PdfReader(BytesIO(raw)))
    enc_writer.encrypt('secret')
    enc_buf = BytesIO()
    enc_writer.write(enc_buf)
    assert repair_empty_pages_tree(enc_buf.getvalue()) is None

    # Duplicate non-empty /Pages node (/Count > 0)
    nonempty_writer = PdfWriter(clone_from=PdfReader(BytesIO(raw)))
    root_ref = nonempty_writer._root_object['/Pages'].indirect_reference
    root_obj = root_ref.get_object()
    page_ref = root_obj['/Kids'][0]
    sub = DictionaryObject({
        NameObject('/Type'): NameObject('/Pages'),
        NameObject('/Parent'): root_ref,
        NameObject('/Kids'): ArrayObject([page_ref]),
        NameObject('/Count'): NumberObject(1),
    })
    sub_ref = nonempty_writer._add_object(sub)
    page_ref.get_object()[NameObject('/Parent')] = sub_ref
    root_obj[NameObject('/Kids')] = ArrayObject([sub_ref, sub_ref])
    root_obj[NameObject('/Count')] = NumberObject(2)
    nonempty_buf = BytesIO()
    nonempty_writer.write(nonempty_buf)
    assert repair_empty_pages_tree(nonempty_buf.getvalue()) is None

    # Ancestor cycle (Pages -> Pages -> self)
    cyc_writer = PdfWriter(clone_from=PdfReader(BytesIO(raw)))
    cyc_root_ref = cyc_writer._root_object['/Pages'].indirect_reference
    cyc_root = cyc_root_ref.get_object()
    cyc_sub = DictionaryObject({
        NameObject('/Type'): NameObject('/Pages'),
        NameObject('/Parent'): cyc_root_ref,
        NameObject('/Kids'): ArrayObject(),
        NameObject('/Count'): NumberObject(0),
    })
    cyc_sub_ref = cyc_writer._add_object(cyc_sub)
    cyc_sub[NameObject('/Kids')].append(cyc_sub_ref)
    cyc_root[NameObject('/Kids')].append(cyc_sub_ref)
    cyc_buf = BytesIO()
    cyc_writer.write(cyc_buf)
    assert repair_empty_pages_tree(cyc_buf.getvalue()) is None


def test_native_transcribe_repairs_pages_cycle_only_after_failure_and_keeps_source_intact(
        clipped_figure_pdf, tmp_path, monkeypatch):
    from docling_core.types.doc import BoundingBox, CoordOrigin, DocItemLabel, DoclingDocument, ProvenanceItem, Size

    broken = _inject_duplicate_empty_pages_sibling(clipped_figure_pdf.read_bytes())
    broken_path = tmp_path / 'input.pdf'
    broken_path.write_bytes(broken)
    orig_sha = hashlib.sha256(broken).hexdigest()

    doc = DoclingDocument(name='repaired')
    doc.add_page(page_no=1, size=Size(width=600, height=800))
    doc.add_text(label=DocItemLabel.TEXT, text='Temperature 34.51', prov=ProvenanceItem(
        page_no=1, charspan=(0, 17), bbox=BoundingBox(l=72, t=50, r=250, b=70, coord_origin=CoordOrigin.TOPLEFT)))

    calls = []

    def fake_convert(source, **kwargs):
        calls.append(source)
        if len(calls) == 1:
            return SimpleNamespace(
                document=DoclingDocument(name='failed'),
                pages=[],
                errors=[ErrorItem(
                    component_type=DoclingComponentType.DOCUMENT_BACKEND,
                    module_name='docling_parse',
                    error_message='docling-parse could not load document: Failed to load document',
                    category=FailureCategory.BACKEND_FAILURE,
                    page_no=None,
                )],
                status=ConversionStatus.FAILURE,
            )
        assert isinstance(source, DocumentStream)
        assert 'Draft value 99.99' not in decoded_text(source)
        return SimpleNamespace(document=doc, pages=[SimpleNamespace(page_no=1)], errors=[],
                               status=ConversionStatus.SUCCESS)

    monkeypatch.setattr('kei_exp.transcription.native.DocumentConverter',
                        lambda **_: SimpleNamespace(convert=fake_convert))
    execution = Execution(
        pdf=broken_path, transcriber='native', model=None, repo=None, url=None, cut='none',
        layout_model=None, crop_dpi=None, max_image_size=None, max_output_tokens=None,
        stream=False, pages=None, debug_dir=None, result_dir=None, page_source='pdf', ingest_dir=None,
    )
    events = []
    outcome = NativeText().transcribe(execution, None, events.append)
    assert len(calls) == 2
    assert outcome.incomplete is None
    assert 'Temperature 34.51' in outcome.pages[0].text
    repair_stats = outcome.header['pages_tree_repair']
    assert repair_stats['applied'] is True
    assert repair_stats['pages_tree_defect'] is True
    assert repair_stats['initial_failure_seconds'] >= 0
    assert repair_stats['repair_retry_seconds'] >= 0
    assert hashlib.sha256(broken_path.read_bytes()).hexdigest() == orig_sha


def test_visible_text_source_filters_native_page_even_when_ocr_page_uses_text_clipping(clipped_figure_pdf, tmp_path):
    writer = PdfWriter(clone_from=PdfReader(clipped_figure_pdf))
    writer.add_blank_page(width=600, height=800)
    clip_stream = DecodedStreamObject()
    clip_stream.set_data(b'BT 7 Tr ET\n0 0 1 rg 0 0 100 100 re f\n')
    writer.pages[1][NameObject('/Contents')] = writer._add_object(clip_stream)
    mixed = tmp_path / 'mixed-clip.pdf'
    writer.write(mixed)

    # Even without exclude_pages, per-page clipping isolation must still clean page 1's clipped draft form;
    # with exclude_pages=(2,), page 2 is skipped completely.
    for kwargs in ({}, {'exclude_pages': (2,)}):
        filtered = visible_text_source(mixed, **kwargs)
        assert isinstance(filtered, DocumentStream)
        text = decoded_text(filtered)
        assert 'Temperature 34.51' in text
        assert 'Draft value 99.99' not in text


def test_verify_repaired_pages_invariants_checks_inherited_boxes_and_rotation(tmp_path):
    plain = tmp_path / 'plain.pdf'
    text_pdf(plain, [['Page 1 text']])
    raw = plain.read_bytes()
    assert verify_repaired_pages_invariants(raw, raw)

    writer = PdfWriter(clone_from=PdfReader(BytesIO(raw)))
    writer.pages[0][NameObject('/CropBox')] = ArrayObject([FloatObject(v) for v in (10, 10, 500, 700)])
    cropped_buf = BytesIO()
    writer.write(cropped_buf)
    assert not verify_repaired_pages_invariants(raw, cropped_buf.getvalue())

    rot_writer = PdfWriter(clone_from=PdfReader(BytesIO(raw)))
    rot_writer.pages[0][NameObject('/Rotate')] = NumberObject(90)
    rot_buf = BytesIO()
    rot_writer.write(rot_buf)
    assert not verify_repaired_pages_invariants(raw, rot_buf.getvalue())


def test_verify_repaired_pages_invariants_detects_rendered_pixel_diff():
    def _pdf_with_rect_color(rgb: bytes) -> bytes:
        writer = PdfWriter()
        page = writer.add_blank_page(width=300, height=300)
        font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'),
                                 NameObject('/BaseFont'): NameObject('/Helvetica')})
        page[NameObject('/Resources')] = DictionaryObject({
            NameObject('/Font'): DictionaryObject({NameObject('/F1'): writer._add_object(font)}),
        })
        content = DecodedStreamObject()
        content.set_data(b'BT /F1 11 Tf 20 250 Td (Same text) Tj ET\nq ' + rgb + b' rg 50 50 100 100 re f Q\n')
        page[NameObject('/Contents')] = writer._add_object(content)
        buf = BytesIO()
        writer.write(buf)
        return buf.getvalue()

    red_pdf = _pdf_with_rect_color(b'1 0 0')
    blue_pdf = _pdf_with_rect_color(b'0 0 1')
    assert verify_repaired_pages_invariants(red_pdf, red_pdf)
    assert not verify_repaired_pages_invariants(red_pdf, blue_pdf)


def test_visible_text_source_scopes_do_and_shared_form_per_page(clipped_figure_pdf, tmp_path):
    writer = PdfWriter(clone_from=PdfReader(clipped_figure_pdf))
    # Page 1 has 7 Tr text clipping and draws only /ClippedGraphic, even though /Resources also names /Outer.
    p0_res = DictionaryObject(writer.pages[0]['/Resources'].get_object())
    p0_xobj = DictionaryObject(p0_res['/XObject'].get_object())
    clipped_graphic = DecodedStreamObject()
    clipped_graphic.set_data(b'BT /F1 11 Tf 30 30 Td (Mask glyph) Tj ET\n')
    clipped_graphic.update({
        NameObject('/Type'): NameObject('/XObject'),
        NameObject('/Subtype'): NameObject('/Form'),
        NameObject('/BBox'): ArrayObject([FloatObject(v) for v in (0, 0, 100, 100)]),
        NameObject('/Resources'): DictionaryObject({NameObject('/Font'): p0_res['/Font']}),
    })
    p0_xobj[NameObject('/ClippedGraphic')] = writer._add_object(clipped_graphic)
    p0_res[NameObject('/XObject')] = p0_xobj
    p1 = writer.add_blank_page(width=600, height=800)
    # Page 2 has NO text clipping and draws /Outer (sharing the /Resources dictionary across pages).
    shared_res_ref = writer._add_object(p0_res)
    writer.pages[0][NameObject('/Resources')] = shared_res_ref
    p1[NameObject('/Resources')] = shared_res_ref
    p0_stream = DecodedStreamObject()
    p0_stream.set_data(b'BT 7 Tr ET\nq 1 0 0 1 10 10 cm /ClippedGraphic Do Q\n')
    writer.pages[0][NameObject('/Contents')] = writer._add_object(p0_stream)
    p1_stream = DecodedStreamObject()
    p1_stream.set_data(b'BT /F1 11 Tf 72 730 Td (Page 2 visible) Tj ET\nq 0.8 0 0 0.8 120 300 cm /Outer Do Q\n')
    p1[NameObject('/Contents')] = writer._add_object(p1_stream)

    scoped_pdf = tmp_path / 'do-scoped.pdf'
    writer.write(scoped_pdf)
    filtered = visible_text_source(scoped_pdf)
    assert isinstance(filtered, DocumentStream)
    text = decoded_text(filtered)
    assert 'Page 2 visible' in text
    assert 'Draft value 99.99' not in text

    # When both Page 1 (with 7 Tr) and Page 2 (without 7 Tr) draw the SAME /Outer indirect Form,
    # Page 1 stays untouched while Page 2 receives a cleaned copy.
    shared_writer = PdfWriter(clone_from=PdfReader(clipped_figure_pdf))
    p1_call = DecodedStreamObject()
    p1_call.set_data(b'BT 7 Tr ET\nq 0.8 0 0 0.8 120 300 cm /Outer Do Q\n0 0 1 rg 0 0 50 50 re f\n')
    shared_writer.pages[0][NameObject('/Contents')] = shared_writer._add_object(p1_call)
    p2 = shared_writer.add_blank_page(width=600, height=800)
    p2[NameObject('/Resources')] = shared_writer.pages[0]['/Resources']
    p2_call = DecodedStreamObject()
    p2_call.set_data(b'BT /F1 11 Tf 72 730 Td (Clean page 2) Tj ET\nq 0.8 0 0 0.8 120 300 cm /Outer Do Q\n')
    p2[NameObject('/Contents')] = shared_writer._add_object(p2_call)
    shared_pdf = tmp_path / 'shared-form.pdf'
    shared_writer.write(shared_pdf)
    shared_filtered = visible_text_source(shared_pdf)
    assert isinstance(shared_filtered, DocumentStream)
    out_reader = PdfReader(BytesIO(shared_filtered.stream.getvalue()))
    p1_outer = out_reader.pages[0]['/Resources']['/XObject']['/Outer'].get_object().get_data()
    p2_outer = out_reader.pages[1]['/Resources']['/XObject']['/Outer'].get_object().get_data()
    assert b'Draft value 99.99' in p1_outer
    assert b'Draft value 99.99' not in p2_outer


def test_inspect_pages_tree_accepts_indirect_kids_array(tmp_path):
    plain = tmp_path / 'plain.pdf'
    text_pdf(plain, [['Page 1 text']])
    writer = PdfWriter(clone_from=PdfReader(plain))
    root_pages = writer._root_object['/Pages'].get_object()
    kids_array = ArrayObject(list(root_pages['/Kids']))
    root_pages[NameObject('/Kids')] = writer._add_object(kids_array)
    indirect_buf = BytesIO()
    writer.write(indirect_buf)
    raw = indirect_buf.getvalue()
    assert inspect_pages_tree(raw) == (None, False)
    assert repair_empty_pages_tree(raw) is None


def test_visible_text_source_cleans_nested_shared_form_on_multiple_healthy_pages(tmp_path):
    writer = PdfWriter()
    font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'),
                             NameObject('/BaseFont'): NameObject('/Helvetica')})
    font_res = DictionaryObject({NameObject('/Font'): DictionaryObject({NameObject('/F1'): writer._add_object(font)})})

    def stream(data):
        obj = DecodedStreamObject()
        obj.set_data(data)
        return obj

    figure = stream(b'BT /F1 11 Tf 30 170 Td (Draft value 99.99) Tj ET\n'
                    b'BT /F1 11 Tf 30 30 Td (Visible figure 12.75) Tj ET\n')
    figure.update({NameObject('/Type'): NameObject('/XObject'), NameObject('/Subtype'): NameObject('/Form'),
                   NameObject('/BBox'): ArrayObject([FloatObject(v) for v in (0, 0, 200, 100)]),
                   NameObject('/Resources'): font_res})
    fig_ref = writer._add_object(figure)

    outer = stream(b'q 1 0 0 1 10 20 cm /Figure Do Q')
    outer.update({NameObject('/Type'): NameObject('/XObject'), NameObject('/Subtype'): NameObject('/Form'),
                  NameObject('/BBox'): ArrayObject([FloatObject(v) for v in (0, 0, 250, 250)]),
                  NameObject('/Resources'): DictionaryObject({NameObject('/XObject'): DictionaryObject({
                      NameObject('/Figure'): fig_ref})})})
    outer_ref = writer._add_object(outer)
    shared_res = DictionaryObject({**font_res, NameObject('/XObject'): DictionaryObject({
        NameObject('/Outer'): outer_ref})})

    p1 = writer.add_blank_page(width=600, height=800)
    p1[NameObject('/Resources')] = shared_res
    p1[NameObject('/Contents')] = writer._add_object(stream(b'BT 7 Tr ET\nq 1 0 0 1 50 50 cm /Outer Do Q\n'))

    for label in (b'Page 2 clean', b'Page 3 clean'):
        page = writer.add_blank_page(width=600, height=800)
        page[NameObject('/Resources')] = shared_res
        page[NameObject('/Contents')] = writer._add_object(stream(
            b'BT /F1 11 Tf 72 730 Td (' + label + b') Tj ET\nq 1 0 0 1 50 50 cm /Outer Do Q\n'))

    pdf = tmp_path / 'nested-shared.pdf'
    writer.write(pdf)
    filtered = visible_text_source(pdf)
    assert isinstance(filtered, DocumentStream)
    out_reader = PdfReader(BytesIO(filtered.stream.getvalue()))
    for pno, expected_draft in ((0, True), (1, False), (2, False)):
        fig_data = (out_reader.pages[pno]['/Resources']['/XObject']['/Outer']
                    .get_object()['/Resources']['/XObject']['/Figure'].get_object().get_data())
        assert (b'Draft value 99.99' in fig_data) is expected_draft
        assert b'Visible figure' in fig_data


def test_visible_text_source_updates_all_nested_xobject_aliases_to_cleaned_clone(tmp_path):
    writer = PdfWriter()
    font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'),
                             NameObject('/BaseFont'): NameObject('/Helvetica')})
    font_res = DictionaryObject({NameObject('/Font'): DictionaryObject({NameObject('/F1'): writer._add_object(font)})})

    def stream(data):
        obj = DecodedStreamObject()
        obj.set_data(data)
        return obj

    figure = stream(b'BT /F1 11 Tf 3 Tr 30 170 Td (Invisible 3Tr draft 99.99) Tj ET\n'
                    b'BT /F1 11 Tf 30 30 Td (Visible figure 12.75) Tj ET\n')
    figure.update({NameObject('/Type'): NameObject('/XObject'), NameObject('/Subtype'): NameObject('/Form'),
                   NameObject('/BBox'): ArrayObject([FloatObject(v) for v in (0, 0, 200, 100)]),
                   NameObject('/Resources'): font_res})
    fig_ref = writer._add_object(figure)

    outer = stream(b'q 1 0 0 1 10 20 cm /A Do Q\nq 1 0 0 1 20 20 cm /B Do Q')
    outer.update({NameObject('/Type'): NameObject('/XObject'), NameObject('/Subtype'): NameObject('/Form'),
                  NameObject('/BBox'): ArrayObject([FloatObject(v) for v in (0, 0, 250, 250)]),
                  NameObject('/Resources'): DictionaryObject({NameObject('/XObject'): DictionaryObject({
                      NameObject('/A'): fig_ref, NameObject('/B'): fig_ref})})})
    outer_ref = writer._add_object(outer)

    p1 = writer.add_blank_page(width=600, height=800)
    p1[NameObject('/Resources')] = DictionaryObject({**font_res, NameObject('/XObject'): DictionaryObject({
        NameObject('/Outer'): outer_ref})})
    p1[NameObject('/Contents')] = writer._add_object(stream(b'BT 7 Tr ET\nq 1 0 0 1 50 50 cm /Outer Do Q\n'))

    p2 = writer.add_blank_page(width=600, height=800)
    p2[NameObject('/Resources')] = DictionaryObject({**font_res, NameObject('/XObject'): DictionaryObject({
        NameObject('/A'): outer_ref, NameObject('/B'): outer_ref})})
    p2[NameObject('/Contents')] = writer._add_object(stream(
        b'BT /F1 11 Tf 72 730 Td (Page 2 clean) Tj ET\n'
        b'q 1 0 0 1 50 50 cm /A Do Q\nq 1 0 0 1 100 50 cm /B Do Q\n'))

    pdf = tmp_path / 'aliased-nested.pdf'
    writer.write(pdf)
    filtered = visible_text_source(pdf)
    assert isinstance(filtered, DocumentStream)
    out_reader = PdfReader(BytesIO(filtered.stream.getvalue()))

    p1_fig = (out_reader.pages[0]['/Resources']['/XObject']['/Outer']
              .get_object()['/Resources']['/XObject']['/A'].get_object().get_data())
    assert b'Invisible 3Tr draft' in p1_fig

    for top_alias in ('/A', '/B'):
        outer_obj = out_reader.pages[1]['/Resources']['/XObject'][top_alias].get_object()
        for inner_alias in ('/A', '/B'):
            inner_data = outer_obj['/Resources']['/XObject'][inner_alias].get_object().get_data()
            assert b'Invisible 3Tr draft' not in inner_data
            assert b'Visible figure' in inner_data



