-- 009_chats.sql — chat threads (PROJECT_PLAN.md §24.7, Phase C). A conversation read from WhatsApp Web, Slack,
-- Telegram Web, Gmail or a chat-like page is a page of source_type 'chat' (chunked by whole messages, searched and
-- cited like any page), and each of its messages is also a row here: exact questions ("how many messages did Riya
-- send?", "what did Amit say on Monday?") are answered from these rows, not guessed by a model.
CREATE TABLE IF NOT EXISTS chat_messages (
  page_id         uuid NOT NULL REFERENCES pages(id) ON DELETE CASCADE,  -- forgetting the chat removes its messages
  msg_no          int  NOT NULL,                  -- order in the conversation (0 = the oldest read)
  msg_id          text NOT NULL,                  -- the site's own id
  sender          text NOT NULL,                  -- as shown (a phone number shown as a name is masked)
  sender_key      text NOT NULL,                  -- casefolded, for matching "riya" to "Riya Sharma"
  from_me         boolean NOT NULL DEFAULT false,
  sent_at         timestamptz,                    -- null when the site didn't show enough to know it
  time_text       text NOT NULL DEFAULT '',
  body            text NOT NULL,                  -- emails and phone numbers in the text are masked
  reply_to_sender text,
  reply_to_text   text,
  mentions        text[] NOT NULL DEFAULT '{}',
  attachments     text[] NOT NULL DEFAULT '{}',
  chunk_no        int  NOT NULL,                  -- the chunk that holds it (a citation leads back to the message)
  PRIMARY KEY (page_id, msg_no)
);
CREATE INDEX IF NOT EXISTS chat_messages_sender ON chat_messages (page_id, sender_key);
CREATE INDEX IF NOT EXISTS chat_messages_time ON chat_messages (page_id, sent_at);
