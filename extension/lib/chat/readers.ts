// Readers: a chat page's DOM → messages. One per site, plus a generic one for any page
// that looks like a conversation. Pure functions over a Document (unit tested with saved structures; the sites
// change their markup now and then, so every reader falls back where it can and returns what it could read).
//
// Built on the structure these sites use (checked 2026-12-29 from public descriptions, not from anyone's account):
//   WhatsApp Web  [data-id] messages; data-pre-plain-text="[14:03, 20/12/2026] Riya: " carries time and sender
//   Slack         [data-qa="message_container"]; a.c-timestamp[data-ts] (unix); sender only on a run's first message
//   Telegram Web  K: .bubble[data-mid][data-timestamp]; A: .Message[data-message-id] under date groups
//   Gmail         div.adn[data-message-id] per email in a thread; span.gD[name] sender; span.g3[title] time

import type { ChatHint, ChatMessage, ChatSite } from './types';
import { fromUnix, inferDateOrder, parseClock, parseDateTime, parseDayLabel, splitWhatsAppStamp, whatsAppTime } from './time';

export interface ChatReader {
  site: ChatSite;
  /** Does this page hold this site's conversation? (by its address, or by its structure) */
  matches(doc: Document, url: string): boolean;
  title(doc: Document): string;
  read(doc: Document): ChatMessage[]; // in page order (oldest first)
  /** The element that scrolls the messages (older ones load when it reaches the top). None: everything is there. */
  scroller?(doc: Document): Element | null;
  /** Before reading: e.g. Gmail's "Expand all". */
  prepare?(doc: Document): Promise<void>;
}

// ---------------------------------------------------------------- text helpers
const BLOCK = new Set(['DIV', 'P', 'LI', 'TR', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'ARTICLE']);

/** An element's text as a reader would see it: emoji images as their characters, line breaks kept, the parts
 *  in `drop` (timestamps, reactions, quoted replies…) left out. Works without layout (no innerText in tests). */
