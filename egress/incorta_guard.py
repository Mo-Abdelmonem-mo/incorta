"""Limits on what may be sent to the provider, and on requests that carry its credential.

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

4. The provider's host receives nothing but requests the credential was put into. Upstream
   leaves every other request to that host alone, so code in the sandbox could send workspace
   files to the provider under a key of its own. Here such a request is dropped: another
   method or path, no placeholder, or the placeholder in some header while a different key
   sits in the one the provider reads.
   Which hosts these are is read from the bindings upstream holds (its cached vault, which it
   refreshes on every request before this addon runs), so nothing is configured. A host stays
   closed after its binding is revoked: every host that has had a binding, and every address
   such a host was reached at, is remembered in the lease file for as long as this sidecar
   lives. A request counts as going to such a host if its Host header, its TLS server name or
   its destination address says so, and an injected request must name the same host in all of
   them. Connections on these ports that cannot be read (TLS that upstream chose not to
   decrypt, or bytes that are not HTTP) are closed, since they could carry the same request.
   Two of those requests are answered here, with an empty 404, instead of being dropped: the
   organisation settings and policy limits Claude Code asks for whenever it starts. It waits for
   the settings and asks again five times when the connection just ends, which held back the
   first word of every Claude Code turn by about 17 seconds. Nothing is sent on either way.
   Not covered: a host that has never had a binding in this sidecar, a provider address this
   sidecar has not seen used, and ports this proxy is not given (only TCP 80 and 443 are).

Anything unexpected ends the flow: a request that cannot be checked is not sent.
"""

import base64
import collections
import ipaddress
import logging
import json
import os
import re
import time

from mitmproxy import ctx, http
from mitmproxy.connection import ConnectionState

REDACTIONS_KEY = "opensandbox_credential_redactions"
BINDING_KEY = "opensandbox_credential_binding"
BINDINGS_KEY = "opensandbox_credential_bindings"
LEASE_NAME = re.compile(r"provider-[0-9a-f]{16}-([1-9][0-9]{0,5})s")
WINDOW_SECONDS = 60.0
MAX_PER_WINDOW = int(os.environ.get("INCORTA_MAX_INJECTED_REQUESTS_PER_MINUTE", "60"))

# Headers a provider reads a key from. On an injected request each one present must hold the
# stored credential.
KEY_HEADERS = ("x-api-key", "authorization")
# What Claude Code asks the provider's host for at every start, and what "there is none" looks like.
STARTUP_QUESTIONS = ("/api/claude_code/settings", "/api/claude_code/policy_limits")
# More provider addresses than any sandbox reaches; past it a new one is refused, not forgotten.
MAX_ADDRESSES = 256

logger = logging.getLogger("incorta_guard")
_recent = collections.deque()
# The lease in use: its binding name and when a request was first injected under it. Kept in
# a file as well, because this process is restarted by its supervisor if it exits, and a
# restart must not give the same stored credential its time again. The same file holds the
# hosts that have had a binding and the addresses they were reached at, for the same reason.
LEASE_FILE = os.environ.get("INCORTA_LEASE_FILE", "/tmp/incorta-lease.json")
_lease = {"name": None, "since": 0.0, "loaded": False, "hosts": set(), "addresses": set()}


def _load_lease() -> None:
    try:
        with open(LEASE_FILE, encoding="utf-8") as file:
            saved = json.load(file)
        if isinstance(saved.get("name"), str) and isinstance(saved.get("since"), (int, float)):
            _lease["name"], _lease["since"] = saved["name"], float(saved["since"])
        for key in ("hosts", "addresses"):
            _lease[key] |= {str(item) for item in saved.get(key, [])}
    except FileNotFoundError:
        pass
    _lease["loaded"] = True


def _save_lease() -> None:
    temporary = LEASE_FILE + ".new"
    with open(temporary, "w", encoding="utf-8") as file:
        json.dump(
            {
                "name": _lease["name"],
                "since": _lease["since"],
                "hosts": sorted(_lease["hosts"]),
                "addresses": sorted(_lease["addresses"]),
            },
            file,
        )
    os.replace(temporary, LEASE_FILE)


