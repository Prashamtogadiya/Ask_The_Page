"""Page addresses without their secrets. A share link carries its key in the address (?sk=…, ?token=…, a signed
download), and the address is stored with the page, logged and shown to the model. Nothing here needs those parts: the
panel opens pages by the tab's own address."""

import re
from typing import Annotated

from pydantic import AfterValidator, Field

# names that say what they hold, as a part ("access_token", "X-Amz-Signature") or alone
_PART = re.compile(r"token|secret|signature|passw(?:or)?d|credential|api[_-]?key|session|auth|share[_-]?key", re.I)
_ALONE = re.compile(r"key|sk|sig|sid|pwd|pass|jwt|otp|code|ticket|invite|rlkey", re.I)
_MAX_NAME = 60  # real names are short
# or a value nobody typed: long, letters and digits mixed, no words apart
_RANDOM = re.compile(r"[\w.~=/%-]{16,}")


def is_secret_name(name: str) -> bool:
    return len(name) <= _MAX_NAME and bool(_ALONE.fullmatch(name) or _PART.search(name))


def _looks_random(value: str) -> bool:
    return bool(_RANDOM.fullmatch(value) and re.search(r"\d", value) and re.search(r"[A-Za-z]", value))


def _clean(params: str) -> str:
    kept = []
    for part in params.split("&"):
        name, _, value = part.partition("=")
        if not (is_secret_name(name) or _looks_random(value)):
            kept.append(part)
    return "&".join(kept)


def without_secrets(url: str) -> str:
    """The address without user:password@ and without parameters that hold a key; everything else as it was."""
    url = re.sub(r"^(\w[\w+.-]*://)[^/?#@]*@", r"\1", url)
    base, hash_mark, fragment = url.partition("#")
    path, question_mark, query = base.partition("?")
    out = path + (f"?{q}" if question_mark and (q := _clean(query)) else "")
    if hash_mark and "=" in fragment:  # "#access_token=…"; "#section-2" stays
        fragment = _clean(fragment)
    return out + (f"#{fragment}" if hash_mark and fragment else "")


PageUrl = Annotated[str, Field(max_length=4096), AfterValidator(without_secrets)]  # a page's address in a request
