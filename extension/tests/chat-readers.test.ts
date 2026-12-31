import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeMessages } from '@/lib/chat/merge';
import { chatHint, gmail, participantsOf, readerFor, slack, telegram, visibleText, whatsapp } from '@/lib/chat/readers';

const page = (html: string) =>
  new DOMParser().parseFromString(`<!doctype html><html><head><title>T</title></head><body>${html}</body></html>`, 'text/html');
const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).toISOString();

// ---------------------------------------------------------------- WhatsApp Web
const WHATSAPP = `
<div id="main"><header><span dir="auto" title="Family">Family</span></header>
<div role="application">
  <div role="row"><div data-id="false_120363@g.us_3EB0A1_919876543210@c.us">
    <div class="copyable-text" data-pre-plain-text="[14:03, 20/12/2026] Riya Sharma: ">
      <span class="selectable-text copyable-text"><span>Dinner at 8? <img alt="🍕" class="emoji" src="x.png"></span></span>
    </div><span aria-hidden="true">14:03</span></div></div>
  <div role="row"><div data-id="true_120363@g.us_3EB0A2">
    <div class="copyable-text" data-pre-plain-text="[14:05, 20/12/2026] You: ">
      <div aria-label="Quoted message" role="button"><div><span>Riya Sharma</span></div><div><span>Dinner at 8?</span></div></div>
      <span class="selectable-text copyable-text"><span>Yes, see you @Amit</span></span>
    </div></div></div>
  <div role="row"><div data-id="false_120363@g.us_3EB0A3_919800000000@c.us"><img src="blob:https://web.whatsapp.com/1"></div></div>
  <div role="row"><div data-id="false_120363@g.us_3EB0A4_919876543210@c.us">
    <div class="copyable-text" data-pre-plain-text="[9:15, 21/12/2026] +91 98765 43210: ">
      <span class="selectable-text copyable-text"><span>Who is this?<br>New number</span></span>
    </div></div></div>
</div></div>`;

describe('WhatsApp Web', () => {
  const doc = page(WHATSAPP);
  const msgs = whatsapp.read(doc);

  it('reads sender, time and text from each message; a picture without a caption has no stamp and is skipped', () => {
    expect(msgs.map((m) => m.sender)).toEqual(['Riya Sharma', 'You', '+91 98765 43210']);
    expect(msgs[0]).toMatchObject({
      id: 'false_120363@g.us_3EB0A1_919876543210@c.us',
      from_me: false,
      text: 'Dinner at 8? 🍕',
      time: local(2026, 12, 20, 14, 3),
    });
    expect(msgs[2]!.text).toBe('Who is this?\nNew number'); // line breaks kept
    expect(msgs[2]!.time).toBe(local(2026, 12, 21, 9, 15)); // 20 and 21 > 12: day first
  });

  it('a reply knows what it quotes (and the quote is not part of its text); mentions; my own messages', () => {
    expect(msgs[1]).toMatchObject({
      from_me: true,
      text: 'Yes, see you @Amit',
      reply_to: { sender: 'Riya Sharma', text: 'Dinner at 8?' },
      mentions: ['Amit'],
    });
  });

  it('is found by its structure too (any address), with the chat name', () => {
    expect(readerFor(doc, 'http://127.0.0.1:8788/whatsapp.html')?.site).toBe('whatsapp');
    expect(chatHint(doc, 'https://web.whatsapp.com/')).toEqual({ site: 'whatsapp', title: 'Family', visible: 3 });
  });
});

// ---------------------------------------------------------------- Slack
const SLACK = `
<span data-qa="channel_name">deploys</span>
<div data-qa="message_pane"><div class="c-virtual_list__scroll_container">
  <div data-item-key="1735380000.000100"><div data-qa="message_container">
    <button data-qa="message_sender_name" data-message-sender="U01">Riya</button>
    <a class="c-timestamp" data-ts="1735380000.000100" aria-label="Dec 28th at 2:03:20 PM">2:03 PM</a>
    <div data-qa="message-text"><div class="p-rich_text_section">Deploy is done <span class="c-member_slug" data-member-label="@Amit">@Amit</span></div></div>
  </div></div>
  <div data-item-key="1735380060.000200"><div data-qa="message_container">
    <a class="c-timestamp" data-ts="1735380060.000200">2:04</a>
    <div data-qa="message-text">Please check the logs</div>
  </div></div>
  <div data-item-key="1735380120.000300"><div data-qa="message_container">
    <button data-qa="message_sender_name" data-message-sender="U02">Amit</button>
    <a class="c-timestamp" data-ts="1735380120.000300">2:05</a>
    <span data-qa="file_name">report.pdf</span>
  </div></div>
</div></div>`;

