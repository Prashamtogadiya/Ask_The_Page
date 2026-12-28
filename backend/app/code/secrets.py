"""Secrets in code never leave the backend (PROJECT_PLAN.md §25.2).

Before a file is chunked, values that look like credentials are replaced with `[REDACTED]`: they're never embedded,
never stored in chunks, never sent to a model. Files that are secrets by nature (.env, private keys, keystores) are
skipped whole. Patterns: well-known key formats (cloud providers, AI providers, Git hosts, chat apps, payment) plus
`secret = "…"`-style assignments, and PEM private-key blocks.
"""

import re

SECRET_FILES = re.compile(
    r"(^|/)(\.env(\..*)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.keystore|.*\.jks|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?"
    r"|\.npmrc|\.pypirc|\.netrc|credentials(\.json)?|.*secrets?\.(json|ya?ml|toml))$",
    re.I,
)
# a template of an env file is fine to read: it documents the variables, normally without values
ALLOWED_ENV_TEMPLATES = re.compile(r"(^|/)\.env\.(example|sample|template|dist)$", re.I)

_KEY_FORMATS = [
    r"AKIA[0-9A-Z]{16}",  # AWS access key id
    r"ASIA[0-9A-Z]{16}",
    r"AIza[0-9A-Za-z_\-]{35}",  # Google API key
    r"AQ\.[0-9A-Za-z_\-]{20,}",  # Google auth key (2026)
    r"gh[pousr]_[0-9A-Za-z]{36,}",  # GitHub tokens
    r"github_pat_[0-9A-Za-z_]{40,}",
    r"glpat-[0-9A-Za-z_\-]{20,}",  # GitLab
    r"xox[abposr]-[0-9A-Za-z\-]{10,}",  # Slack
    r"sk-ant-[0-9A-Za-z_\-]{20,}",  # Anthropic
    r"sk-or-v1-[0-9a-f]{40,}",  # OpenRouter
    r"sk-(proj-)?[0-9A-Za-z_\-]{20,}",  # OpenAI
    r"gsk_[0-9A-Za-z]{20,}",  # Groq
    r"jina_[0-9A-Za-z]{20,}",
    r"tvly-[0-9A-Za-z\-]{16,}",
    r"(sk|rk)_live_[0-9A-Za-z]{16,}",  # Stripe
    r"eyJ[0-9A-Za-z_\-]{10,}\.eyJ[0-9A-Za-z_\-]{10,}\.[0-9A-Za-z_\-]{10,}",  # a JWT
]
_FORMATS = re.compile("|".join(f"(?:{p})" for p in _KEY_FORMATS))
# key = "value" / KEY: 'value' / "password": "value": a name ENDING in a credential word (API_TOKEN, db_password;
# not tokenizer or max_tokens) and a quoted value of 8+ characters
_ASSIGNMENT = re.compile(
    r"""(?P<name>[\w.\-]*(?:secret|passw(?:or)?d|passwd|api[_\-]?key|access[_\-]?key|auth[_\-]?token|token|"""
    r"""private[_\-]?key|client[_\-]?secret|credentials?)["']?\s*[:=]\s*)(?P<q>["'])(?P<value>[^"'\s]{8,})(?P=q)""",
    re.I,
)
_PEM = re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----", re.S)
# values that only look like secrets: placeholders and environment lookups
_PLACEHOLDER = re.compile(
    r"^(x+|\*+|<.*>|\$\{?\w+\}?|your[_\-].*|changeme|change-me.*|example.*|dummy.*|test.*)$", re.I
)

REDACTED = "[REDACTED]"


def is_secret_file(path: str) -> bool:
    return bool(SECRET_FILES.search(path)) and not ALLOWED_ENV_TEMPLATES.search(path)


def redact(text: str) -> tuple[str, int]:
    """(text with credentials replaced, how many were found)."""
    count = 0

    def pem(_m: re.Match) -> str:
        nonlocal count
        count += 1
        return f"-----BEGIN PRIVATE KEY-----\n{REDACTED}\n-----END PRIVATE KEY-----"

    def assignment(m: re.Match) -> str:
        nonlocal count
        if _PLACEHOLDER.match(m.group("value")):
            return m.group(0)
        count += 1
        return f"{m.group('name')}{m.group('q')}{REDACTED}{m.group('q')}"

    def fmt(_m: re.Match) -> str:
        nonlocal count
        count += 1
        return REDACTED

    text = _PEM.sub(pem, text)
    text = _ASSIGNMENT.sub(assignment, text)
    text = _FORMATS.sub(fmt, text)
    return text, count
