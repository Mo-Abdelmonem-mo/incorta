"""Closes every port of an allowed site except the two that pass through the credential proxy.

Runs once as the sidecar's entry point, installs one packet filter table, then becomes the
OpenSandbox supervisor it was given as arguments.

OpenSandbox allows a site named by domain on every port and protocol, and its server refuses
a port list for such a site. Only TCP 80 and 443 are led into the proxy, where
incorta_guard.py decides what a provider may be sent; any other port, and UDP 443 (HTTP/3),
would reach the provider with nothing in between. The table below lets a packet leave only if
it is loopback, an answer on a connection that already exists, the sidecar's own DNS query
(mark 1, as OpenSandbox sets it), TCP to port 80 or 443, or goes to an address the policy
allows by number, on the ports given there (the package mirror). Everything else is dropped.

It is a table of its own, so OpenSandbox rewriting its table when the policy changes does not
touch it, and a packet leaves only if both tables accept it. An address added to the policy
later, while the sandbox runs, is not opened here; the API never does that.

If the policy cannot be read or the table cannot be installed, the sidecar does not start.
"""

import ipaddress
import json
import os
import re
import subprocess
import sys

TABLE = "incorta_ports"
PROXIED_PORTS = "80, 443"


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


def ruleset(policy: dict) -> str:
    lines = [
        'oifname "lo" accept',
        "ip daddr 127.0.0.0/8 accept",
        "ip6 daddr ::1 accept",
        "ct state established,related accept",
        "meta mark 0x00000001 accept",
        "icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert } accept",
        f"tcp dport {{ {PROXIED_PORTS} }} accept",
        *numbered_targets(policy),
        "drop",
    ]
    body = "\n".join(f"\t\t{line}" for line in lines)
    return (
        f"table inet {TABLE}\ndelete table inet {TABLE}\n"
        f"table inet {TABLE} {{\n\tchain output {{\n\t\ttype filter hook output priority 10; policy drop;\n{body}\n\t}}\n}}\n"
    )


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit("incorta_ports: no command to run")
    try:
        rules = ruleset(json.loads(os.environ["OPENSANDBOX_EGRESS_RULES"]))
        subprocess.run(["nft", "-f", "-"], input=rules, text=True, check=True, timeout=20)
    except Exception as error:  # noqa: BLE001 - whatever it is, the sidecar must not start
        raise SystemExit(f"incorta_ports: the port filter was not installed ({type(error).__name__}); not starting") from None
    print("incorta_ports: port filter installed", flush=True)
    os.execv(sys.argv[1], sys.argv[1:])


if __name__ == "__main__":
    main()
