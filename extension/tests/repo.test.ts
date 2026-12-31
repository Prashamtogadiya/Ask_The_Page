import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { archiveUrls, downloadArchive, MAX_ARCHIVE_BYTES, originsFor, RepoDownloadError, repoFromUrl } from '@/lib/repo';

describe('which pages are repositories', () => {
  it.each([
    ['https://github.com/acme/demo', { forge: 'github', host: 'github.com', path: 'acme/demo', ref: '', origin: 'https://github.com' }],
    [
      'https://github.com/acme/demo/tree/dev/src',
      { forge: 'github', host: 'github.com', path: 'acme/demo', ref: 'dev', origin: 'https://github.com' },
    ],
    [
      'https://github.com/acme/demo/blob/v1.2/README.md#L3',
      { forge: 'github', host: 'github.com', path: 'acme/demo', ref: 'v1.2', origin: 'https://github.com' },
    ],
    [
      'https://github.com/acme/demo/issues/12',
      { forge: 'github', host: 'github.com', path: 'acme/demo', ref: '', origin: 'https://github.com' },
    ],
    [
      'https://gitlab.com/group/sub/proj/-/tree/main',
      { forge: 'gitlab', host: 'gitlab.com', path: 'group/sub/proj', ref: 'main', origin: 'https://gitlab.com' },
    ],
    [
      'https://git.corp.example/team/api/-/blob/release/x.py',
      { forge: 'gitlab', host: 'git.corp.example', path: 'team/api', ref: 'release', origin: 'https://git.corp.example' },
    ],
    ['https://gitlab.com/group/proj', { forge: 'gitlab', host: 'gitlab.com', path: 'group/proj', ref: '', origin: 'https://gitlab.com' }],
  ])('%s', (url, want) => {
    expect(repoFromUrl(url)).toEqual(want);
  });

  it.each([
    'https://github.com/settings/profile',
    'https://github.com/acme',
    'https://github.com/marketplace/x',
    'http://github.com/acme/demo', // not https
    'https://example.com/acme/demo',
    'https://gitlab.com/explore/projects',
    'https://git.corp.example/team/api', // a self-managed root page: can't tell a group from a project
    'not a url',
  ])('not a repository: %s', (url) => {
    expect(repoFromUrl(url)).toBeNull();
  });

  it('knows where the archive is and which sites it needs', () => {
    const gh = repoFromUrl('https://github.com/acme/demo/tree/dev')!;
    expect(archiveUrls(gh)).toEqual([
      'https://github.com/acme/demo/archive/dev.tar.gz',
      'https://github.com/acme/demo/archive/HEAD.tar.gz',
    ]);
    expect(originsFor(gh)).toEqual(['https://github.com/*', 'https://codeload.github.com/*']);
    const gl = repoFromUrl('https://gitlab.com/g/p/-/tree/main')!;
    expect(archiveUrls(gl)[0]).toBe('https://gitlab.com/g/p/-/archive/main/p-main.tar.gz');
    expect(originsFor(gl)).toEqual(['https://gitlab.com/*']);
  });
});

describe('downloading the archive with the browser', () => {
  const target = repoFromUrl('https://github.com/acme/demo/tree/feature/x')!;
  beforeEach(() => {
    fakeBrowser.reset();
    vi.spyOn(fakeBrowser.permissions, 'contains').mockResolvedValue(true as never);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('needs the site permission first', async () => {
    vi.spyOn(fakeBrowser.permissions, 'contains').mockResolvedValue(false as never);
    await expect(downloadArchive(target)).rejects.toMatchObject({ code: 'permission' });
  });

  it('falls back to the default branch when the ref has no archive, with the browser session', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return url.includes('/HEAD') ? new Response(new Uint8Array([1, 2, 3])) : new Response('no', { status: 404 });
    });
    const got = await downloadArchive(target);
    expect(new Uint8Array(got.bytes)).toEqual(new Uint8Array([1, 2, 3]));
    expect(got.ref).toBe('');
    expect(calls.map((c) => c[0])).toEqual([
      'https://github.com/acme/demo/archive/feature.tar.gz',
      'https://github.com/acme/demo/archive/HEAD.tar.gz',
    ]);
    expect(calls.every(([, init]) => init?.credentials === 'include')).toBe(true); // the user's own access
  });

  it('stops reading at the size limit, declared or streamed', async () => {
    vi.stubGlobal('fetch', async () => new Response('x', { headers: { 'content-length': String(MAX_ARCHIVE_BYTES + 1) } }));
    await expect(downloadArchive(target)).rejects.toMatchObject({ code: 'too_large' });
    const chunk = new Uint8Array(8 * 1024 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += 1;
        if (sent > 20) c.close();
        else c.enqueue(chunk);
      },
    });
    vi.stubGlobal('fetch', async () => new Response(stream));
    await expect(downloadArchive(target)).rejects.toBeInstanceOf(RepoDownloadError);
    expect(sent).toBeLessThan(12); // cancelled soon after 64 MB, not read to the end
  });

  it('says so when neither the ref nor the default branch exists (or the browser has no access)', async () => {
    vi.stubGlobal('fetch', async () => new Response('no', { status: 404 }));
    await expect(downloadArchive(target)).rejects.toMatchObject({ code: 'not_found' });
  });
});
