"""PDF extraction: real text PDF (printed by Chrome), plus every way a PDF can be unusable."""

from io import BytesIO
from pathlib import Path

import pytest
from pypdf import PdfReader, PdfWriter

import app.ingestion.pdf as pdf_module
from app.ingestion.pdf import PdfError, pdf_to_markdown

SAMPLE = (Path(__file__).parent / "fixtures" / "sample.pdf").read_bytes()


def _rewrite(**encrypt) -> bytes:
    w = PdfWriter(clone_from=PdfReader(BytesIO(SAMPLE)))
    if encrypt:
        w.encrypt(**encrypt)
    out = BytesIO()
    w.write(out)
    return out.getvalue()


def _code(data: bytes) -> str:
    with pytest.raises(PdfError) as e:
        pdf_to_markdown(data, "x.pdf")
    return e.value.code


def test_text_pdf_becomes_page_sections():
    r = pdf_to_markdown(SAMPLE, "files/sample.pdf")
    assert (r.title, r.n_pages, r.pages_with_text, r.truncated) == ("Pricing Handbook 2026", 3, 3, False)
    assert r.markdown.startswith("## Page 1\n\nPricing Handbook")
    assert "## Page 2" in r.markdown and "## Page 3" in r.markdown
    assert "twelve dollars per month" in r.markdown
    assert "\n\\# This line starts with a hash" in r.markdown  # can't turn into a heading


def test_owner_only_encryption_still_opens():
    """'Encrypted' PDFs that only restrict copying open with the empty password (AES needs cryptography)."""
    r = pdf_to_markdown(_rewrite(user_password="", owner_password="owner", algorithm="AES-256"), "x.pdf")
    assert "twelve dollars" in r.markdown


def test_password_protected_pdf():
    assert _code(_rewrite(user_password="secret", algorithm="AES-128")) == "pdf_encrypted"


def test_scanned_or_blank_pdf_has_no_text():
    w = PdfWriter()
    w.add_blank_page(width=612, height=792)
    out = BytesIO()
    w.write(out)
    assert _code(out.getvalue()) == "pdf_no_text"


@pytest.mark.parametrize(
    ("data", "code"),
    [
        (b"<!doctype html><html><body>Login required</body></html>", "not_pdf"),
        (b"", "not_pdf"),
        (b"%PDF-1.7\n" + b"\x00garbage" * 200, "pdf_invalid"),
        (SAMPLE[: len(SAMPLE) // 3], "pdf_invalid"),  # a download cut off midway
    ],
)
def test_unusable_files(data, code):
    assert _code(data) == code


def test_page_cap_marks_truncation(monkeypatch):
    monkeypatch.setattr(pdf_module, "MAX_PDF_PAGES", 2)
    r = pdf_to_markdown(SAMPLE, "x.pdf")
    assert r.truncated and r.pages_read == 2 and "## Page 3" not in r.markdown


def test_title_falls_back_to_filename_then_first_line():
    w = PdfWriter(clone_from=PdfReader(BytesIO(SAMPLE)))
    w.add_metadata({"/Title": "untitled"})
    out = BytesIO()
    w.write(out)
    data = out.getvalue()
    assert pdf_to_markdown(data, "https://x.com/docs/Annual%20Report.pdf").title == "Annual%20Report"
    assert pdf_to_markdown(data, "").title == "Pricing Handbook"


# ---------------------------------------------------------------- API
def test_extract_endpoint(client, auth):
    r = client.post(
        "/v1/pdf/extract?filename=sample.pdf", content=SAMPLE, headers={**auth, "Content-Type": "application/pdf"}
    )
    assert r.status_code == 200
    body = r.json()
    assert body["n_pages"] == 3 and body["markdown"].startswith("## Page 1")


def test_extract_endpoint_errors(client, auth, monkeypatch):
    h = {**auth, "Content-Type": "application/pdf"}
    r = client.post("/v1/pdf/extract", content=b"<html>nope</html>", headers=h)
    assert r.status_code == 422 and r.json()["detail"]["code"] == "not_pdf"
    assert client.post("/v1/pdf/extract", content=b"", headers=h).json()["detail"]["code"] == "not_pdf"
    monkeypatch.setattr("app.api.pages.MAX_PDF_BYTES", 1000)
    r = client.post("/v1/pdf/extract", content=SAMPLE, headers=h)
    assert r.status_code == 413 and r.json()["detail"]["code"] == "pdf_too_large"
    assert (
        client.post("/v1/pdf/extract", content=SAMPLE, headers={"Content-Type": "application/pdf"}).status_code == 401
    )


def test_pdf_page_numbers_reach_citations(client, auth, fake_llm):
    """The full path: extract → ingest → ask → the citation's section names the PDF page."""
    from tests.test_api import ask

    md = client.post("/v1/pdf/extract", content=SAMPLE, headers={**auth, "Content-Type": "application/pdf"}).json()
    page = {"url": "https://x.com/sample.pdf", "title": md["title"], "markdown": md["markdown"], "source_type": "pdf"}
    page_id = client.post("/v1/pages/ingest", json=page, headers=auth).json()["page_id"]
    fake_llm.answer = "Pro costs twelve dollars a month [c0]."
    events = ask(client, auth, page_id, "How much is Pro?")
    cites = [d for n, d in events if n == "citations"][0]  # the event data is the list itself
    assert cites and cites[0]["heading_path"].endswith("Page 1")
