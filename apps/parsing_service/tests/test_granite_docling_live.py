"""Opt-in compatibility check for the separately deployed Granite Docling server."""
import os

import pytest
from PIL import Image, ImageDraw, ImageFont

from kei_exp.kie.runner import convert
from kei_exp.kie.stages.ocr import resolve
from kei_exp.models import MODELS
from kei_exp.pagefile import load_result
from kei_exp.runtime import loaded_model
from kei_exp.transcription.types import RunParams


@pytest.mark.live_model
def test_granite_docling_serves_located_text_and_a_table(tmp_path):
    url = os.environ.get("KEI_GRANITE_DOCLING_URL")
    if not url:
        pytest.skip("set KEI_GRANITE_DOCLING_URL to a Granite Docling v2 2B chat completions endpoint")
    model = "granite_docling_v2_2b"
    assert loaded_model(url) == (True, MODELS[model].repo)
    pdf = tmp_path / "catalogo.pdf"
    with Image.new("RGB", (800, 940), "white") as image:
        draw = ImageDraw.Draw(image)
        font = ImageFont.load_default(size=30)
        draw.text((64, 90), "Catalogo dei reperti", fill="black", font=ImageFont.load_default(size=46))
        draw.text((64, 245), "27. Villa romana di Ostia", fill="black", font=font)
        for x in (64, 400, 736):
            draw.line((x, 390, x, 660), fill="black", width=2)
        for y in (390, 480, 570, 660):
            draw.line((64, y, 736, y), fill="black", width=2)
        for row, values in enumerate([("Reperto", "Anno"), ("Anfora", "1924"), ("Moneta", "1931")]):
            for x, value in zip((84, 420), values):
                draw.text((x, 416 + 90 * row), value, fill="black", font=font)
        image.save(pdf, "PDF", resolution=144, quality=98)

    directory = tmp_path / "result"
    execution = resolve(RunParams(pdf=pdf, model=model, url=url, cut="none", result_dir=directory))
    markdown = convert(execution, lambda _: None)
    page = load_result(directory, pages=[1], transcriber="vlm", require_complete=True).pages[1]
    assert "Ostia" in markdown and "<doclang>" not in markdown
    assert any("Ostia" in s.text and s.extent == "block" for s in page.segments)
    table, = [s for s in page.segments if s.label == "Table"]
    assert all(value in table.text for value in ("Anfora", "1924", "Moneta", "1931"))
    assert table.table is None
    left, top, right, bottom = table.bbox_pt
    assert 0 <= left < 80 and 160 < top < 230 and 330 < right <= 400 and 290 < bottom < 370
