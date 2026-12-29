// Chat threads (PROJECT_PLAN.md §24.7, Phase C): what a reader turns a conversation into.

export type ChatSite = 'whatsapp' | 'slack' | 'telegram' | 'gmail' | 'generic';

export interface ChatMessage {
  id: string; // stable within the conversation (the site's own id when it has one): de-duplicates while scrolling
  sender: string; // the name as shown ("Riya Sharma", "You", "+91 98765 43210")
  sender_id?: string; // a stable id when the site has one (never an email or phone: see senderId)
  from_me?: boolean;
  time: string | null; // ISO 8601, when the site gives enough to know it
  time_text: string; // as shown ("14:03", "Yesterday", "Dec 28, 2026, 2:03 PM")
  text: string;
  reply_to?: { sender?: string; text: string }; // the quoted message, when this one replies to it
  mentions?: string[];
  attachments?: string[]; // "image", "video", "document: report.pdf"…
}

export interface ChatCapture {
  site: ChatSite;
  url: string;
  title: string; // the chat's name: group, channel, contact or email subject
  messages: ChatMessage[]; // oldest first
  participants: string[]; // senders, by number of messages
  oldest_reached: boolean; // scrolled to the very start (false: stopped at the cap or the time limit)
  truncated: boolean; // more messages exist than were read
}

/** What the page reader reports on any page: does it look like a chat, and how much shows right now. */
export interface ChatHint {
  site: ChatSite;
  title: string;
  visible: number; // messages in the page now (more load when scrolling up)
}
