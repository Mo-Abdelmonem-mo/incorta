"""Three extra limits on requests that carry the provider credential.

Loaded by mitmproxy after OpenSandbox's own addon (OPENSANDBOX_EGRESS_MITMPROXY_SCRIPT), so
each hook here runs once that addon has decided whether to inject. It marks an injected flow
by storing the strings it redacts from response headers; this addon reads that list.

1. The credential is blanked out of the response body as well, as it is and in the common
   encodings of it (hex, Base64 at any alignment). Upstream redacts response headers only, so
   a provider that echoed the key in a body would hand it to the sandbox. A key that comes
   back altered in some other way, or only in part, is not recognised.
   The request asks for an uncompressed answer, and a compressed one is refused, because a
   compressed body cannot be searched and decoding it here would put a decompressor on the
   path that holds the key.
2. At most INCORTA_MAX_INJECTED_REQUESTS_PER_MINUTE requests may carry the credential. One
   sidecar serves one sandbox, so this bounds how fast code in that sandbox can spend the key.

3. A stored credential stops working on its own. The API names each binding
   "provider-<random>-<seconds>s"; from the first request injected under a name, that many
   seconds are allowed and then every further one is dropped. The vault has no expiry, and
   the API normally removes the credential itself; this is for an API that died and could not.
   Time is this process's own monotonic clock, so nothing depends on clocks agreeing. A
   binding whose name does not say how long it may live is not used at all.

Anything unexpected ends the flow: a request that cannot be checked is not sent.
"""

import base64
import collections
import logging
import json
import os
import re
import time

from mitmproxy import http

REDACTIONS_KEY = "opensandbox_credential_redactions"
BINDING_KEY = "opensandbox_credential_binding"
LEASE_NAME = re.compile(r"provider-[0-9a-f]{16}-([1-9][0-9]{0,5})s")
WINDOW_SECONDS = 60.0
MAX_PER_WINDOW = int(os.environ.get("INCORTA_MAX_INJECTED_REQUESTS_PER_MINUTE", "60"))

logger = logging.getLogger("incorta_guard")
_recent = collections.deque()
# The lease in use: its binding name and when a request was first injected under it. Kept in
# a file as well, because this process is restarted by its supervisor if it exits, and a
# restart must not give the same stored credential its time again.
LEASE_FILE = os.environ.get("INCORTA_LEASE_FILE", "/tmp/incorta-lease.json")
_lease = {"name": None, "since": 0.0, "loaded": False}


def _load_lease() -> None:
    _lease["loaded"] = True
    try:
        with open(LEASE_FILE, encoding="utf-8") as file:
            saved = json.load(file)
        if isinstance(saved.get("name"), str) and isinstance(saved.get("since"), (int, float)):
            _lease["name"], _lease["since"] = saved["name"], float(saved["since"])
    except FileNotFoundError:
        pass


def _save_lease() -> None:
    temporary = LEASE_FILE + ".new"
    with open(temporary, "w", encoding="utf-8") as file:
        json.dump({"name": _lease["name"], "since": _lease["since"]}, file)
    os.replace(temporary, LEASE_FILE)


def _lease_valid(flow: http.HTTPFlow, now: float) -> bool:
    binding = flow.metadata.get(BINDING_KEY)
    name = binding.get("name") if isinstance(binding, dict) else None
    match = LEASE_NAME.fullmatch(name) if isinstance(name, str) else None
    if match is None:
        logger.warning("incorta_guard: credential binding without a lifetime, request dropped")
        return False
    if not _lease["loaded"]:
        _load_lease()
    if _lease["name"] != name:
        _lease["name"], _lease["since"] = name, now
        _save_lease()
    # A clock that went backwards counts as expired.
    if not 0 <= now - _lease["since"] <= int(match.group(1)):
        logger.warning("incorta_guard: stored credential has expired, request dropped")
        return False
    return True


def _encodings(secret: bytes) -> set[bytes]:
    """The secret and the forms an echo of it is likely to take.

    Base64 of a text that contains the secret depends on where the secret starts, so each of
    the three alignments is covered, without the characters that also encode a neighbour.
    """
    forms = {secret, secret.hex().encode(), secret.hex().upper().encode()}
    for lead in range(3):
        encoded = base64.b64encode(b"\0" * lead + secret).rstrip(b"=")
        if (lead + len(secret)) % 3:
            encoded = encoded[:-1]
        core = encoded[(0, 2, 3)[lead]:]
        forms.update({core, core.replace(b"+", b"-").replace(b"/", b"_")})
    return {form for form in forms if len(form) >= 16}


def _secrets(flow: http.HTTPFlow) -> list[bytes]:
    values: set[bytes] = set()
    for value in flow.metadata.get(REDACTIONS_KEY, []):
        if value:
            values |= {str(value).encode("utf-8")} | _encodings(str(value).encode("utf-8"))
    return sorted(values, key=len, reverse=True)


def _blank(secrets: list[bytes]):
    """Returns a body filter that overwrites every secret with asterisks of the same length.

    The length never changes, so a Content-Length stays right. A secret can be split across two
    chunks: the end of a chunk that could be the start of a secret is held back until the next
    chunk shows whether it was.
    """
    held = b""

    def possible_start(data: bytes) -> int:
        longest = min(len(data), max(len(secret) for secret in secrets) - 1)
        for size in range(longest, 0, -1):
            tail = data[-size:]
            if any(secret.startswith(tail) for secret in secrets):
                return size
        return 0

    def modify(chunk: bytes):
        nonlocal held
        data = held + chunk
        for secret in secrets:
            data = data.replace(secret, b"*" * len(secret))
        keep = 0 if chunk == b"" else possible_start(data)
        held = data[len(data) - keep:] if keep else b""
        out = data[: len(data) - keep]
        return [out] if out else []

    return modify


def requestheaders(flow: http.HTTPFlow) -> None:
    try:
        if not _secrets(flow):
            return
        now = time.monotonic()
        if not _lease_valid(flow, time.time()):
            flow.kill()
            return
        while _recent and now - _recent[0] > WINDOW_SECONDS:
            _recent.popleft()
        if len(_recent) >= MAX_PER_WINDOW:
            logger.warning("incorta_guard: credential request limit reached, request dropped")
            flow.kill()
            return
        _recent.append(now)
        flow.request.headers["accept-encoding"] = "identity"
    except Exception:
        logger.exception("incorta_guard: request could not be checked")
        flow.kill()


def responseheaders(flow: http.HTTPFlow) -> None:
    try:
        secrets = _secrets(flow)
        if not secrets or flow.response is None:
            return
        encoding = flow.response.headers.get("content-encoding", "identity").strip().lower()
        if encoding not in ("", "identity"):
            logger.warning("incorta_guard: compressed response to a credential request refused")
            flow.kill()
            return
        flow.response.stream = _blank(secrets)
    except Exception:
        logger.exception("incorta_guard: response could not be checked")
        flow.kill()
