"""What the panel offers: providers, where to get a key, default models per role (PROJECT_PLAN.md §24.3, §24.9).

Model lists change month to month, so these are only *defaults and suggestions*: after a key passes its check,
the panel lists the models that key can really use (GET /v1/keys/check). Facts from each provider's official docs,
checked 2026-12-28.
"""

from dataclasses import asdict, dataclass, field


@dataclass(frozen=True)
class Provider:
    id: str
    name: str
    key_url: str  # where the user creates a key
    key_hint: str  # what a key usually looks like (a hint only: never used to reject a key)
    roles: tuple[str, ...]
    steps: tuple[str, ...]  # how to get a key, shown in the panel
    free_tier: str
    tagline: str = ""  # one line for the first-run choice
    notes: tuple[str, ...] = ()  # privacy and billing facts the user should know before choosing
    defaults: dict[str, str] = field(default_factory=dict)  # role → model id


PROVIDERS: tuple[Provider, ...] = (
    Provider(
        id="groq",
        tagline="Very fast open models. Free tier.",
        name="Groq",
        key_url="https://console.groq.com/keys",
        key_hint="gsk_…",
        roles=("answer", "helper", "vision", "fallback"),
        steps=(
            "Sign in at console.groq.com (Google or GitHub works).",
            "Open API Keys and click Create API Key.",
            "Copy the key now: Groq shows it only once.",
        ),
        free_tier="Free plan with per-minute and per-day limits for each model (about 8K tokens a minute).",
        notes=("Groq doesn't keep your prompts by default.",),
        defaults={
            "answer": "openai/gpt-oss-120b",
            "helper": "openai/gpt-oss-20b",
            "vision": "qwen/qwen3.8-27b",  # a Preview model: Groq may retire it at short notice
            "fallback": "openai/gpt-oss-20b",
        },
    ),
    Provider(
        id="gemini",
        tagline="Google's models, also for search. Free tier.",
        name="Google Gemini",
        key_url="https://aistudio.google.com/apikey",
        key_hint="AQ.… or AIza…",
        roles=("answer", "helper", "vision", "fallback", "embed"),
        steps=(
            "Sign in at aistudio.google.com with a Google account.",
            "Click Get API key, then Create API key.",
            "A new key can take about a minute to start working.",
        ),
        free_tier="Free tier for the Flash, Flash-Lite and embedding models, with daily limits.",
        notes=(
            "On the free tier, Google may use your prompts to improve its products and people may read them: "
            "don't use it for private pages.",
            "In the EEA, the UK and Switzerland, Google's terms allow only the paid tier for apps.",
        ),
        defaults={
            "answer": "gemini-3.8-flash",
            "helper": "gemini-3.5-flash-lite",
            "vision": "gemini-helium",
            "fallback": "gemini-3.5-flash-lite",
            "embed": "gemini-embedding-001",
        },
    ),
    Provider(
        id="openrouter",
        tagline="One key, hundreds of models; some are free.",
        name="OpenRouter",
        key_url="https://openrouter.ai/keys",
        key_hint="sk-or-v1-…",
        roles=("answer", "helper", "vision", "fallback"),
        steps=(
            "Sign in at openrouter.ai.",
            "Open Keys and click Create Key (you can set a credit limit on it).",
            "Copy the key now: it's shown only once.",
        ),
        free_tier="Models ending in :free cost nothing: 20 requests a minute, 50 a day (1,000 a day once you've "
        "bought $10 of credit). Other models are paid from your credit.",
        notes=("One key reaches hundreds of models from many companies; each model's own privacy policy applies.",),
        defaults={
            "answer": "z-ai/glm-5.3:free",
            "helper": "nvidia/nemotron-3.5-lightning:free",
            "vision": "google/gemma-4-31b-it:free",
            "fallback": "nvidia/nemotron-3.5-lightning:free",
        },
    ),
    Provider(
        id="openai",
        tagline="GPT models. Paid.",
        name="OpenAI",
        key_url="https://platform.openai.com/api-keys",
        key_hint="sk-…",
        roles=("answer", "helper", "vision", "fallback", "embed"),
        steps=(
            "Sign in at platform.openai.com (the first key needs a phone number).",
            "Add credit under Billing: the API has no free tier.",
            "Open API keys, click Create new secret key, and copy it now.",
        ),
        free_tier="No free tier: pay per use from your credit.",
        defaults={
            "answer": "gpt-6.2-sol",
            "helper": "gpt-6-luna",
            "vision": "gpt-6.2-sol",
            "fallback": "gpt-6-luna",
            "embed": "text-embedding-3-small",
        },
    ),
    Provider(
        id="anthropic",
        tagline="Claude models. Paid.",
        name="Anthropic (Claude)",
        key_url="https://platform.claude.com/keys/api-keys",
        key_hint="sk-ant-…",
        roles=("answer", "helper", "vision", "fallback"),
        steps=(
            "Sign in at platform.claude.com.",
            "Add credit under Billing: the API has no free tier.",
            "Open API keys, click Create Key, and copy it now.",
        ),
        free_tier="No free tier: pay per use from your credit.",
        defaults={
            "answer": "claude-sonnet-5-6",
            "helper": "claude-haiku-5-5",
            "vision": "claude-sonnet-5-6",
            "fallback": "claude-haiku-5-5",
        },
    ),
    Provider(
        id="jina",
        tagline="Search (embeddings) and reranking. Free tokens.",
        name="Jina AI",
        key_url="https://jina.ai/api-dashboard/key-manager",
        key_hint="jina_…",
        roles=("embed", "rerank"),
        steps=(
            "Open jina.ai/api-dashboard: a free key with 10M tokens is created for you.",
            "Copy it from the key manager.",
        ),
        free_tier="10M free tokens for a new key (shared by embeddings and reranking), 100 requests a minute.",
        notes=("Checking a Jina key embeds one word, which uses a few of your tokens.",),
        defaults={"embed": "jina-embeddings-v5-text-nano", "rerank": "jina-reranker-v3.5"},
    ),
    Provider(
        id="tavily",
        tagline="Web search. Free monthly searches.",
        name="Tavily",
        key_url="https://app.tavily.com",
        key_hint="tvly-…",
        roles=("web",),
        steps=("Sign up at app.tavily.com (no card needed).", "Copy your API key from the dashboard."),
        free_tier="1,000 searches a month free.",
        notes=("Used when you ask for a web search, or when the page doesn't have the answer.",),
        defaults={"web": "search"},
    ),
)

