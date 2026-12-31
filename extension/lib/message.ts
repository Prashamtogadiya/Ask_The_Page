// One message of a conversation, as the panel shows it and keeps it (lib/history.ts).
import type { Citation, DoneInfo } from './api';

export interface Msg {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  status?: string;
  statusUntil?: number; // epoch ms: show a live countdown after the status (rate-limit waits)
  statusWaitingFor?: { provider: string; role: string | null }; // that wait is a rate limit: whose, for which job
  streaming?: boolean;
  done?: DoneInfo;
  error?: string;
  errorCode?: string; // e.g. 'rate_limited', 'missing_key', 'key_invalid'
  errorProvider?: string; // whose key or limit it was ('groq', 'openai'…)
  errorRole?: string | null; // which job failed ('answer', 'fallback', 'helper'…)
  retryAfterS?: number;
  retryAt?: number; // epoch ms
  citations?: Citation[];
  note?: string;
  stopped?: boolean; // the user stopped this answer (nothing saved; it can be asked again)
  warnings?: { type: string; message: string; reason?: string }[];
  feedback?: 0 | 1;
  /** The agent proposed a web search and is waiting (or was waiting) for the user's decision. */
  approval?: {
    kind: 'web_search' | 'fetch_link';
    query: string;
    url?: string;
    reason: 'asked' | 'page_doesnt_say';
    threadId: string;
    status: 'pending' | 'sending' | 'approved' | 'rejected' | 'expired';
    searchedFor?: string;
  };
  web?: boolean; // this answer comes from a web search
  /** Images attached to the question (JPEG data URLs), kept in the panel only (never saved anywhere) to show
   *  them with the question and to send them again on retry or regenerate. */
  images?: string[];
}
