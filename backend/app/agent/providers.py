"""Chat models of every provider behind one function, and one reading of their errors (PROJECT_PLAN.md §24.3).

Provider quirks stay here: Groq's reasoning parameters, OpenRouter's base URL, which structured-output method a
provider handles well. The rest of the agent asks for a role ("answer", "helper", …) and gets a LangChain model.
"""

import re
from dataclasses import dataclass

from langchain_core.language_models import BaseChatModel

from app.credentials import ModelChoice

TIMEOUT_S = 60

PROVIDER_NAMES = {
    "groq": "Groq",
    "openai": "OpenAI",
    "anthropic": "Anthropic",
    "openrouter": "OpenRouter",
    "gemini": "Gemini",
    "jina": "Jina",
    "tavily": "Tavily",
}

# with_structured_output(method=…) per provider (checked 2026-12-28, PROJECT_PLAN.md §24.9). OpenRouter routes to
# many model families and structured outputs are per endpoint: tool calling is the most widely supported way to get
# JSON back. Anthropic: native json_schema works on every current model, while tool calling is not forced on the
# newest ones.
STRUCTURED_METHOD = {
    "groq": "json_schema",
    "openai": "json_schema",
    "gemini": "json_schema",
    "anthropic": "json_schema",
    "openrouter": "function_calling",
}


def structured_args(provider: str, strict: bool = False) -> dict:
    """How to ask this provider for JSON of a fixed shape. strict: Groq decodes along the schema, so the reply always
    fits; its default is best effort, and gpt-oss-20b now and then leaves a field out (a search planned twice,
    2026-12-30). Only for shapes whose every field is wanted: strict makes optional ones required, and the chat
    lookups then got dates nobody asked for (LangChain drops it for Groq models without it)."""
    method = STRUCTURED_METHOD.get(provider, "json_schema")
    return {"method": method, **({"strict": True} if strict and provider == "groq" else {})}


def build_chat(choice: ModelChoice, key: str, *, max_tokens: int, hide_reasoning: bool = False) -> BaseChatModel:
    """A LangChain chat model for this provider + model, with retries off (callers handle rate limits and tell
    the user) and a timeout. `key` is used for this object only and never logged."""
    p, model = choice.provider, choice.model
    if p == "groq":
        from langchain_groq import ChatGroq

        extra: dict = {}
        if model.startswith("openai/gpt-oss") or model.startswith("qwen/"):
            extra["reasoning_effort"] = "low"  # reasoning tokens count toward the per-minute token budget
        if model.startswith("qwen/") or hide_reasoning:
            extra["reasoning_format"] = "hidden"  # Qwen thinks out loud in the answer text otherwise
        return ChatGroq(model=model, api_key=key, max_tokens=max_tokens, max_retries=0, timeout=TIMEOUT_S, **extra)
    if p == "openai":
        from langchain_openai import ChatOpenAI

        return ChatOpenAI(
            model=model, api_key=key, max_tokens=max_tokens, max_retries=0, timeout=TIMEOUT_S, stream_usage=True
        )
    if p == "openrouter":
        from langchain_openrouter import ChatOpenRouter  # the official integration (langchain-openrouter)

        return ChatOpenRouter(
            model=model,
            api_key=key,
            max_tokens=max_tokens,
            max_retries=0,
            timeout=TIMEOUT_S * 1000,  # milliseconds in this SDK
            app_title="AskThePage",
        )
    if p == "anthropic":
        from langchain_anthropic import ChatAnthropic

        return ChatAnthropic(model=model, api_key=key, max_tokens=max_tokens, max_retries=0, timeout=TIMEOUT_S)
    if p == "gemini":
        from langchain_google_genai import ChatGoogleGenerativeAI

        return ChatGoogleGenerativeAI(
            model=model, google_api_key=key, max_output_tokens=max_tokens, max_retries=0, timeout=TIMEOUT_S
        )
    raise ValueError(f"{p!r} is not a chat provider")


