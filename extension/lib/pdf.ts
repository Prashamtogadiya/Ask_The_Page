// PDFs: the side panel downloads the file itself (with the user's cookies, so PDFs behind a login work),
// the backend turns it into Markdown with "## Page N" sections, and the usual check → index flow follows.
import { hasPageAccess, NeedsPermissionError } from '@/lib/page';

export const MAX_PDF_BYTES = 30 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;

export class PdfDownloadError extends Error {
  constructor(
    readonly code: 'file_access' | 'download_denied' | 'download_failed' | 'pdf_too_large' | 'not_pdf',
    message: string,
  ) {
    super(message);
  }
}

const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MB`;

/** Is the document at `url` a PDF, whatever its URL looks like? Asks the server (HEAD); false if unsure. */
export async function looksLikePdf(url: string): Promise<boolean> {
  if (!/^https?:/i.test(url)) return /\.pdf$/i.test(url.split(/[?#]/)[0] ?? '');
  try {
    const res = await fetch(url, { method: 'HEAD', credentials: 'include', signal: AbortSignal.timeout(5000) });
    return (res.headers.get('content-type') ?? '').toLowerCase().includes('application/pdf');
  } catch {
    return false;
  }
}

export function pdfFilename(url: string): string {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop() ?? '';
    return decodeURIComponent(last);
  } catch {
    return '';
  }
}

/** Downloads the PDF with a size cap that holds even when the server doesn't send Content-Length. */
export async function fetchPdf(url: string): Promise<ArrayBuffer> {
  const isFile = url.toLowerCase().startsWith('file:');
  if (isFile && !(await browser.extension.isAllowedFileSchemeAccess())) {
    throw new PdfDownloadError('file_access', 'Reading local files needs one setting (see below).');
  }
  let res: Response;
  try {
    res = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch (e) {
    if (!isFile && !(await hasPageAccess())) throw new NeedsPermissionError(String(e));
    const timedOut = e instanceof DOMException && e.name === 'TimeoutError';
    throw new PdfDownloadError(
      'download_failed',
      timedOut ? 'The PDF took too long to download.' : "Couldn't download the PDF (network error, or the site blocked it).",
    );
  }
  if (res.status === 401 || res.status === 403) {
    throw new PdfDownloadError('download_denied', 'The site refused the download. You may need to sign in first.');
  }
  // file:// responses can report status 0
  if (!res.ok && !(isFile && res.status === 0)) {
    throw new PdfDownloadError('download_failed', `The site returned an error (HTTP ${res.status}).`);
  }
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > MAX_PDF_BYTES) {
    throw new PdfDownloadError('pdf_too_large', `This PDF is ${mb(declared)}; the limit is ${mb(MAX_PDF_BYTES)}.`);
  }
  const reader = res.body?.getReader();
  if (!reader) return res.arrayBuffer();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_PDF_BYTES) {
      await reader.cancel();
      throw new PdfDownloadError('pdf_too_large', `This PDF is over ${mb(MAX_PDF_BYTES)}, the limit.`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  // the header must appear in the first 1,024 bytes; anything else is e.g. an HTML login page
  const head = new TextDecoder('latin1').decode(out.subarray(0, 1024));
  if (!head.includes('%PDF-')) {
    throw new PdfDownloadError('not_pdf', "The link didn't return a PDF (the site may have shown a login or error page).");
  }
  return out.buffer;
}

/** "Page 4" from a citation's section path ("Page 4", or "Doc > Page 4"). */
export function pdfPageOf(headingPath: string): number | null {
  const last = headingPath.split(' > ').pop() ?? '';
  const m = /^Page (\d+)$/.exec(last.trim());
  return m ? Number(m[1]) : null;
}
