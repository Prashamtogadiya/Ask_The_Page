// Render-time output guard. Streamed answer text reaches the panel before the backend's own guard runs, so the
// panel itself never renders images, and a link is plain text until the finished answer lists it as safe: it was
// already on the page or in a cited source. An address the model made up could carry the user's words away.

export function hostOf(url?: string): string {
  try {
    return url ? new URL(url).hostname.toLowerCase().replace(/^www\./, '') : '';
  } catch {
    return '';
  }
}

/** A site's icon from Chrome's own favicon cache (the `favicon` permission): no request to the site. */
export function faviconUrl(pageUrl: string, size = 16): string {
  return `chrome-extension://${browser.runtime.id}/_favicon/?pageUrl=${encodeURIComponent(pageUrl)}&size=${size}`;
}

/** One spelling per address: the Markdown renderer encodes some letters, and bare links may come without https://. */
function address(url: string): string {
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `http://${url}`).href.replace(/^https?:\/\//, '');
  } catch {
    return '';
  }
}

/** Is `href` an http(s) link the backend found safe to open (DoneInfo.links)? */
export function isAllowedLink(href: string | undefined, links: string[] = []): boolean {
  if (!href || !/^https?:\/\//i.test(href)) return false;
  const wanted = address(href);
  return !!wanted && links.some((l) => address(l) === wanted);
}