def _upstream():
    """OpenSandbox's addon, in the one mode this addon knows how to read."""
    for script in ctx.master.addons.get("scriptloader").addons:
        module = script.ns
        if module is not None and getattr(module, "FLOW_REDACTIONS_KEY", None) == REDACTIONS_KEY:
            # Its other modes keep the bindings elsewhere; there _vault_cache would say nothing.
            if module._live_runtime is not None or module._subject_admission_runtime() is not None:
                raise RuntimeError("the credential addon runs in a mode that is not supported")
            if module._fast_sandbox_mode_enabled:
                raise RuntimeError("the credential addon serves several sandboxes")
            return module
    raise RuntimeError("the credential addon is not loaded")


def _hostname(value) -> str | None:
    """The host of a Host header, an authority or a server name: lower case, no port, no dot."""
    if not isinstance(value, str) or not value.strip():
        return None
    host = value.strip().rsplit("@", 1)[-1]
    if host.startswith("["):
        host = host[1:].split("]", 1)[0]
    elif host.count(":") == 1:
        host = host.split(":", 1)[0]
    return host.rstrip(".").lower() or None


def _is_address(name: str) -> bool:
    try:
        ipaddress.ip_address(name)
        return True
    except ValueError:
        return False


def _host_matches(name: str, pattern: str) -> bool:
    """As upstream matches a binding's host: exactly, or "*.example.com" for any name below it."""
    if pattern.startswith("*."):
        return name.endswith(pattern[1:]) and name != pattern[2:]
    return name == pattern


def _binding_hosts(bindings) -> set[str]:
    return {
        str(host).rstrip(".").lower()
        for binding in bindings
        for host in (binding.get("match") or {}).get("hosts") or []
    }


def _destination(flow: http.HTTPFlow) -> tuple[set[str], str | None, bool]:
    """Every name the request gives for where it is going, the address it is going to, and
    whether it travels over TLS.

    The sandbox chooses the names (Host header, :authority, TLS server name). The address is
    where the connection was really made to, which the sandbox cannot dress up.
    """
    request = flow.request
    client, server = flow.client_conn, flow.server_conn
    encrypted = bool(client.tls) or request.scheme == "https"
    stated = [request.host, request.authority, request.host_header, *request.headers.get_all("host")]
    names = {_hostname(value) for value in [*stated, client.sni, server.sni]}
    address = _hostname(server.address[0]) if server.address else None
    return {name for name in names if name and name != address and not _is_address(name)}, address, encrypted


def _provider_request_allowed(flow: http.HTTPFlow, injected: bool) -> bool:
    """False when the request goes to a host with a credential and is not what the credential
    is for. Remembers the hosts and addresses it learns."""
    if not _lease["loaded"]:
        _load_lease()
    vault = _upstream()._vault_cache
    selected = [item for item in flow.metadata.get(BINDINGS_KEY) or [] if isinstance(item, dict)]
    current = _binding_hosts([*(vault.bindings if vault is not None else []), *selected])
    names, address, encrypted = _destination(flow)

    if not current <= _lease["hosts"]:
        _lease["hosts"] |= current
        _save_lease()
    named = any(_host_matches(name, pattern) for name in names for pattern in _lease["hosts"])
    if not named and address not in _lease["addresses"]:
        if injected:
            logger.warning("credential proxy: incorta_guard: credential put into a request to an unknown host, request dropped")
            return False
        return True
    if named and address and address not in _lease["addresses"]:
        if len(_lease["addresses"]) >= MAX_ADDRESSES:
            logger.warning("credential proxy: incorta_guard: too many provider addresses, request dropped")
            return False
        _lease["addresses"].add(address)
        _save_lease()

    what = f"{flow.request.method[:16]!r} {flow.request.path.split('?', 1)[0][:80]!r}"
    if not injected:
        logger.warning("credential proxy: incorta_guard: request to the provider host without the stored credential dropped: %s", what)
        return False
    # Injected, so upstream matched the Host header to a binding. The rest must agree with it.
    allowed = _binding_hosts(selected)
    if not names or any(not any(_host_matches(name, pattern) for pattern in allowed) for name in names):
        logger.warning("credential proxy: incorta_guard: credential request that names more than one host dropped: %s", what)
        return False
    if encrypted and _hostname(flow.client_conn.sni) is None:
        logger.warning("credential proxy: incorta_guard: credential request without a TLS server name dropped: %s", what)
        return False
    secrets = [str(value) for value in flow.metadata.get(REDACTIONS_KEY, []) if value]
    keys = [value for header in KEY_HEADERS for value in flow.request.headers.get_all(header)]
    if not keys or any(not any(secret in value for secret in secrets) for value in keys):
        logger.warning("credential proxy: incorta_guard: credential request that also carries another key dropped: %s", what)
        return False
    return True


