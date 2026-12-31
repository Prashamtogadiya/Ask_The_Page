// What the panel knows about the open page (or the selected text), from "reading" to "ready".
import type { Estimate, ModelUsage, PageBody } from '@/lib/api';
import type { ChatHint, ChatSite } from '@/lib/chat/types';
import type { LittleText } from '@/lib/little-text';
import type { ProviderId } from '@/lib/providers';
import type { PageExtra, PdfInfo, VideoInfo } from '@/lib/read-page';
import type { PendingSelection } from '@/lib/selection';

export type SelectionView = PendingSelection & { status: 'loading' | 'ready' | 'error'; pageId?: string; error?: string };

export type PageState =
  | { kind: 'idle' }
  | { kind: 'loading'; step: string; startedAt?: number; estSeconds?: number }
  | { kind: 'restricted'; reason: string }
  | { kind: 'needs_permission' }
  | { kind: 'needs_file_access' }
  | { kind: 'error'; message: string; keyProvider?: ProviderId | null } // keyProvider: a key problem (fix in Settings)
  | {
      kind: 'needs_index';
      body: PageBody;
      estimate: Estimate;
      method: string;
      usage: ModelUsage[] | null;
      reindex: boolean;
      extra?: PageExtra;
    }
  | {
      kind: 'ready';
      pageId: string;
      url: string;
      title: string;
      nTokens: number;
      nChunks: number;
      strategy: string;
      method: string;
      cached: boolean;
      embedModel: string | null;
      keywordOnly: boolean;
      embeddedChunks: number | null;
      stale: boolean;
      pdf?: PdfInfo;
      video?: VideoInfo;
      headings: string[]; // the page's section headings, for contextual starter questions
      repo?: { host: string; path: string; commit: string; files: number; embedded: number }; // a repository's code
      little?: LittleText; // it could hardly be read (lib/little-text.ts)
      chat?: ChatHint; // a page that also reads as a conversation (a forum thread): offered as one
      conversation?: {
        site: ChatSite;
        messages: number;
        people: number;
        oldestReached: boolean;
        // its knowledge graph: built in the background; questions work meanwhile
        graph?: { status: 'building' | 'ready' | 'failed'; step?: string; topics?: number; decisions?: number };
      };
    }
  // a chat app's conversation: private, so nothing is read until the user asks (ChatCard)
  | { kind: 'chat'; hint: ChatHint; url: string };
