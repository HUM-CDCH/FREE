"""Generate the three acceptance PDFs without a network or a system font."""
from io import BytesIO
from pathlib import Path
import sys

import pypdfium2 as pdfium
from pypdf import PdfWriter, PdfReader

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "parsing_service" / "tests"))
from helpers.pdfs import text_pdf


def generate(directory: Path):
    directory.mkdir(parents=True, exist_ok=True)
    text_pdf(directory / "article.pdf", [["Atlante", "", "An illustrated history of maps and atlases."]])
    catalog = directory / "catalog.pdf"
    text_pdf(catalog, [["Catalogue entry A01", "Year: 1870"], ["Catalogue entry A02", "Year: 1891"]])
    scan = BytesIO()
    with pdfium.PdfDocument(catalog) as doc:
        doc[1].render(scale=3).to_pil().save(scan, format="PDF", resolution=216)
    writer = PdfWriter()
    writer.add_page(PdfReader(catalog).pages[0])
    writer.add_page(PdfReader(scan).pages[0])
    with (directory / "mixed.pdf").open("wb") as file:
        writer.write(file)


if __name__ == "__main__":
    generate(Path(sys.argv[1]))
