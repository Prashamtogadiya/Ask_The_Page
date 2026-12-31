import { describe, expect, it } from 'vitest';
import { pdfFilename, pdfPageOf } from '@/lib/pdf';

describe('pdf helpers', () => {
  it('reads the page number from a citation section', () => {
    expect(pdfPageOf('Page 4')).toBe(4);
    expect(pdfPageOf('Report > Page 12')).toBe(12);
    expect(pdfPageOf('Pricing > Limits')).toBeNull();
    expect(pdfPageOf('')).toBeNull();
    expect(pdfPageOf('Page four')).toBeNull();
  });

  it('derives a filename from the URL', () => {
    expect(pdfFilename('https://x.com/docs/Annual%20Report.pdf?dl=1#page=2')).toBe('Annual Report.pdf');
    expect(pdfFilename('file:///C:/Users/me/paper.pdf')).toBe('paper.pdf');
    expect(pdfFilename('https://x.com/')).toBe('');
    expect(pdfFilename('not a url')).toBe('');
  });
});

import { afterEach, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { NeedsPermissionError } from '@/lib/page';
import { fetchPdf, MAX_PDF_BYTES, PdfDownloadError } from '@/lib/pdf';

const PDF_HEAD = new TextEncoder().encode('%PDF-1.7\n');

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(ch);
      c.close();
    },
  });
}

function mockFetch(impl: () => Promise<Response>) {
  vi.stubGlobal('fetch', vi.fn(impl));
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'no error';
  } catch (e) {
    return e instanceof PdfDownloadError ? e.code : e instanceof NeedsPermissionError ? 'needs_permission' : String(e);
  }
}

describe('fetchPdf', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    fakeBrowser.reset();
  });

  it('returns the bytes of a real PDF', async () => {
    mockFetch(async () => new Response(streamOf([PDF_HEAD, new Uint8Array(100)])));
    const buf = await fetchPdf('https://x.com/a.pdf');
    expect(buf.byteLength).toBe(PDF_HEAD.byteLength + 100);
  });

  it('rejects an HTML page served at a .pdf URL', async () => {
    mockFetch(async () => new Response('<html><body>Please sign in</body></html>'));
    expect(await codeOf(fetchPdf('https://x.com/a.pdf'))).toBe('not_pdf');
  });

  it('enforces the size cap from Content-Length and while streaming', async () => {
    mockFetch(async () => new Response('x', { headers: { 'content-length': String(MAX_PDF_BYTES + 1) } }));
    expect(await codeOf(fetchPdf('https://x.com/a.pdf'))).toBe('pdf_too_large');
    const big = new Uint8Array(8 * 1024 * 1024);
    mockFetch(async () => new Response(streamOf([PDF_HEAD, big, big, big, big]))); // 32 MB, no length header
    expect(await codeOf(fetchPdf('https://x.com/a.pdf'))).toBe('pdf_too_large');
  });

  it('maps HTTP errors', async () => {
    mockFetch(async () => new Response('no', { status: 403 }));
    expect(await codeOf(fetchPdf('https://x.com/a.pdf'))).toBe('download_denied');
    mockFetch(async () => new Response('gone', { status: 404 }));
    expect(await codeOf(fetchPdf('https://x.com/a.pdf'))).toBe('download_failed');
  });

  it('asks for site access when a network error comes without permission', async () => {
    mockFetch(async () => {
      throw new TypeError('Failed to fetch');
    });
    vi.spyOn(fakeBrowser.permissions, 'contains').mockResolvedValue(false as never);
    expect(await codeOf(fetchPdf('https://x.com/a.pdf'))).toBe('needs_permission');
    vi.spyOn(fakeBrowser.permissions, 'contains').mockResolvedValue(true as never);
    expect(await codeOf(fetchPdf('https://x.com/a.pdf'))).toBe('download_failed');
  });

  it('needs the file-access setting for local PDFs', async () => {
    (fakeBrowser.extension as unknown as { isAllowedFileSchemeAccess: () => Promise<boolean> }).isAllowedFileSchemeAccess = async () =>
      false;
    expect(await codeOf(fetchPdf('file:///C:/docs/a.pdf'))).toBe('file_access');
  });
});
