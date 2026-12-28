// Ask about a repository's code (PROJECT_PLAN.md §25.2): GitHub and GitLab (also self-managed) repository pages.
//
// The archive is downloaded HERE, by the extension, with the browser's own access: public repositories, and private
// ones the user can open, with no token. Chrome asks once per site for permission to read it. The archive is then
// uploaded to the backend, which indexes it as a background job.

export interface RepoTarget {
  forge: 'github' | 'gitlab';
  host: string; // github.com, gitlab.com, git.company.com
  path: string; // owner/name; GitLab: group/subgroup/name
  ref: string; // the branch, tag or commit in the URL; '' = the default branch
  origin: string; // https://github.com, https://git.company.com
}

// first path segments on github.com that are never a user or organization
const GITHUB_RESERVED = new Set([
  'about', 'apps', 'codespaces', 'collections', 'enterprise', 'explore', 'features', 'issues', 'login', 'logout',
  'marketplace', 'new', 'notifications', 'orgs', 'organizations', 'pricing', 'pulls', 'search', 'settings',
  'sponsors', 'topics', 'trending', 'users', 'site', 'security', 'customer-stories', 'readme', 'team', 'solutions',
]); // prettier-ignore
const SEGMENT = /^[A-Za-z0-9._-]+$/;

/** The repository a page belongs to, or null. GitHub: any page of a repository; GitLab: code views (`/-/tree/…`,
 *  `/-/blob/…`), and on gitlab.com also a project's front page. */
export function repoFromUrl(raw: string | undefined): RepoTarget | null {
  let u: URL;
  try {
    u = new URL(raw ?? '');
  } catch {
    return null;
  }
  // the end-to-end build treats its local test site as a GitLab (e2e/serve.mjs); removed from real builds
  const testForge = import.meta.env.MODE === 'e2e' && u.origin === 'http://127.0.0.1:8788';
  if (u.protocol !== 'https:' && !testForge) return null;
  const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (u.hostname === 'github.com') {
    const [owner, name, view, ref] = parts;
    if (!owner || !name || GITHUB_RESERVED.has(owner.toLowerCase())) return null;
    if (!SEGMENT.test(owner) || !SEGMENT.test(name) || name === '.git') return null;
    const refFromView = (view === 'tree' || view === 'blob' || view === 'commit') && ref ? ref : '';
    return {
      forge: 'github',
      host: 'github.com',
      path: `${owner}/${name.replace(/\.git$/, '')}`,
      ref: refFromView,
      origin: 'https://github.com',
    };
  }
  const dash = parts.indexOf('-');
  if (dash >= 2 && ['tree', 'blob', 'commit'].includes(parts[dash + 1] ?? '')) {
    const path = parts.slice(0, dash);
    if (!path.every((p) => SEGMENT.test(p))) return null;
    return { forge: 'gitlab', host: u.host, path: path.join('/'), ref: parts[dash + 2] ?? '', origin: u.origin };
  }
  if (u.hostname === 'gitlab.com' && parts.length >= 2 && dash === -1 && parts.length <= 6) {
    if (!parts.every((p) => SEGMENT.test(p)) || ['explore', 'users', 'dashboard', 'help'].includes(parts[0]!)) return null;
    return { forge: 'gitlab', host: 'gitlab.com', path: parts.join('/'), ref: '', origin: 'https://gitlab.com' };
  }
  return null;
}

/** The origins the archive download needs (GitHub redirects archives to codeload.github.com). */
export function originsFor(t: RepoTarget): string[] {
  return t.forge === 'github' ? ['https://github.com/*', 'https://codeload.github.com/*'] : [`${t.origin}/*`];
}

/** Archive URLs to try, best first: the ref in the URL, then the default branch. */
export function archiveUrls(t: RepoTarget): string[] {
  const refs = [...new Set([t.ref, 'HEAD'].filter(Boolean))];
  if (t.forge === 'github') return refs.map((r) => `https://github.com/${t.path}/archive/${encodeURIComponent(r)}.tar.gz`);
  const name = t.path.split('/').pop()!;
  return refs.map((r) => `${t.origin}/${t.path}/-/archive/${encodeURIComponent(r)}/${name}-${encodeURIComponent(r)}.tar.gz`);
}

export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024; // the backend's limit for /v1/repos/upload

export class RepoDownloadError extends Error {
  constructor(
    message: string,
    readonly code: 'permission' | 'not_found' | 'too_large' | 'failed',
  ) {
    super(message);
  }
}

/** Download the repository archive with the browser's own access (cookies of the site, if the user is signed in).
 *  Reads at most MAX_ARCHIVE_BYTES, as it streams in. */
export async function downloadArchive(
  t: RepoTarget,
  onProgress?: (bytes: number) => void,
  signal?: AbortSignal,
): Promise<{ bytes: ArrayBuffer; ref: string }> {
  if (!(await browser.permissions.contains({ origins: originsFor(t) })))
    throw new RepoDownloadError(`Allow AskThePage to read ${t.host} first.`, 'permission');
  let last = 0;
  for (const url of archiveUrls(t)) {
    const res = await fetch(url, { credentials: 'include', signal }).catch(() => null);
    if (!res) throw new RepoDownloadError(`Couldn't reach ${t.host}.`, 'failed');
    last = res.status;
    if (res.status === 404 || res.status === 406) continue; // that ref doesn't exist as an archive: next
    if (!res.ok || !res.body) throw new RepoDownloadError(`${t.host} refused the download (HTTP ${res.status}).`, 'failed');
    const declared = Number(res.headers.get('content-length') ?? 0);
    if (declared > MAX_ARCHIVE_BYTES) throw tooLarge(declared);
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ARCHIVE_BYTES) {
        await reader.cancel();
        throw tooLarge(total);
      }
      parts.push(value);
      onProgress?.(total);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.byteLength;
    }
    return { bytes: out.buffer, ref: url.includes('/HEAD') ? '' : t.ref };
  }
  throw new RepoDownloadError(
    last === 404
      ? "That repository (or branch) wasn't found, or your browser isn't signed in to it."
      : `The download failed (HTTP ${last}).`,
    'not_found',
  );
}

function tooLarge(bytes: number): RepoDownloadError {
  return new RepoDownloadError(
    `That repository is too large to index here (${Math.round(bytes / 1024 / 1024)} MB; the limit is 64 MB compressed).`,
    'too_large',
  );
}
