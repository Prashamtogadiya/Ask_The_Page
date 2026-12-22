"""PDF → Markdown with page markers (pypdf). Pure function: nothing is stored here.

The side panel downloads the PDF (with the user's cookies, so PDFs behind a login work) and posts the
bytes to /v1/pdf/extract; the returned Markdown then goes through the normal check → index flow.
Each page becomes a "## Page N" section, so citations carry the page number and the panel can jump
the PDF viewer to it (#page=N).
"""

import logging
import re
from dataclasses import dataclass
from io import BytesIO

from pypdf import PdfReader
from pypdf.errors import DependencyError, FileNotDecryptedError, PdfReadError, PdfStreamError

log = logging.getLogger("askthepage.pdf")

MAX_PDF_BYTES = 30 * 1024 * 1024
MAX_PDF_PAGES = 500
MIN_TEXT_CHARS = 100  # less than this in the whole document → treat as scanned/image-only
PAGE_HEADING = re.compile(r"^Page (\d+)$")


class PdfError(Exception):
    """A PDF we can't use, with a code the panel maps to a clear message."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class PdfText:
    title: str
    markdown: str
    n_pages: int
    pages_read: int
    pages_with_text: int
    truncated: bool


def _clean_page_text(text: str) -> str:
    text = text.replace("\x00", "").replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"(\w)-\n(?=[a-z])", r"\1", text)  # re-join words hyphenated at a line end
    text = re.sub(r"[ \t\u00a0]+", " ", text)
    text = re.sub(r" *\n *", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    # a line starting with "#" would become a Markdown heading and break page sections
    text = re.sub(r"(?m)^(#+)", r"\\\1", text)
    return text.strip()


def _title(reader: PdfReader, filename: str, first_text: str) -> str:
    try:
        meta = reader.metadata
        t = (meta.title if meta else None) or ""
    except Exception:  # broken metadata must never fail the extraction
        t = ""
    t = re.sub(r"\s+", " ", str(t)).strip()
    if t and t.lower() not in {"untitled", "microsoft word", "untitled document"}:
        return t[:300]
    name = re.sub(r"\.pdf$", "", filename.rsplit("/", 1)[-1], flags=re.I).strip()
    if name:
        return name[:300]
    first_line = next((ln.strip() for ln in first_text.splitlines() if ln.strip()), "")
    return first_line[:120] or "PDF document"


def pdf_to_markdown(data: bytes, filename: str = "") -> PdfText:
    if len(data) > MAX_PDF_BYTES:
        raise PdfError("pdf_too_large", f"This PDF is larger than {MAX_PDF_BYTES // (1024 * 1024)} MB.")
    # the spec allows the %PDF- header anywhere in the first 1,024 bytes
    if b"%PDF-" not in data[:1024]:
        raise PdfError("not_pdf", "This file isn't a PDF (the server may have sent an error page instead).")
    try:
        reader = PdfReader(BytesIO(data), strict=False)
        if reader.is_encrypted:
            # Many PDFs are "encrypted" only to restrict copying/printing: the empty user password opens them.
            try:
                if reader.decrypt("") == 0:
                    raise PdfError("pdf_encrypted", "This PDF is password-protected.")
            except (FileNotDecryptedError, NotImplementedError) as e:
                raise PdfError("pdf_encrypted", "This PDF is password-protected.") from e
            except DependencyError as e:  # AES needs the `cryptography` package (a declared dependency)
                raise PdfError("pdf_encrypted", "This PDF uses encryption that can't be opened here.") from e
        n_pages = len(reader.pages)
    except PdfError:
        raise
    except (PdfReadError, PdfStreamError, ValueError, KeyError, TypeError, OSError) as e:
        log.info("unreadable PDF: %s: %s", type(e).__name__, e)
        raise PdfError("pdf_invalid", "This PDF is damaged or not a valid PDF.") from e
    if n_pages == 0:
        raise PdfError("pdf_invalid", "This PDF has no pages.")

    pages_read = min(n_pages, MAX_PDF_PAGES)
    sections: list[str] = []
    first_text = ""
    for i in range(pages_read):
        try:
            text = _clean_page_text(reader.pages[i].extract_text() or "")
        except Exception as e:  # one bad page must not lose the whole document
            log.info("page %d unreadable: %s: %s", i + 1, type(e).__name__, e)
            text = ""
        if text:
            first_text = first_text or text
            sections.append(f"## Page {i + 1}\n\n{text}")

    total_chars = sum(len(s) for s in sections)
    if total_chars < MIN_TEXT_CHARS:
        raise PdfError(
            "pdf_no_text",
            "This PDF has no selectable text (it is probably scanned images). Text recognition isn't supported yet.",
        )
    return PdfText(
        title=_title(reader, filename, first_text),
        markdown="\n\n".join(sections),
        n_pages=n_pages,
        pages_read=pages_read,
        pages_with_text=len(sections),
        truncated=n_pages > MAX_PDF_PAGES,
    )