export function visibleText(el: Element | null | undefined, drop: string[] = []): string {
  if (!el) return '';
  const copy = el.cloneNode(true) as Element;
  for (const sel of drop) copy.querySelectorAll(sel).forEach((x) => x.remove());
  copy.querySelectorAll('[aria-hidden="true"]:not(img)').forEach((x) => x.remove());
  copy.querySelectorAll('img[alt]').forEach((img) => img.replaceWith(copy.ownerDocument.createTextNode(img.getAttribute('alt') ?? '')));
  copy.querySelectorAll('br').forEach((br) => br.replaceWith(copy.ownerDocument.createTextNode('\n')));
  copy.querySelectorAll('*').forEach((x) => {
    if (!BLOCK.has(x.tagName)) return;
    x.before(copy.ownerDocument.createTextNode('\n')); // a block starts and ends a line
    x.append(copy.ownerDocument.createTextNode('\n'));
  });
  return (copy.textContent ?? '')
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

const text1 = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const attr = (el: Element | null | undefined, name: string) => el?.getAttribute(name)?.trim() || '';

/** The first scrollable ancestor of `el` (or itself): where "load older messages" happens by scrolling up. */
function findScroller(el: Element | null): Element | null {
  for (let cur = el; cur; cur = cur.parentElement) {
    const view = cur.ownerDocument.defaultView;
    const style = view?.getComputedStyle(cur);
    if (style && /(auto|scroll)/.test(style.overflowY) && cur.scrollHeight > cur.clientHeight) return cur;
  }
  return null;
}

const host = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

// ---------------------------------------------------------------- WhatsApp Web
export const whatsapp: ChatReader = {
  site: 'whatsapp',
  matches: (doc, url) => host(url) === 'web.whatsapp.com' || !!doc.querySelector('[data-id] [data-pre-plain-text]'),
  title: (doc) =>
    attr(doc.querySelector('#main header [title]'), 'title') ||
    text1(doc.querySelector('#main header span[dir="auto"]')) ||
    'WhatsApp chat',
  read(doc) {
    // a message: the outermost [data-id] holding a stamp (nested [data-id]s exist for quoted messages)
    const items = [...doc.querySelectorAll('[data-id]')].filter(
      (el) => el.querySelector('[data-pre-plain-text]') && !el.parentElement?.closest('[data-id] [data-pre-plain-text]'),
    );
    const stamps = items.map((el) => splitWhatsAppStamp(attr(el.querySelector('[data-pre-plain-text]'), 'data-pre-plain-text')));
    const order = inferDateOrder(stamps.flatMap((s) => (s ? [s.date] : [])));
    const out: ChatMessage[] = [];
    items.forEach((el, i) => {
      const s = stamps[i];
      if (!s) return;
      const id = attr(el, 'data-id');
      const quote = el.querySelector('[aria-label*="uoted" i], [data-testid="quoted-message"]');
      const body = el.querySelector('[data-pre-plain-text] .selectable-text') ?? el.querySelector('[data-pre-plain-text]');
      const text = visibleText(body, ['[aria-label*="uoted" i]', '[data-testid="quoted-message"]']);
      const attachments = [
        ...(el.querySelector('img[src^="blob:"]') ? ['image'] : []),
        ...(el.querySelector('video') ? ['video'] : []),
        ...(el.querySelector('[data-testid="audio-play"], audio') ? ['voice message'] : []),
      ];
      if (!text && !attachments.length) return;
      const quoted = quote ? visibleText(quote).split('\n') : [];
      out.push({
        id,
        sender: s.sender,
        from_me: id.startsWith('true_'),
        time: whatsAppTime(s.clock, s.date, order),
        time_text: `${s.clock}, ${s.date}`,
        text,
        ...(quoted.length
          ? { reply_to: quoted.length > 1 ? { sender: quoted[0], text: quoted.slice(1).join(' ') } : { text: quoted[0]! } }
          : {}),
        ...(attachments.length ? { attachments } : {}),
        ...mentionsIn(text),
      });
    });
    return out;
  },
  scroller: (doc) =>
    findScroller(doc.querySelector('#main [data-id]')) ?? doc.querySelector('#main [role="application"]')?.parentElement ?? null,
};

/** "@Riya Sharma" mentions are plain text in most chats: names after @ (one or two words). */
function mentionsIn(text: string): { mentions?: string[] } {
  const found = [...text.matchAll(/(?:^|\s)@([\p{L}\p{N}_.+-]{2,30}(?: [\p{Lu}][\p{L}]{1,20})?)/gu)].map((m) => m[1]!.trim());
  return found.length ? { mentions: [...new Set(found)] } : {};
}

// ---------------------------------------------------------------- Slack
export const slack: ChatReader = {
  site: 'slack',
  matches: (doc, url) => /(^|\.)slack\.com$/.test(host(url)) || !!doc.querySelector('[data-qa="message_container"]'),
  title: (doc) =>
    text1(doc.querySelector('[data-qa="channel_name"]')) ||
    text1(doc.querySelector('.p-view_header__channel_title')) ||
    doc.title.replace(/\s*\|.*$/, '') ||
    'Slack conversation',
  read(doc) {
    const out: ChatMessage[] = [];
    let lastSender = '';
    let lastSenderId = '';
    for (const item of doc.querySelectorAll('[data-qa="message_container"]')) {
      const ts = item.querySelector('a.c-timestamp[data-ts], [data-ts]');
      const id = attr(ts, 'data-ts') || attr(item.closest('[data-item-key]'), 'data-item-key');
      const nameEl = item.querySelector('[data-qa="message_sender_name"]');
      // a run of messages from one person shows the name on the first only
      const sender = text1(nameEl) || lastSender;
      const senderId = attr(item.querySelector('[data-message-sender]'), 'data-message-sender') || (nameEl ? '' : lastSenderId);
      lastSender = sender;
      lastSenderId = senderId;
      const body = item.querySelector('[data-qa="message-text"]') ?? item.querySelector('.c-message_kit__blocks');
      const text = visibleText(body);
      const files = [...item.querySelectorAll('[data-qa="file_name"], .c-file__title')].map((f) => `file: ${text1(f)}`);
      if (!id || !sender || (!text && !files.length)) continue;
      const mentions = [...item.querySelectorAll('[data-member-label], .c-member_slug')].map((m) => text1(m).replace(/^@/, ''));
      out.push({
        id,
        sender,
        ...(senderId ? { sender_id: senderId } : {}),
        time: fromUnix(id),
        time_text: attr(ts, 'aria-label') || text1(ts),
        text,
        ...(mentions.length ? { mentions: [...new Set(mentions)] } : {}),
        ...(files.length ? { attachments: files } : {}),
      });
    }
    return out;
  },
  scroller: (doc) =>
    doc.querySelector('[data-qa="message_pane"] .c-virtual_list__scroll_container') ??
    findScroller(doc.querySelector('[data-qa="message_container"]')),
};

// ---------------------------------------------------------------- Telegram Web (K and A versions)
export const telegram: ChatReader = {
  site: 'telegram',
  matches: (doc, url) =>
    host(url) === 'web.telegram.org' || !!doc.querySelector('.bubble[data-mid][data-timestamp], .Message[data-message-id]'),
  title: (doc) =>
    text1(doc.querySelector('.chat-info .peer-title')) ||
    text1(doc.querySelector('.ChatInfo .fullName, .ChatInfo .title h3')) ||
    'Telegram chat',
  read(doc) {
    return doc.querySelector('.bubble[data-mid]') ? readTelegramK(doc) : readTelegramA(doc);
  },
  scroller: (doc) => findScroller(doc.querySelector('.bubble[data-mid], .Message[data-message-id]')),
};

function readTelegramK(doc: Document): ChatMessage[] {
  const chat = telegram.title(doc);
  const out: ChatMessage[] = [];
  for (const b of doc.querySelectorAll('.bubble[data-mid]')) {
    if (b.classList.contains('service')) continue; // "X joined the group"
    const group = b.closest('.bubbles-group');
    const out_ = b.classList.contains('is-out');
    const sender = out_ ? 'You' : text1(group?.querySelector('.name .peer-title, .name')) || text1(b.querySelector('.name')) || chat;
    const reply = b.querySelector('.reply');
    const text = visibleText(b.querySelector('.message'), ['.time', '.reactions', '.reply', '.name', '.time-inner']);
    if (!text) continue;
    out.push({
      id: attr(b, 'data-mid'),
      sender,
      from_me: out_,
      time: fromUnix(attr(b, 'data-timestamp')),
      time_text: text1(b.querySelector('.time-inner, .time')),
      text,
      ...(reply
        ? { reply_to: { sender: text1(reply.querySelector('.reply-title')), text: text1(reply.querySelector('.reply-subtitle')) } }
        : {}),
      ...mentionsIn(text),
    });
  }
  return out;
}

function readTelegramA(doc: Document, now = new Date()): ChatMessage[] {
  const chat = telegram.title(doc);
  const out: ChatMessage[] = [];
  let lastSender = '';
  for (const m of doc.querySelectorAll('.Message[data-message-id]')) {
    const own = m.classList.contains('own');
    const name = text1(m.querySelector('.message-title-name, .sender-title'));
    const sender = own ? 'You' : name || (m.closest('.sender-group-container') ? lastSender : chat);
    if (!own) lastSender = sender;
    const dayLabel = text1(m.closest('.message-date-group')?.querySelector('.sticky-date'));
    const clock = text1(m.querySelector('.message-time'));
    const day = dayLabel ? parseDayLabel(dayLabel, now) : null;
    const c = parseClock(clock);
    const time = day && c ? new Date(day[0], day[1] - 1, day[2], c[0], c[1]).toISOString() : null;
    const embedded = m.querySelector('.EmbeddedMessage');
    const text = visibleText(m.querySelector('.text-content'), ['.MessageMeta', '.Reactions']);
    if (!text) continue;
    out.push({
      id: attr(m, 'data-message-id'),
      sender,
      from_me: own,
      time,
      time_text: [dayLabel, clock].filter(Boolean).join(' '),
      text,
      ...(embedded
        ? {
            reply_to: {
              sender: text1(embedded.querySelector('.embedded-sender')),
              text: text1(embedded.querySelector('.embedded-text-wrapper')),
            },
          }
        : {}),
      ...mentionsIn(text),
    });
  }
  return out;
}

// ---------------------------------------------------------------- Gmail (one email thread)
export const gmail: ChatReader = {
  site: 'gmail',
  matches: (doc, url) => host(url) === 'mail.google.com' && !!doc.querySelector('div.adn[data-message-id], [data-legacy-message-id]'),
  title: (doc) => text1(doc.querySelector('h2.hP')) || 'Email thread',
  async prepare(doc) {
    // a long thread shows the middle emails collapsed: open them all, as the reader would
    const expand = doc.querySelector<HTMLElement>('[aria-label="Expand all"][role="button"], [data-tooltip="Expand all"]');
    if (expand) {
      expand.click();
      await new Promise((r) => setTimeout(r, 800));
    }
  },
  read(doc) {
    const out: ChatMessage[] = [];
    for (const m of doc.querySelectorAll('div.adn[data-message-id], div[data-legacy-message-id]')) {
      const body = m.querySelector('div.a3s');
      if (!body) continue; // still collapsed
      const from = m.querySelector('span.gD');
      const stamp = m.querySelector('span.g3');
      const timeText = attr(stamp, 'title') || text1(stamp);
      const files = [...m.querySelectorAll('span.aV3')].map((f) => `file: ${text1(f)}`);
      const text = visibleText(body, ['.gmail_quote', '.gmail_extra', 'blockquote', '.yj6qo', '.adL > .im']); // not the quoted history
      if (!text && !files.length) continue;
      out.push({
        id: attr(m, 'data-message-id') || attr(m, 'data-legacy-message-id'),
        sender: attr(from, 'name') || text1(from) || 'Unknown sender', // the name only: the address stays in the page
        time: parseDateTime(timeText),
        time_text: timeText,
        text,
        ...(files.length ? { attachments: files } : {}),
      });
    }
    return out;
  },
};

// ---------------------------------------------------------------- any other conversation-like page
// Not headings: an article's subheadings ("Tokenization", "Cost") are not people (Wikipedia read as a chat, 2026-12-29)
const NAME_SEL = '[class*="author" i], [class*="sender" i], [class*="username" i], [class*="user-name" i], [class*="name" i], strong, b';
// 14:03, 2:03 PM, 2.03 pm: not 1.58 (a decimal) on its own
const CLOCK = /\b(?:\d{1,2}:\d{2}(?:\s*[ap]\.?m\.?)?|\d{1,2}\.\d{2}\s*[ap]\.?m\.?)(?![\d.])/i;

/** Finds a list of at least 5 sibling blocks that each have a short name and some text (and usually a time):
 *  forums, comment threads, support chats, exported transcripts. */
const generic: ChatReader = {
  site: 'generic',
  matches: (doc) => readGeneric(doc).length >= 5,
  title: (doc) => doc.title || 'Conversation',
  read: (doc) => readGeneric(doc),
  scroller: (doc) => findScroller(genericContainer(doc)?.firstElementChild ?? null),
};

function genericParts(el: Element): { sender: string; time: string | null; timeText: string; text: string } | null {
  const all = el.textContent ?? '';
  if (all.length < 3 || all.length > 20_000) return null;
  const nameEl = el.querySelector(NAME_SEL);
  const sender = text1(nameEl);
  if (!sender || sender.length > 60 || sender.split(' ').length > 6) return null;
  const timeEl = el.querySelector('time');
  const stamp = attr(timeEl, 'datetime');
  const timeText = stamp || text1(timeEl) || (all.match(CLOCK)?.[0] ?? '');
  const parsed = stamp ? new Date(stamp) : null;
  const iso = parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : timeText ? parseDateTime(timeText) : null;
  let text = visibleText(el, [
    NAME_SEL.split(', ')
      .filter((s) => !/^(strong|b)$/.test(s))
      .join(', '),
    'time',
  ]);
  if (text.startsWith(sender)) text = text.slice(sender.length).replace(/^[\s:–-]+/, ''); // a bold name kept in the text
  text = text.trim();
  if (!text || text.length < 2) return null;
  return { sender, time: iso, timeText, text };
}

/** Cheap first look at a block: a short name-like element and some text (no copying). */
const looksLikeMessage = (k: Element) => {
  const n = (k.textContent ?? '').length;
  return n > 3 && n < 20_000 && !!k.querySelector(NAME_SEL);
};

/** The element whose children are the messages. Bounded: it runs on every page the panel reads, so it gives up
 *  after `budgetMs` (a page that big is rarely a chat; the known sites have their own readers). */
function genericContainer(doc: Document, budgetMs = 60): Element | null {
  const start = performance.now();
  let best: Element | null = null;
  let bestCount = 0;
  for (const parent of doc.querySelectorAll('body, body *')) {
    if (performance.now() - start > budgetMs) break;
    const n = parent.childElementCount;
    if (n < 5 || n > 3000 || n <= bestCount) continue;
    const kids = [...parent.children];
    if (kids.slice(0, 8).filter(looksLikeMessage).length < 5) continue; // most of the first few must look right
    const ok = kids.filter((k) => looksLikeMessage(k) && genericParts(k)).length;
    if (ok >= 5 && ok / n >= 0.6 && ok > bestCount) {
      best = parent;
      bestCount = ok;
    }
  }
  return best;
}

/** A short fingerprint of some text (cyrb53). */
function hash(s: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

const MADE_UP_ID = /^(?::|«|_r_|ember\d|radix-|headlessui-|mui-|yui_|ext-|\d{1,3}$)/i; // numbered as the page draws: another one next time

/** What makes this message itself, whatever its place in the page: chat apps take messages out of the page and put
 *  them back as you scroll, so its position (which this once was: 44 messages of a Teams chat were read as 206,
 *  2026-12-29) says nothing. In order: a time to the millisecond with its sender; the page's own id; what it says. */
function idOf(el: Element, p: { sender: string; time: string | null; timeText: string; text: string }): string {
  if (p.time && !p.time.endsWith('.000Z')) return `g${hash(`${p.sender}\n${p.time}`)}`;
  const own = attr(el, 'id') || attr(el, 'data-id');
  if (own && !MADE_UP_ID.test(own)) return own;
  return `g${hash(`${p.sender}\n${p.time ?? p.timeText}\n${p.text}`)}`;
}

function readGeneric(doc: Document): ChatMessage[] {
  const box = genericContainer(doc);
  if (!box) return [];
  const out: ChatMessage[] = [];
  [...box.children].forEach((k) => {
    const p = genericParts(k);
    if (!p) return;
    out.push({ id: idOf(k, p), sender: p.sender, time: p.time, time_text: p.timeText, text: p.text, ...mentionsIn(p.text) });
  });
  // the same words from the same person in the same minute ("ok", "ok"): told apart by counting from the newest, the
  // end that stays put while older messages load above
  const times = new Map<string, number>();
  for (const m of [...out].reverse()) {
    const n = (times.get(m.id) ?? 0) + 1;
    times.set(m.id, n);
    if (n > 1) m.id = `${m.id}~${n}`;
  }
  return looksLikeConversation(out) ? out : [];
}

/** What sets a conversation apart from an article, a menu or a list of links (all made of repeated blocks too):
 *  at least two people, who each speak more than once on average; most messages have a time; and messages are
 *  short, not whole sections. */
function looksLikeConversation(msgs: ChatMessage[]): boolean {
  const people = new Set(msgs.map((m) => m.sender)).size;
  if (people < 2 || msgs.length < people * 1.5) return false;
  if (msgs.filter((m) => m.time || m.time_text).length < msgs.length * 0.6) return false;
  const lengths = msgs.map((m) => m.text.length).sort((a, b) => a - b);
  return (lengths[Math.floor(lengths.length / 2)] ?? 0) <= 600;
}

// ---------------------------------------------------------------- choosing a reader
const SITES: ChatReader[] = [whatsapp, slack, telegram, gmail];

/** The reader for this page: a known site that has messages showing, else the generic one if the page reads as a
 *  conversation, else none. */
export function readerFor(doc: Document, url: string): ChatReader | null {
  for (const r of SITES) if (r.matches(doc, url) && r.read(doc).length) return r;
  return generic.matches(doc, url) ? generic : null;
}

/** The hint the page reader reports (lib/page.ts): what's showing now, without scrolling. */
export function chatHint(doc: Document, url: string): ChatHint | null {
  const r = readerFor(doc, url);
  if (!r) return null;
  return { site: r.site, title: r.title(doc), visible: r.read(doc).length };
}

/** Senders by number of messages (most first). */
export function participantsOf(messages: ChatMessage[]): string[] {
  const n = new Map<string, number>();
  for (const m of messages) n.set(m.sender, (n.get(m.sender) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1]).map(([s]) => s);
}
