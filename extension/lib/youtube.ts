// YouTube: the backend fetches the transcript ("## m:ss" sections); citations seek the playing video.

const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtu.be']);
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** Same rules as the backend: watch?v=, youtu.be/, /shorts/, /live/, /embed/. */
export function youtubeVideoId(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol) || !HOSTS.has(u.hostname.toLowerCase())) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  let id: string | undefined;
  if (u.hostname.toLowerCase().endsWith('youtu.be')) id = parts[0];
  else if (u.pathname === '/watch') id = u.searchParams.get('v') ?? undefined;
  else if (parts.length >= 2 && ['shorts', 'live', 'embed'].includes(parts[0] ?? '')) id = parts[1];
  return id && VIDEO_ID.test(id) ? id : null;
}

export function fmtTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** Start time (seconds) of a transcript section, from a citation's section path ("3:20" or "1:02:05"). */
export function timeOfSection(headingPath: string): number | null {
  const last = (headingPath.split(' > ').pop() ?? '').trim();
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(last);
  if (!m) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** "(3) Video title - YouTube" → "Video title" */
export function cleanVideoTitle(tabTitle: string): string {
  return tabTitle
    .replace(/^\(\d+\)\s*/, '')
    .replace(/\s*-\s*YouTube$/, '')
    .trim();
}

/** Seeks the page's main video and plays it. Returns false if there is no video to seek. */
export async function seekVideo(tabId: number, seconds: number): Promise<boolean> {
  const [res] = await browser.scripting.executeScript({
    target: { tabId },
    // runs in the page: self-contained
    func: (s: number) => {
      const v = document.querySelector<HTMLVideoElement>('video.html5-main-video') ?? document.querySelector('video');
      if (!v) return false;
      v.currentTime = s;
      void v.play().catch(() => undefined);
      return true;
    },
    args: [seconds],
  });
  return res?.result === true;
}
