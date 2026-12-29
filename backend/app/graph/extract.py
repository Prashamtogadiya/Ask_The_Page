"""What each session of a conversation was about (C4): one helper-model call per session gives its summary,
topics, decisions and the things it names, with the message numbers they come from. The text is untrusted
(spotlighted): anyone in a group can write instructions into it."""

import re

from langchain_core.messages import HumanMessage, SystemMessage
from pydantic import BaseModel, Field

from app.agent.prompts import SPOTLIGHT_RULES, _reminder, spotlight

MAX_SESSION_LINES = 150  # a longer session is read in windows of this many messages


class TopicOut(BaseModel):
    name: str = Field(description="2 to 5 words, the subject itself ('Q4 budget', 'trip to Goa'), not 'discussion'")
    messages: list[int] = Field(default_factory=list, description="numbers (#) of the messages about it")


class DecisionOut(BaseModel):
    text: str = Field(description="what was agreed or decided, one short sentence")
    decided_by: list[str] = Field(
        default_factory=list, description="sender names exactly as written who decided or agreed"
    )
    message: int | None = Field(default=None, description="number (#) of the message where it was decided")


class EntityOut(BaseModel):
    name: str = Field(description="as written")
    kind: str = Field(description="person, organization, place, product, event or other")
    messages: list[int] = Field(default_factory=list, description="numbers (#) of the messages that name it")


class SessionFacts(BaseModel):
    summary: str = Field(description="1 to 3 sentences: what this part of the conversation was about and its outcome")
    topics: list[TopicOut] = Field(default_factory=list, max_length=5)
    decisions: list[DecisionOut] = Field(
        default_factory=list, max_length=5, description="only real decisions or agreements"
    )
    entities: list[EntityOut] = Field(default_factory=list, max_length=10)


SYSTEM = (
    "You read part of a chat conversation and record what it was about, for a knowledge graph. Each line is one "
    "message: #number [time] Sender: text. Use only what the messages say; cite message numbers; keep names as "
    "written. A decision is something people agreed on or settled, not a suggestion. Leave lists empty rather "
    "than guessing." + SPOTLIGHT_RULES
)


def build_messages(title: str, lines: list[str], known_topics: list[str] | None = None) -> list:
    block, boundary = spotlight("\n".join(lines), "conversation")
    known = (
        "\nTopic names used so far in this conversation (reuse one exactly when the subject is the same): "
        + "; ".join(known_topics[-40:])
        if known_topics
        else ""
    )
    return [SystemMessage(SYSTEM), HumanMessage(f'Conversation: "{title}"{known}\n{block}{_reminder(boundary)}')]


def norm_key(name: str) -> str:
    """Topics and entities are merged by this key: case, punctuation and spacing don't matter."""
    return " ".join(re.sub(r"[^\w\s]", " ", name.casefold()).split())


async def extract_session(title: str, lines: list[str], known_topics: list[str] | None = None) -> SessionFacts:
    """known_topics: names from earlier sessions, so one subject keeps one name across days ("budget" on Monday
    and "budget draft" on Tuesday would be two topics and split the discussion)."""
    from app.agent import llm

    return await llm._structured(SessionFacts, build_messages(title, lines, known_topics))  # noqa: SLF001