BY_ID = {p.id: p for p in PROVIDERS}

ROLE_INFO = {
    "answer": {"label": "Answers", "required": True, "about": "Writes the answers."},
    "helper": {
        "label": "Helper",
        "required": True,
        "about": "Small, fast jobs: understanding follow-ups, checking answers against the page, scanning pages for "
        "hidden instructions. A cheap model is best.",
    },
    "vision": {
        "label": "Images",
        "required": False,
        "about": "Answers questions about images you attach.",
        "when_off": "Off: images can't be attached to questions.",
    },
    "fallback": {
        "label": "Backup",
        "required": False,
        "about": "Answers when your answer model's limit is reached. Best from a different provider.",
        "when_off": "Off: when your answer model hits its limit, you'll be told to wait instead.",
    },
    "embed": {
        "label": "Search (embeddings)",
        "required": False,
        "about": "Lets long pages be searched by meaning. Without it, long pages are searched by keywords only.",
        "when_off": "Off: pages are searched by keywords only.",
    },
    "rerank": {
        "label": "Reranking",
        "required": False,
        "about": "Puts the best page excerpts first (Jina).",
        "when_off": "Off: excerpts are ordered by the search alone.",
    },
    "web": {
        "label": "Web search",
        "required": False,
        "about": "Searches the web (Tavily) when you ask, or when the page doesn't have the answer.",
        "when_off": "Off: answers use the page only; it never searches the web.",
    },
}

# Default provider per role when the user has keys for several (cheap and free first).
ROLE_PREFERENCE = {
    "answer": ("groq", "gemini", "openrouter", "openai", "anthropic"),
    "helper": ("groq", "gemini", "openrouter", "openai", "anthropic"),
    "vision": ("groq", "gemini", "openrouter", "openai", "anthropic"),
    "fallback": ("gemini", "openrouter", "groq", "openai", "anthropic"),
    "embed": ("gemini", "jina", "openai"),
    "rerank": ("jina",),
    "web": ("tavily",),
}


def catalog() -> dict:
    from app.ingestion.embed import REGISTRY

    return {
        "providers": [asdict(p) for p in PROVIDERS],
        "roles": ROLE_INFO,
        "role_preference": ROLE_PREFERENCE,
        # the only embedding models the database can store (768 dims), by provider
        "embed_models": {m: spec.provider for m, spec in REGISTRY.items()},
    }