describe('Slack', () => {
  const msgs = slack.read(page(SLACK));
  it('carries the sender over a run of messages, takes times from the timestamp ids, files and mentions', () => {
    expect(msgs.map((m) => [m.sender, m.sender_id])).toEqual([
      ['Riya', 'U01'],
      ['Riya', 'U01'], // the run's second message shows no name
      ['Amit', 'U02'],
    ]);
    expect(msgs[0]).toMatchObject({
      id: '1735380000.000100',
      time: new Date(1735380000000.1).toISOString(),
      mentions: ['Amit'],
      text: 'Deploy is done @Amit',
    });
    expect(msgs[2]).toMatchObject({ text: '', attachments: ['file: report.pdf'] });
    expect(slack.title(page(SLACK))).toBe('deploys');
  });
});

// ---------------------------------------------------------------- Telegram Web
const TELEGRAM_K = `
<div class="chat-info"><span class="peer-title">Dev group</span></div>
<div class="bubbles-group">
  <div class="bubble is-group-first" data-mid="101" data-timestamp="1735380000"><div class="name"><span class="peer-title">Riya</span></div>
    <div class="message">Build passed <span class="time"><span class="time-inner">14:00</span></span></div></div>
  <div class="bubble" data-mid="102" data-timestamp="1735380060"><div class="message">
    <div class="reply"><div class="reply-title">Amit</div><div class="reply-subtitle">Is CI green?</div></div>Yes, all green<span class="time">14:01</span></div></div>
</div>
<div class="bubble service" data-mid="103" data-timestamp="1735380100"><div class="message">Amit joined the group</div></div>
<div class="bubbles-group"><div class="bubble is-out" data-mid="104" data-timestamp="1735380200"><div class="message">Great<span class="time">14:03</span></div></div></div>`;

const TELEGRAM_A = `
<div class="ChatInfo"><div class="fullName">Dev group</div></div>
<div class="message-date-group"><div class="sticky-date"><span>December 28</span></div>
  <div class="sender-group-container">
    <div class="Message" data-message-id="201"><div class="message-title-name">Riya</div>
      <div class="text-content">Hello team<span class="MessageMeta"><span class="message-time">14:00</span></span></div></div>
    <div class="Message" data-message-id="202"><div class="EmbeddedMessage"><div class="embedded-sender">Amit</div><div class="embedded-text-wrapper">Status?</div></div>
      <div class="text-content">All good<span class="MessageMeta"><span class="message-time">14:02</span></span></div></div>
  </div>
  <div class="Message own" data-message-id="203"><div class="text-content">Thanks<span class="MessageMeta"><span class="message-time">14:05</span></span></div></div>
</div>`;

describe('Telegram Web', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date(2026, 11, 29, 10, 0), toFake: ['Date'] }));
  afterEach(() => vi.useRealTimers());

  it('K version: the group name on each bubble, the time inside left out, replies, service lines skipped', () => {
    const msgs = telegram.read(page(TELEGRAM_K));
    expect(msgs.map((m) => [m.sender, m.text])).toEqual([
      ['Riya', 'Build passed'],
      ['Riya', 'Yes, all green'],
      ['You', 'Great'],
    ]);
    expect(msgs[1]!.reply_to).toEqual({ sender: 'Amit', text: 'Is CI green?' });
    expect(msgs[0]!.time).toBe(new Date(1735380000000).toISOString());
  });

  it('A version: the day from the date header, the time from the message, the sender carried over', () => {
    const msgs = telegram.read(page(TELEGRAM_A));
    expect(msgs.map((m) => [m.sender, m.text, m.time])).toEqual([
      ['Riya', 'Hello team', local(2026, 12, 28, 14, 0)],
      ['Riya', 'All good', local(2026, 12, 28, 14, 2)],
      ['You', 'Thanks', local(2026, 12, 28, 14, 5)],
    ]);
    expect(msgs[1]!.reply_to).toEqual({ sender: 'Amit', text: 'Status?' });
    expect(telegram.title(page(TELEGRAM_A))).toBe('Dev group');
  });
});

