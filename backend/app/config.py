"""Typed settings loaded from backend/.env (never hard-code keys or model IDs)."""

from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_DIR = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=BACKEND_DIR / ".env", env_file_encoding="utf-8", extra="ignore")

    # API keys (SecretStr: never printed in logs or reprs)
    groq_api_key: SecretStr | None = None
    google_api_key: SecretStr | None = None
    jina_api_key: SecretStr | None = None
    tavily_api_key: SecretStr | None = None
    # Optional: providers the panel can also use with the user's own keys (PROJECT_PLAN.md §24). Keys pasted in the
    # panel always win; these are only the defaults of whoever runs this backend.
    openai_api_key: SecretStr | None = None
    anthropic_api_key: SecretStr | None = None
    openrouter_api_key: SecretStr | None = None
    langfuse_public_key: str | None = None
    langfuse_secret_key: SecretStr | None = None
    langfuse_base_url: str = "https://cloud.langfuse.com"

    # Database
    database_url: SecretStr | None = None

    # Graph database for chat threads (Phase C, Neo4j over Bolt): off when neo4j_uri is empty
    neo4j_uri: str | None = None
    neo4j_user: str = "neo4j"
    neo4j_password: SecretStr | None = None

    # Extension <-> backend
    api_token: SecretStr | None = None
    extension_origin: str | None = None

    # Hosted backend (PROJECT_PLAN.md §24.5b). self_hosted: one owner, the shared API_TOKEN. hosted: users sign in with
    # Google; free questions on this backend's own keys within daily limits, unlimited with their own keys.
    deployment: Literal["self_hosted", "hosted"] = "self_hosted"
    session_secret: SecretStr | None = None  # signs session tokens (hosted): 32+ random characters
    session_days: int = 7
    google_client_ids: str = ""  # the OAuth client ids allowed to sign in (comma-separated)
    free_questions_per_day: int = 10  # per user, on this backend's own keys
    free_pool_per_day: int = 300  # everyone together (caps what the free questions can cost a day)
    free_pages_per_day: int = 20  # pages a user can index per day on this backend's own keys
    requests_per_minute: int = 30  # per user (hosted), every endpoint together

    # Model IDs
    answer_model: str = "openai/gpt-oss-120b"
    small_model: str = "openai/gpt-oss-20b"
    vision_model: str = "qwen/qwen3.8-27b"
    guard_model: str = "meta-llama/llama-prompt-guard-2-86m"
    fallback_model: str = "gemini-3.5-flash-lite"
    embed_model: str = "gemini-embedding-001"  # first model of the chain
    embed_chain: str = "gemini-embedding-001,gemini-embedding-2,jina-embeddings-v5-text-nano"
    embed_dim: int = 768
    rerank_model: str = "jina-reranker-v3.5"

    # Token budget per question (Groq free tier: 8K tokens/minute per model — PROJECT_PLAN.md §4)
    context_budget_tokens: int = 3000  # page text sent to the LLM
    # Questions with images (week 7): an image costs 2,048 input tokens on Groq, so less page text goes with it
    # (and less again for each further image: see graph.vision_text_budget)
    vision_context_tokens: int = 1200
    max_images: int = 3  # per question: Groq's limit for qwen3.8-27b
    # Long conversations: older turns are folded into a running summary by the small model (one call every few
    # turns), so the prompt keeps them without growing
    memory_summary_enabled: bool = True
    max_image_bytes: int = 3_000_000  # per image; the panel sends JPEGs of ~0.1–1 MB (at most 1600 px a side)
    max_output_tokens: int = 1000  # answer + reasoning
    stuff_limit_tokens: int = 2500  # pages up to this size are sent whole (week 2: larger → RAG)
    max_page_chars: int = 400_000  # hard cap on what the extension may send
    max_embed_chunks: int = 300  # per page; the rest stays keyword-searchable (BM25)
    max_code_embed_chunks: int = 1500  # per repository snapshot (code first); the rest: keywords and symbols
    code_tools_enabled: bool = True  # repositories: the helper model may look code up (find_symbol, read_file, …)
    query_reserve: int = 50  # per daily-capped model: texts kept free for question embeddings
    # Privacy (user decision 2026-12-21): nothing is stored until the user clicks, even small pages.
    auto_index_small_pages: bool = False
    # Week 4 eval (28 Qs): rerank lifts Hit@1 0.71 → 0.96 (hybrid) and 0.64 → 0.93 (BM25). ~7K Jina tokens/question.
    rerank_enabled: bool = True
    # When Groq's free limit is hit, answer with Gemini (fallback_model) instead of making the user wait.
    fallback_enabled: bool = True
    # Week 7: first questions on an unchanged page are answered from the database (no model call)
    answer_cache_enabled: bool = True
    answer_cache_days: int = 7
    # Week 5: offer a web search (Tavily) when the page doesn't answer; runs only after the user approves.
    web_search_enabled: bool = True
    web_max_results: int = 5
    # Week 6 prompt-injection defenses (each measured by evals/run_redteam_eval.py before being enabled)
    # Privacy of traces sent to Langfuse Cloud (week 6)
    trace_redact_pii: bool = True
    trace_page_content: bool = True  # False: page and web excerpts are never sent to Langfuse
    defense_prompt: bool = True  # the untrusted-content rules in the answer prompt (off = naive baseline)
    defense_spotlight: bool = True  # red team 2/24 -> 0/24; answers unchanged on the 34-question eval (2026-12-24)
    defense_guard: bool = True  # LLM scan at indexing (held-out: 12/12 caught, 0/12 false alarms)
    defense_output: bool = True  # no images; links only to the page's site or cited sources
    verify_answers: bool = True  # answer checker on search-based answers (uses the small model's quota)
    tracing_enabled: bool = True  # Langfuse tracing when keys are configured
    # Operations (PROJECT_PLAN.md §25.1)
    log_format: Literal["text", "json"] = "text"  # json in Docker / hosted: one object per line
    log_level: str = "INFO"
    metrics_token: SecretStr | None = None  # protects /metrics; hosted without one: /metrics is off
    job_workers: int = 2  # background jobs run at once in this process (repository indexing, maintenance)

    def configured(self) -> dict[str, bool]:
        """Which secrets are present (booleans only — safe to expose)."""

        def has(v: SecretStr | str | None) -> bool:
            if v is None:
                return False
            raw = v.get_secret_value() if isinstance(v, SecretStr) else v
            return bool(raw.strip()) and "YOUR_PASSWORD" not in raw and not raw.startswith("change-me")

        return {
            "groq": has(self.groq_api_key),
            "google": has(self.google_api_key),
            "jina": has(self.jina_api_key),
            "tavily": has(self.tavily_api_key),
            "langfuse": has(self.langfuse_public_key) and has(self.langfuse_secret_key),
            "database": has(self.database_url),
            "api_token": has(self.api_token),
        }


@lru_cache
def get_settings() -> Settings:
    return Settings()
