// Reading what isn't plain HTML: a YouTube video (its transcript) and a PDF.
import { ApiError, extractPdf, getYoutubeTranscript, type PageBody } from './api';
import type { ChatHint } from './chat/types';
import type { LittleText } from './little-text';
import { type ActiveTab, sha256 } from './page';
import { fetchPdf, pdfFilename } from './pdf';
import { cleanVideoTitle } from './youtube';

export type PdfInfo = { pages: number; pagesRead: number; pagesWithText: number; truncated: boolean };

/** fallback: no transcript was available, so the page's own text (title, description) is used. */
export type VideoInfo = { durationS?: number; language?: string; generated?: boolean; fallback?: 'no_transcript' | 'blocked' };

export type PageExtra = { pdf?: PdfInfo; video?: VideoInfo; headings?: string[]; chat?: ChatHint; little?: LittleText };

export type PageRead = { body: PageBody; method: string; extra?: PageExtra };

/** Transcript via the backend; the title comes from YouTube (oEmbed), the tab title can lag behind. */
export async function readYoutube(t: ActiveTab, step: (s: string) => void): Promise<PageRead> {
  step('Getting the video transcript…');
  const tr = await getYoutubeTranscript(t.url, [navigator.language]);
  const body: PageBody = {
    url: tr.canonical_url,
    title: tr.title || cleanVideoTitle(t.title) || 'YouTube video',
    markdown: tr.markdown,
    content_hash: await sha256(tr.markdown),
    source_type: 'youtube',
    metadata: {
      method: 'youtube-transcript',
      video_id: tr.video_id,
      channel: tr.channel,
      language: tr.language_code,
      is_generated: tr.is_generated,
      duration_s: tr.duration_s,
    },
  };
  return {
    body,
    method: 'youtube',
    extra: { video: { durationS: tr.duration_s, language: tr.language, generated: tr.is_generated } },
  };
}

/** Download the PDF in the panel and have the backend turn it into Markdown (nothing stored yet). */
export async function readPdf(t: ActiveTab, step: (s: string) => void): Promise<PageRead> {
  step('Downloading the PDF…');
  const bytes = await fetchPdf(t.url);
  step('Reading the PDF…');
  let pdf;
  try {
    pdf = await extractPdf(bytes, pdfFilename(t.url));
  } catch (e) {
    if (e instanceof ApiError && e.code) throw new Error(e.message, { cause: e }); // already a clear, user-facing message
    throw e;
  }
  const url = t.url.split('#')[0] ?? t.url;
  const body: PageBody = {
    url,
    title: pdf.title || t.title,
    markdown: pdf.markdown,
    content_hash: await sha256(pdf.markdown),
    source_type: 'pdf',
    metadata: {
      method: 'pypdf',
      n_pages: pdf.n_pages,
      pages_read: pdf.pages_read,
      pages_with_text: pdf.pages_with_text,
      truncated: pdf.truncated,
    },
  };
  const info = { pages: pdf.n_pages, pagesRead: pdf.pages_read, pagesWithText: pdf.pages_with_text, truncated: pdf.truncated };
  return { body, method: 'pdf', extra: { pdf: info } };
}
