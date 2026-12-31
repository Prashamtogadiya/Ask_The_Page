// How the page stands, for the page button: a dot, a line of text, and the same in words for screen readers.
import { MODEL_NAMES } from '@/lib/answer-labels';
import { fmtTime } from '@/lib/youtube';
import { SITE_NAMES } from './chat-card';
import { Elapsed } from './countdown';
import type { PageTone } from './header';
import type { PageState } from './page-state';

/** How the page stands, as the page button's dot: ready, working on it, waiting for you, or failed. */
export function pageTone(page: PageState): PageTone {
  switch (page.kind) {
    case 'ready':
      return 'ready';
    case 'loading':
      return 'busy';
    case 'error':
      return 'error';
    case 'idle':
      return 'none';
    default:
      return 'attention'; // a choice or a permission is needed, or the page can't be read here
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The page's status in words (for screen readers; the button shows PageStatus). */
export function pageStatusText(page: PageState): string {
  switch (page.kind) {
    case 'idle':
      return 'No page';
    case 'loading':
      return page.step;
    case 'restricted':
      return page.reason;
    case 'needs_permission':
      return 'Permission needed';
    case 'needs_file_access':
      return 'Local file: one setting needed';
    case 'needs_index':
      return 'Not sent yet: choose below';
    case 'chat':
      return 'A private conversation: not read yet';
    case 'error':
      return "Couldn't read this page";
    case 'ready':
      return page.repo
        ? `Code ready, ${page.repo.files.toLocaleString()} files`
        : page.conversation
          ? `Chat ready, ${page.conversation.messages.toLocaleString()} messages`
          : `Ready, ${page.nTokens.toLocaleString()} tokens`;
  }
}

export function PageStatus({ page }: { page: PageState }) {
  switch (page.kind) {
    case 'idle':
      return <span>No page</span>;
    case 'loading':
      return <Elapsed label={page.step} startedAt={page.startedAt} estSeconds={page.estSeconds} />;
    case 'restricted':
      return <span>{page.reason}</span>;
    case 'needs_permission':
      return <span>Permission needed</span>;
    case 'needs_file_access':
      return <span>Local file: one setting needed</span>;
    case 'needs_index':
      return <span>Not sent yet: choose below</span>;
    case 'chat':
      return <span>{SITE_NAMES[page.hint.site]} · not read until you ask</span>;
    case 'error':
      return <span className="text-destructive">Couldn't read this page</span>;
    case 'ready': {
      if (page.conversation) {
        const c = page.conversation;
        return (
          <span>
            <span className="font-medium text-success">{SITE_NAMES[c.site]}</span> · {c.messages.toLocaleString()} messages · {c.people}{' '}
            {c.people === 1 ? 'person' : 'people'}
            {c.oldestReached ? '' : ' · newest only'} ·{' '}
            {page.keywordOnly ? 'keyword search' : page.strategy === 'stuff' ? 'whole chat' : 'semantic search'}
            {c.graph?.status === 'building' && ` · building the graph${c.graph.step ? ` (${c.graph.step} sessions)` : ''}…`}
            {c.graph?.status === 'ready' &&
              ` · graph: ${plural(c.graph.topics ?? 0, 'topic')}, ${plural(c.graph.decisions ?? 0, 'decision')}`}
            {c.graph?.status === 'failed' && ' · graph unavailable'}
          </span>
        );
      }
      if (page.repo)
        return (
          <span>
            <span className="font-medium text-success">Code</span> · {page.repo.files.toLocaleString()} files · commit{' '}
            {page.repo.commit.slice(0, 7)} · {page.keywordOnly ? 'keyword + symbol search' : 'semantic + symbol search'}
          </span>
        );
      const v = page.video;
      const pdf = page.pdf
        ? `PDF · ${page.pdf.pages.toLocaleString()} page${page.pdf.pages === 1 ? '' : 's'} · `
        : v && !v.fallback
          ? `Video · ${fmtTime(v.durationS ?? 0)} · ${v.language} captions${v.generated ? ' (auto)' : ''} · `
          : v
            ? 'Video · no captions · '
            : '';
      const mode =
        page.strategy === 'stuff'
          ? 'whole page'
          : page.keywordOnly || !page.embedModel
            ? 'keyword search'
            : `semantic search · ${MODEL_NAMES[page.embedModel] ?? page.embedModel}`;
      return (
        <span>
          <span className="font-medium text-success">Ready</span> · {pdf}
          {page.nTokens.toLocaleString()} tokens · {mode}
        </span>
      );
    }
  }
}