// ---------------------------------------------------------------- Gmail
const GMAIL = `
<h2 class="hP">Q4 budget</h2>
<div class="adn ads" data-message-id="#msg-f:1"><span class="gD" email="riya@example.com" name="Riya Sharma">Riya Sharma</span>
  <span class="g3" title="Mon, Dec 28, 2026, 2:03 PM">2:03 PM</span>
  <div class="a3s">Draft attached.<div class="gmail_quote">On Sun, Amit wrote: the old text</div></div><span class="aV3">budget.xlsx</span></div>
<div class="adn ads" data-message-id="#msg-f:2"><span class="gD" email="amit@example.com" name="Amit">Amit</span>
  <span class="g3" title="Mon, Dec 28, 2026, 3:10 PM"></span><div class="a3s">Looks good.<br>Approved.</div></div>
<div class="kv" data-legacy-message-id="x3"><span class="gD" name="Zoe">Zoe</span></div>`;

describe('Gmail', () => {
  const url = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQ';
  const doc = page(GMAIL);
  it('one message per email: the name (never the address), the time, the body without the quoted history', () => {
    const msgs = gmail.read(doc);
    expect(msgs.map((m) => m.sender)).toEqual(['Riya Sharma', 'Amit']); // Zoe's email is collapsed: not read
    expect(msgs[0]).toMatchObject({ text: 'Draft attached.', attachments: ['file: budget.xlsx'], time: local(2026, 12, 28, 14, 3) });
    expect(msgs[1]!.text).toBe('Looks good.\nApproved.');
    expect(JSON.stringify(msgs)).not.toContain('@example.com');
    expect(readerFor(doc, url)?.site).toBe('gmail');
    expect(gmail.title(doc)).toBe('Q4 budget');
  });
  it('only on Gmail itself (its markup alone proves nothing)', () => {
    expect(gmail.matches(doc, 'https://example.com/')).toBe(false);
  });
});

// ---------------------------------------------------------------- generic
describe('any conversation-like page', () => {
  const people = ['alice', 'bob', 'carol', 'alice', 'bob', 'alice'];
  const forum = page(
    `<h1>Thread</h1><ul class="comments">${people
      .map(
        (p, i) =>
          `<li id="c${i}"><span class="author">${p}</span><time datetime="2026-12-28T1${i}:00:00Z">Dec 28</time><p>Comment number ${i} from ${p}</p></li>`,
      )
      .join('')}</ul>`,
  );

  it('a list of blocks with a name, a time and text reads as a conversation', () => {
    const r = readerFor(forum, 'https://forum.example/t/1');
    expect(r?.site).toBe('generic');
    const msgs = r!.read(forum);
    expect(msgs).toHaveLength(6);
    expect(msgs[0]).toMatchObject({ id: 'c0', sender: 'alice', text: 'Comment number 0 from alice', time: '2026-12-28T10:00:00.000Z' });
    expect(participantsOf(msgs)).toEqual(['alice', 'bob', 'carol']);
  });

  it('an ordinary article is not a conversation', () => {
    const article = page(`<article><h1>Title</h1>${'<p>Some paragraph of text about a topic.</p>'.repeat(20)}</article>`);
    expect(chatHint(article, 'https://news.example/a')).toBeNull();
  });

  it('an article whose sections have subheadings is not a conversation (Wikipedia was, once)', () => {
    const sections = ['Tokenization', 'Cost', 'Attention mechanism', 'Scaling laws', 'Perplexity', 'Hallucinations', 'Sycophancy'];
    const wiki = page(
      `<div class="mw-parser-output">${sections
        .map(
          (h, i) =>
            `<section id="s${i}"><h3>${h}</h3><p>${'A long paragraph about the subject, with numbers like 1.58 and 0.34. '.repeat(12)}</p></section>`,
        )
        .join('')}</div>`,
    );
    expect(chatHint(wiki, 'https://en.wikipedia.org/wiki/Large_language_model')).toBeNull();
  });

  it('blocks with names but no times, or everyone speaking once, are not a conversation', () => {
    const noTimes = page(
      `<ul>${['ann', 'bob', 'ann', 'bob', 'ann', 'bob'].map((p) => `<li><span class="author">${p}</span><p>a note</p></li>`).join('')}</ul>`,
    );
    expect(chatHint(noTimes, 'https://x.example/')).toBeNull();
    const once = page(
      `<ul>${['ann', 'bob', 'cy', 'dee', 'eve', 'fay'].map((p, i) => `<li><span class="author">${p}</span><time datetime="2026-12-28T1${i}:00:00Z">x</time><p>a note</p></li>`).join('')}</ul>`,
    );
    expect(chatHint(once, 'https://x.example/')).toBeNull();
  });

  it('a list by one person is not a conversation either', () => {
    const solo = page(`<ul>${'<li><b>alice</b> wrote a note about things</li>'.repeat(8)}</ul>`);
    expect(chatHint(solo, 'https://x.example/')).toBeNull();
  });
});

