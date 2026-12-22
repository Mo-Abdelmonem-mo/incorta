"""Closes every port of an allowed site except the two that pass through the credential proxy,
and puts a guard in front of the sandbox's preview port.

Runs once as the sidecar's entry point, installs one packet filter table, starts the preview
guard, then becomes the OpenSandbox supervisor it was given as arguments.

Outbound. OpenSandbox allows a site named by domain on every port and protocol, and its server
refuses a port list for such a site. Only TCP 80 and 443 are led into the proxy, where
incorta_guard.py decides what a provider may be sent; any other port, and UDP 443 (HTTP/3),
would reach the provider with nothing in between. The table below lets a packet leave only if
it is loopback, an answer on a connection that already exists, the sidecar's own DNS query
(mark 1, as OpenSandbox sets it), TCP to port 80 or 443, or goes to an address the policy
allows by number, on the ports given there (the package mirror). Everything else is dropped.
Ports 80 and 443 of the machine's DNS server are dropped too: OpenSandbox allows that address
on every port, and on many networks it is the router, with its administration page.

Inbound. The preview port (8080) is published on the host and the sandbox server forwards to it,
so any program on the machine could read what a chat serves there. Every connection for that
port that does not come from inside the sandbox is led to the guard's port instead, where
incorta_preview.py lets through only the API (see that file). A connection that is somehow not
led there is dropped, and so is IPv6 to either port: the guard listens on IPv4 only.

The guard's listener is opened here and stays open in the supervisor this program becomes, the
sidecar's first process. The port is therefore taken before the workspace's container exists
and for as long as the sidecar lives, whatever happens to the guard itself.

It is a table of its own, so OpenSandbox rewriting its table when the policy changes does not
touch it, and a packet leaves only if both tables accept it. An address added to the policy
later, while the sandbox runs, is not opened here; the API never does that.

If the policy cannot be read, the table cannot be installed or the guard cannot be started,
the sidecar does not start.
"""

import ipaddress
import json
import os
import re
import socket
import subprocess
import sys

TABLE = "incorta_ports"
PROXIED_PORTS = "80, 443"
PREVIEW_PORT = 8080
# Next to the sidecar's own ports (18080 its API, 18081 the proxy). Nothing in the sandbox can use it.
GUARD_PORT = 18079
GUARD = "/opt/incorta_preview.py"
# The account the guard runs as: it needs nothing but its listener and a loopback connection.
GUARD_USER = 65534
# How the API hands the sidecar the public half of the sandbox's preview key: as one entry of a
# variable the sandbox server passes on to the sidecar and to nothing else. It is taken out
# again below, so OpenSandbox never reads it.
CARRIER_ENV = "OPENSANDBOX_EGRESS_METRICS_EXTRA_ATTRS"
CARRIER_NAME = "incorta_preview_key"
VERIFIER_ENV = "INCORTA_PREVIEW_VERIFIER"


def resolvers(text: str) -> list[str]:
    """One drop rule for the web ports of each DNS server this sidecar was given."""
    rules = []
    for line in text.splitlines():
        words = line.split()
        if len(words) < 2 or words[0] != "nameserver":
            continue
        address = ipaddress.ip_address(words[1].split("%", 1)[0])
        if address.is_loopback:
            continue
        family = "ip" if address.version == 4 else "ip6"
        rules.append(f"{family} daddr {address} meta l4proto {{ tcp, udp }} th dport {{ {PROXIED_PORTS} }} drop")
    return rules


def numbered_targets(policy: dict) -> list[str]:
    """One accept rule for each allowed target that is an address or a network."""
    if policy.get("defaultAction") != "deny":
        raise ValueError("the egress policy does not deny by default")
    rules = []
    for rule in policy.get("egress") or []:
        if rule.get("action") != "allow":
            continue
        try:
            network = ipaddress.ip_network(str(rule.get("target")), strict=False)
        except ValueError:
            continue  # A domain: ports 80 and 443 only, which the fixed rules cover.
        ports = [str(port) for port in rule.get("ports") or []]
        if any(re.fullmatch(r"[0-9]{1,5}(-[0-9]{1,5})?", port) is None for port in ports):
            raise ValueError("the egress policy has a port that is not a number or a range")
        family = "ip" if network.version == 4 else "ip6"
        rules.append(f"{family} daddr {network} " + (f"tcp dport {{ {', '.join(ports)} }} accept" if ports else "accept"))
    return rules


