// The panel's side of reading a chat (entrypoints/chat.ts runs in the tab): start it, hear its progress, stop it.
import type { CaptureOptions, CaptureResult } from '@/entrypoints/chat';

export const CHAT_LIMITS: CaptureOptions = { maxMessages: 2000, maxMs: 45_000 };

export async function captureChatInTab(
  tabId: number,
  onProgress?: (count: number) => void,
  opts: CaptureOptions = CHAT_LIMITS,
): Promise<CaptureResult> {
  const listener = (msg: unknown, sender: { tab?: { id?: number } }) => {
    const m = msg as { type?: string; count?: number };
    if (m?.type === 'askthepage:chat-progress' && sender.tab?.id === tabId && typeof m.count === 'number') onProgress?.(m.count);
  };
  browser.runtime.onMessage.addListener(listener);
  try {
    await browser.scripting.executeScript({ target: { tabId }, files: ['/chat.js'] });
    const [res] = await browser.scripting.executeScript({
      target: { tabId },
      func: (o: CaptureOptions) => (window as unknown as { __askthepageChat: (o: CaptureOptions) => Promise<unknown> }).__askthepageChat(o),
      args: [opts],
    });
    if (!res?.result) throw new Error("The chat couldn't be read.");
    return res.result as CaptureResult;
  } finally {
    browser.runtime.onMessage.removeListener(listener);
  }
}

export async function stopChatCapture(tabId: number): Promise<void> {
  await browser.scripting
    .executeScript({
      target: { tabId },
      func: () => void ((window as unknown as { __askthepageChatStop?: boolean }).__askthepageChatStop = true),
    })
    .catch(() => undefined);
}