describe('a chat that redraws its messages as you scroll (Teams)', () => {
  // 44 messages were read as 206, and one answer had 9 sources that were all the same message (2026-12-29)
  type Row = { who: string; at: string; text: string; id?: string };
  const rows: Row[] = Array.from({ length: 60 }, (_, i) => ({
    who: ['Riya', 'Amit', 'Meera'][i % 3]!,
    at: new Date(Date.UTC(2026, 11, 1, 9, 0, 0, 137) + i * 3_600_000).toISOString(),
    text: i % 6 === 0 ? 'ok' : `Update number ${i}`,
  }));
  const view = (list: Row[]) =>
    page(
      list
        .map(
          (r) =>
            `<div${r.id ? ` id="${r.id}"` : ''}><span class="author">${r.who}</span><time datetime="${r.at}">x</time><p>${r.text}</p></div>`,
        )
        .join(''),
    );
  const readUp = (all: Row[], windows: [number, number][]) =>
    windows.reduce<ReturnType<typeof whatsapp.read>>((got, [a, b]) => {
      const doc = view(all.slice(a, b));
      return mergeMessages(got, readerFor(doc, 'https://teams.example/')!.read(doc));
    }, []);

  it('each message once, none lost, in order, whatever part of the chat is in the page', () => {
    const got = readUp(rows, [
      [40, 60],
      [25, 55],
      [10, 40],
      [0, 25],
      [0, 25],
    ]);
    expect(got.map((m) => m.time)).toEqual(rows.map((r) => r.at));
    expect(new Set(got.map((m) => m.id)).size).toBe(60);
  });

  it('ids made up by the page for each drawing are not trusted; its own ids are', () => {
    let n = 0;
    const minutes = rows.map((r) => ({ ...r, at: r.at.replace('.137Z', '.000Z') }));
    const redrawn = () => minutes.map((r) => ({ ...r, id: `:r${(n++).toString(32)}:` }));
    const doc = (a: number, b: number) => view(redrawn().slice(a, b));
    const read = (d: Document) => readerFor(d, 'https://chat.example/')!.read(d);
    expect(mergeMessages(read(doc(30, 60)), read(doc(0, 45)))).toHaveLength(60);
    expect(read(view(minutes.map((r, i) => ({ ...r, id: `msg-${i}` }))))[3]!.id).toBe('msg-3');
  });

  it('the same words twice in one minute are two messages, and stay two', () => {
    const minute = rows
      .slice(0, 12)
      .map((r, i) => ({ ...r, at: '2026-12-01T09:00:00Z', text: i > 8 ? 'ok' : r.text, who: i > 8 ? 'Amit' : r.who }));
    const got = readUp(minute, [
      [4, 12],
      [0, 12],
      [0, 12],
    ]);
    expect(got).toHaveLength(12);
    expect(got.filter((m) => m.text === 'ok' && m.sender === 'Amit')).toHaveLength(3);
  });
});

describe('joining what the page shows to what was read', () => {
  const m = (id: string) => ({ id, sender: 's', time: null, time_text: '', text: id });
  const join = (all: string, now: string) =>
    mergeMessages([...all].map(m), [...now].map(m))
      .map((x) => x.id)
      .join('');

  it('older ones in front, late ones in their place, newer ones at the end, each once', () => {
    expect(join('', 'abc')).toBe('abc');
    expect(join('def', 'abcde')).toBe('abcdef'); // scrolled up, with an overlap
    expect(join('def', 'abc')).toBe('abcdef'); // no overlap: older
    expect(join('acd', 'abcd')).toBe('abcd'); // drawn late
    expect(join('abc', 'bcde')).toBe('abcde'); // sent while reading
    expect(join('ace', 'zabcdef')).toBe('zabcdef');
    expect(join('abc', 'abc')).toBe('abc');
    expect(join('', 'aab')).toBe('ab');
  });
});

describe('visible text', () => {
  it('keeps emoji and line breaks, drops what it is told to', () => {
    const d = page('<div id="x">Hi <img alt="👋"> there<br>next<span class="time">14:00</span><div>block</div></div>');
    expect(visibleText(d.getElementById('x'), ['.time'])).toBe('Hi 👋 there\nnext\nblock');
  });
});