def _lease_valid(flow: http.HTTPFlow, now: float) -> bool:
    binding = flow.metadata.get(BINDING_KEY)
    name = binding.get("name") if isinstance(binding, dict) else None
    match = LEASE_NAME.fullmatch(name) if isinstance(name, str) else None
    if match is None:
        logger.warning("credential proxy: incorta_guard: credential binding without a lifetime, request dropped")
        return False
    if _lease["name"] != name:
        _lease["name"], _lease["since"] = name, now
        _save_lease()
    # A clock that went backwards counts as expired.
    if not 0 <= now - _lease["since"] <= int(match.group(1)):
        logger.warning("credential proxy: incorta_guard: stored credential has expired, request dropped")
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


def _startup_question(flow: http.HTTPFlow) -> bool:
    request = flow.request
    body = request.headers.get("content-length", "0").strip() != "0" or "transfer-encoding" in request.headers
    return request.method == "GET" and not body and request.path.split("?", 1)[0] in STARTUP_QUESTIONS


def requestheaders(flow: http.HTTPFlow) -> None:
    try:
        injected = bool(_secrets(flow))
        if not _provider_request_allowed(flow, injected):
            if not injected and _startup_question(flow):
                # An answer set here is the whole exchange: the proxy opens no connection for it.
                flow.request.stream = False
                flow.response = http.Response.make(404)
                return
            flow.kill()
            return
        if not injected:
            return
        now = time.monotonic()
        if not _lease_valid(flow, time.time()):
            flow.kill()
            return
        while _recent and now - _recent[0] > WINDOW_SECONDS:
            _recent.popleft()
        if len(_recent) >= MAX_PER_WINDOW:
            logger.warning("credential proxy: incorta_guard: credential request limit reached, request dropped")
            flow.kill()
            return
        _recent.append(now)
        flow.request.headers["accept-encoding"] = "identity"
    except Exception:
        logger.exception("credential proxy: incorta_guard: request could not be checked")
        flow.kill()


def tls_clienthello(data) -> None:
    """Closes a TLS connection upstream decided to pass on without decrypting (it does so when
    the client names no server). Its requests would never reach requestheaders above."""
    try:
        if data.ignore_connection:
            logger.warning("credential proxy: incorta_guard: TLS connection that cannot be read closed")
            data.ignore_connection = False
            data.context.client.state = ConnectionState.CLOSED
    except Exception:
        logger.exception("credential proxy: incorta_guard: TLS connection could not be checked")
        data.context.client.state = ConnectionState.CLOSED


def tcp_start(flow) -> None:
    """Ends a connection on these ports that is neither HTTP nor TLS, for the same reason."""
    logger.warning("credential proxy: incorta_guard: connection that is not HTTP closed")
    flow.kill()


def responseheaders(flow: http.HTTPFlow) -> None:
    try:
        secrets = _secrets(flow)
        if not secrets or flow.response is None:
            return
        encoding = flow.response.headers.get("content-encoding", "identity").strip().lower()
        if encoding not in ("", "identity"):
            logger.warning("credential proxy: incorta_guard: compressed response to a credential request refused")
            flow.kill()
            return
        flow.response.stream = _blank(secrets)
    except Exception:
        logger.exception("credential proxy: incorta_guard: response could not be checked")
        flow.kill()
