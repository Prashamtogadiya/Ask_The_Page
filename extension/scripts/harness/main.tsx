// Dev harness: streams an answer into the real chat scroller and measures scrolling behaviour
// (follows the stream? hidden frames? stops when the user scrolls up?). Built by vite.harness.config.ts.
import './harness.css';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
} from '@/components/ui/message-scroller';
import { AssistantMessage, JumpToNewQuestion, UserMessage, type Msg } from '@/entrypoints/sidepanel/components';

const ANCHOR = new URLSearchParams(location.search).get('anchor') === '1';
const para = (i: number) => `Paragraph ${i}: the war began on 3 December 1971 and ended on 16 December 1971 with the surrender in Dhaka [c${i}].`;
const old: Msg[] = [];
for (let t = 0; t < 3; t++) {
  old.push({ id: t * 2, role: 'user', text: `Earlier question ${t}` });
  old.push({ id: t * 2 + 1, role: 'assistant', text: Array.from({ length: 4 }, (_, i) => para(i)).join('\n\n') });
}
const log = { jump: { gapAfterSend: -1, ticks: 0, followedTicks: 0 }, autoscrollingToggles: 0, pendingScrollToggles: 0, buttonTogglesWhileFollowing: 0, backJumpsWhileFollowing: 0, ticks: 0, followedTicks: 0, hiddenFrames: 0, frames: 0, maxGapWhileFollowing: 0, afterUserScroll: { ticks: 0, pulledDown: 0 }, buttonActiveAfterScrollUp: false };

function App() {
  const [msgs, setMsgs] = useState<Msg[]>(old);
  useEffect(() => {
    let n = 0, phase: 'follow' | 'scrolled' = 'follow', userTop = 0;
    const vp = () => document.querySelector<HTMLElement>('[data-slot=message-scroller-viewport]')!;
    let raf = 0;
    let lastActive: string | null = null, lastTop = 0, following = false;
    const frame = () => {
      log.frames++;
      const v = vp();
      if (getComputedStyle(v).visibility === 'hidden') log.hiddenFrames++;
      const active = document.querySelector('[data-slot=message-scroller-button]')?.getAttribute('data-active') ?? null;
      if (following && phase === 'follow') {
        if (active !== lastActive) log.buttonTogglesWhileFollowing++;
        if (v.scrollTop < lastTop - 2) log.backJumpsWhileFollowing++;
      }
      lastActive = active;
      lastTop = v.scrollTop;
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    const full = Array.from({ length: 14 }, (_, i) => para(i)).join('\n\n');
    new MutationObserver((recs) => {
      for (const r of recs) {
        if (!following) continue;
        if (r.attributeName === 'data-autoscrolling') log.autoscrollingToggles++;
        if (r.attributeName === 'data-pending-scroll') log.pendingScrollToggles++;
      }
    }).observe(vp(), { attributes: true, attributeFilter: ['data-autoscrolling', 'data-pending-scroll'] });
    setTimeout(() => {
      following = true;
      setMsgs((m) => [...m, { id: 100, role: 'user', text: 'Summarize' }, { id: 101, role: 'assistant', text: '', streaming: true }]);
      const id = setInterval(() => {
        n += Math.floor(4 + Math.random() * 20); // bursty, like real tokens
        setMsgs((m) => m.map((x) => (x.id === 101 ? { ...x, text: full.slice(0, n) } : x)));
        const v = vp();
        const gap = v.scrollHeight - v.scrollTop - v.clientHeight;
        if (phase === 'follow') {
          log.ticks++;
          if (gap < 40) log.followedTicks++;
          log.maxGapWhileFollowing = Math.max(log.maxGapWhileFollowing, Math.round(gap));
          if (n > full.length * 0.5) {
            phase = 'scrolled';
            v.dispatchEvent(new WheelEvent('wheel', { deltaY: -600, bubbles: true }));
            v.scrollTop = Math.max(0, v.scrollTop - 600);
            userTop = v.scrollTop;
          }
        } else {
          log.afterUserScroll.ticks++;
          if (v.scrollTop > userTop + 20) log.afterUserScroll.pulledDown++;
        }
        if (n >= full.length) {
          clearInterval(id);
          setMsgs((m) => m.map((x) => (x.id === 101 ? { ...x, streaming: false } : x)));
          setTimeout(() => {
            log.buttonActiveAfterScrollUp = document.querySelector('[data-slot=message-scroller-button]')?.getAttribute('data-active') === 'true';
            const v0 = vp();
            v0.dispatchEvent(new WheelEvent('wheel', { deltaY: -3000, bubbles: true }));
            v0.scrollTop = 0; // the user is reading the very top
            setTimeout(() => {
              setMsgs((m) => [...m, { id: 200, role: 'user', text: 'Second question' }, { id: 201, role: 'assistant', text: '', streaming: true }]);
              setTimeout(() => {
                const v = vp();
                log.jump.gapAfterSend = Math.round(v.scrollHeight - v.scrollTop - v.clientHeight);
                let k = 0;
                const id2 = setInterval(() => {
                  k += 15;
                  setMsgs((m) => m.map((x) => (x.id === 201 ? { ...x, text: full.slice(0, k) } : x)));
                  const g = v.scrollHeight - v.scrollTop - v.clientHeight;
                  log.jump.ticks++;
                  if (g < 40) log.jump.followedTicks++;
                  if (k >= full.length) {
                    clearInterval(id2);
                    setTimeout(finish, 300);
                  }
                }, 40);
              }, 100);
            }, 300);
          }, 400);
          const finish = () => {
            cancelAnimationFrame(raf);
            document.getElementById('result')!.textContent = 'RESULT ' + JSON.stringify(log);
          };
        }
      }, 40);
    }, 500);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <TooltipProvider>
      <main className="flex h-[700px] w-[400px] flex-col bg-background">
        <MessageScrollerProvider autoScroll>
          <MessageScroller className="flex-1">
            <MessageScrollerViewport aria-label="Conversation">
              <MessageScrollerContent className="gap-5 px-4 py-4">
                {msgs.map((m) => (
                  <MessageScrollerItem key={m.id} messageId={String(m.id)} scrollAnchor={ANCHOR && m.role === 'user'}>
                    {m.role === 'user' ? <UserMessage text={m.text} /> : <AssistantMessage msg={m} onCite={() => {}} onFeedback={() => {}} />}
                  </MessageScrollerItem>
                ))}
                <JumpToNewQuestion id={[...msgs].reverse().find((m) => m.role === 'user')?.id} />
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton className="rounded-full border bg-background shadow-md hover:bg-muted" />
          </MessageScroller>
        </MessageScrollerProvider>
      </main>
    </TooltipProvider>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
