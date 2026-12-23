// Render-time output guard (week 6). Streamed answer text reaches the panel before the backend's own
// guard runs, so the panel itself never renders images and only makes links clickable when they point
// to the page's own site or to a cited source. Everything else is shown as plain text.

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

/** Is `href` an http(s) link to one of `allowedHosts` (or a subdomain of one)? */
export function isAllowedLink(href: string | undefined, allowedHosts: string[]): boolean {
  if (!href || !/^https?:\/\//i.test(href)) return false;
  const h = hostOf(href);
  return !!h && allowedHosts.some((a) => a && (h === a || h.endsWith(`.${a}`)));
}