# ---------------------------------------------------------------- errors
@dataclass(eq=False)  # exceptions must stay hashable
class ProviderError(Exception):
    """A provider refused a call, in words the panel can act on.

    kind: auth (key rejected) · billing (no credit / plan) · rate_limit · too_large (request over a per-minute
    budget) · not_found (model id) · unavailable (provider overloaded / down) · bad_request · missing_key
    """

    provider: str
    kind: str
    status: int | None = None
    retry_after: float | None = None
    role: str | None = None

    def __str__(self) -> str:
        return f"{self.provider} {self.kind}" + (f" (HTTP {self.status})" if self.status else "")

    @property
    def name(self) -> str:
        return PROVIDER_NAMES.get(self.provider, self.provider)

    def message(self) -> str:
        n = self.name
        return {
            "auth": f"Your {n} key was rejected. Check it in Settings.",
            "billing": f"Your {n} account has no credit left for this model (or the model needs a paid plan).",
            "rate_limit": f"Your {n} usage limit is reached for now.",
            "too_large": f"That's too much for your {n} model's limit at once. Try fewer images, or a new chat.",
            "not_found": f"{n} doesn't know this model (or your key can't use it). Pick another in Settings.",
            "unavailable": f"{n} is overloaded or down right now. Try again in a moment.",
            "missing_key": f"Add your {n} key in Settings to use this.",
        }.get(self.kind, f"{n} refused the request.")


_RETRY_IN = re.compile(r"retry(?:Delay'?:\s*'?| in |-after:? )([\d.]+)\s*s", re.I)
# Exact billing codes only: Gemini's ordinary rate-limit message also says "check your plan and billing details".
_BILLING = re.compile(
    r"insufficient_quota|credit_balance_exhausted|spend_limit|billing_hard_limit|credit balance is too low"
    r"|insufficient credits|payment required",
    re.I,
)
_BAD_KEY = re.compile(r"api key not valid|invalid api key|incorrect api key|invalid x-api-key|api_key_invalid", re.I)
_NETWORK = re.compile(r"Timeout|ConnectError|ConnectionError|APIConnectionError|RemoteProtocolError|ReadError")
_TOO_LARGE = re.compile(r"request too large|reduce the length|context length|too many tokens", re.I)


def _status_of(e: BaseException) -> int | None:
    for attr in ("status_code", "code"):
        v = getattr(e, attr, None)
        if isinstance(v, int) and 100 <= v < 600:
            return v
    return None


def _retry_after(e: BaseException) -> float | None:
    resp = getattr(e, "response", None) or getattr(e, "raw_response", None)  # OpenRouter's SDK: raw_response
    headers = getattr(resp, "headers", None)
    if headers is not None:
        try:
            v = headers.get("retry-after")
            if v:
                return float(v)
        except (TypeError, ValueError):
            pass
    m = _RETRY_IN.search(str(e))
    return float(m.group(1)) if m else None


def classify(e: BaseException, provider: str, role: str | None = None) -> ProviderError | None:
    """Read any SDK's exception (Groq, OpenAI/OpenRouter, Anthropic, Google; LangChain wrappers are followed
    through __cause__) as a ProviderError, or None when it isn't a provider's HTTP refusal."""
    if isinstance(e, ProviderError):
        return e
    from app.resilience import CircuitOpenError

    if isinstance(e, CircuitOpenError):  # this provider is failing right now: don't even try
        return ProviderError(provider, "unavailable", None, e.retry_in, role)
    chain: list[BaseException] = []
    cur: BaseException | None = e
    while cur is not None and len(chain) < 5:
        chain.append(cur)
        cur = cur.__cause__ or cur.__context__
    status = next((s for s in map(_status_of, chain) if s is not None), None)
    if status is None:
        # no HTTP answer at all: a timeout or a connection failure (any SDK's, or httpx's) is an outage
        if any(isinstance(c, (TimeoutError, ConnectionError)) or _NETWORK.search(type(c).__name__) for c in chain):
            return ProviderError(provider, "unavailable", None, None, role)
        return None
    text = " ".join(str(c) for c in chain)[:2000]
    retry = next((r for r in map(_retry_after, chain) if r is not None), None)

    def make(kind: str) -> ProviderError:
        return ProviderError(provider, kind, status, retry, role)

    if status in (401, 403) or _BAD_KEY.search(text):
        return make("auth")
    if status == 402 or _BILLING.search(text):
        return make("billing")
    if status == 413 or (status in (400, 429) and _TOO_LARGE.search(text)):
        return make("too_large")
    if status == 429:
        return make("rate_limit")
    if status == 404:
        return make("not_found")
    if status in (500, 502, 503, 504, 529):
        return make("unavailable")
    if 400 <= status < 500:
        return make("bad_request")
    return None