def chain(name: str, header: str, lines: list[str]) -> str:
    body = "\n".join(f"\t\t{line}" for line in lines)
    return f"\tchain {name} {{\n\t\t{header}\n{body}\n\t}}\n"


def ruleset(policy: dict, resolver_config: str) -> str:
    output = [
        'oifname "lo" accept',
        "ip daddr 127.0.0.0/8 accept",
        "ip6 daddr ::1 accept",
        "ct state established,related accept",
        "meta mark 0x00000001 accept",
        "icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert } accept",
        *resolvers(resolver_config),
        f"tcp dport {{ {PROXIED_PORTS} }} accept",
        *numbered_targets(policy),
        "drop",
    ]
    # Before routing, so it also covers what Docker forwards from the published port.
    to_guard = [f'iifname != "lo" meta nfproto ipv4 tcp dport {PREVIEW_PORT} redirect to :{GUARD_PORT}']
    # A redirected connection arrives here for the guard's port. One still for the preview port
    # was not redirected, and must not reach the workspace's server.
    input_ = [
        f'iifname != "lo" tcp dport {PREVIEW_PORT} drop',
        f'iifname != "lo" meta nfproto ipv6 tcp dport {GUARD_PORT} drop',
    ]
    return (
        f"table inet {TABLE}\ndelete table inet {TABLE}\ntable inet {TABLE} {{\n"
        + chain("output", "type filter hook output priority 10; policy drop;", output)
        + chain("preview_to_guard", "type nat hook prerouting priority -100; policy accept;", to_guard)
        + chain("input", "type filter hook input priority 10; policy accept;", input_)
        + "}\n"
    )


def take_verifier(environment: dict) -> str:
    """Removes the preview key's entry from the carrier variable and returns its value, or ''."""
    entries = [entry for entry in environment.get(CARRIER_ENV, "").split(",") if entry]
    ours = [entry for entry in entries if entry.startswith(CARRIER_NAME + "=")]
    others = [entry for entry in entries if entry not in ours]
    if others:
        environment[CARRIER_ENV] = ",".join(others)
    else:
        environment.pop(CARRIER_ENV, None)
    return ours[0].split("=", 1)[1] if len(ours) == 1 else ""


def start_guard(verifier: str) -> None:
    """Opens the guard's port and starts the guard on it. The listener stays open in this process."""
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    # No address or port sharing is asked for: nothing else may bind this port while it is held.
    listener.bind(("0.0.0.0", GUARD_PORT))
    listener.listen(128)
    descriptor = listener.detach()
    os.set_inheritable(descriptor, True)
    subprocess.Popen(  # noqa: S603 - fixed arguments
        [sys.executable, "-I", GUARD, str(descriptor)],
        pass_fds=[descriptor],
        env={"PATH": os.environ.get("PATH", ""), VERIFIER_ENV: verifier},
        user=GUARD_USER,
        group=GUARD_USER,
        extra_groups=[],
        stdin=subprocess.DEVNULL,
    )


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit("incorta_ports: no command to run")
    try:
        with open("/etc/resolv.conf", encoding="utf-8") as resolver_config:
            rules = ruleset(json.loads(os.environ["OPENSANDBOX_EGRESS_RULES"]), resolver_config.read())
        subprocess.run(["nft", "-f", "-"], input=rules, text=True, check=True, timeout=20)
    except Exception as error:  # noqa: BLE001 - whatever it is, the sidecar must not start
        raise SystemExit(f"incorta_ports: the port filter was not installed ({type(error).__name__}); not starting") from None
    print("incorta_ports: port filter installed", flush=True)
    try:
        start_guard(take_verifier(os.environ))
    except Exception as error:  # noqa: BLE001 - without the guard the preview port must not be reachable at all
        raise SystemExit(f"incorta_ports: the preview guard was not started ({type(error).__name__}); not starting") from None
    os.execv(sys.argv[1], sys.argv[1:])


if __name__ == "__main__":
    main()
