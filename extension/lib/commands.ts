// Quick actions and slash commands for the composer. One list drives both, so the footer buttons and
// "/" menu can't drift apart. `takesText` commands use what the user types after the command.

export interface Command {
  id: 'summarize' | 'keypoints' | 'simple' | 'table' | 'web';
  label: string;
  hint: string;
  takesText?: boolean;
  /** The question actually sent. `rest` = text typed after the command; `scope` = page or selection. */
  toQuestion: (rest: string, scope: 'page' | 'selection') => string;
}

export const COMMANDS: Command[] = [
  {
    id: 'summarize',
    label: 'Summarize',
    hint: 'Summary of the page or selection',
    toQuestion: (_r, scope) => (scope === 'selection' ? 'Summarize this' : 'Summarize this page'),
  },
  { id: 'keypoints', label: 'Key points', hint: 'The main points as a list', toQuestion: () => 'What are the key points?' },
  { id: 'simple', label: 'Explain simply', hint: 'Plain words, no jargon', toQuestion: () => 'Explain it simply' },
  { id: 'table', label: 'Make a table', hint: 'The main facts as a table', toQuestion: () => 'Make a table of the main facts' },
  {
    id: 'web',
    label: 'Search the web',
    hint: 'Ask first, then search (you approve the query)',
    takesText: true,
    toQuestion: (rest) => `Search the web for ${rest.trim()}`,
  },
];

/** "/sum" → matching commands while the user is still typing the command name (no space yet). */
export function matchCommands(input: string): Command[] {
  const m = /^\/(\w*)$/.exec(input);
  if (!m) return [];
  const q = (m[1] ?? '').toLowerCase();
  return COMMANDS.filter((c) => c.id.startsWith(q) || c.label.toLowerCase().startsWith(q));
}

/** "/web pgvector release" → "Search the web for pgvector release"; plain text is returned unchanged.
 *  Returns null when a command needs text and has none (the composer then waits for more input). */
export function resolveInput(input: string, scope: 'page' | 'selection'): string | null {
  const m = /^\/(\w+)(?:\s+([\s\S]*))?$/.exec(input.trim());
  if (!m) return input.trim();
  const cmd = COMMANDS.find((c) => c.id === (m[1] ?? '').toLowerCase());
  if (!cmd) return input.trim(); // not a command: send as typed
  const rest = (m[2] ?? '').trim();
  if (cmd.takesText && !rest) return null;
  return cmd.toQuestion(rest, scope);
}
