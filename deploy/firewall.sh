#!/usr/bin/env bash
# Lets only the named addresses reach the published ports 80 and 443. Docker's rules bypass ufw for
# published ports, so the filter is a chain of its own, called from Docker's DOCKER-USER chain.
#
#   bash deploy/firewall.sh --allow 203.0.113.7,198.51.100.0/24            # shows what it would do
#   bash deploy/firewall.sh --allow 203.0.113.7,198.51.100.0/24 --apply    # does it (as root)
#   bash deploy/firewall.sh --remove --apply                               # undoes it
#
#   --interface NAME   the public interface; without it, the one that holds the default route
#
# It never touches INPUT, so it can neither block SSH nor protect it. Everything else that comes in
# on the public interface for a container is dropped. Running it again replaces the list in one step.
# So it refuses to run on a server where containers of anything else are published: they would be cut
# off. Use deploy/behind-proxy.yml there. The rules do not survive a reboot: docs/DEPLOYMENT.md has the unit that sets them again.
set -euo pipefail

chain=INCORTA-PUBLIC
usage() { sed -n '5,9p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
stop() { echo "$1" >&2; exit 2; }

allow='' interface='' apply=false remove=false
while [ $# -gt 0 ]; do
  case $1 in
    --allow) [ $# -ge 2 ] || usage; allow=$2; shift 2 ;;
    --interface) [ $# -ge 2 ] || usage; interface=$2; shift 2 ;;
    --apply) apply=true; shift ;;
    --remove) remove=true; shift ;;
    *) usage ;;
  esac
done

# Runs a command, or only shows it.
run() { if $apply; then "$@"; else printf '  %s\n' "$*"; fi; }

$apply || echo "Nothing is changed without --apply. The commands would be:"
if $apply && [ "$(id -u)" -ne 0 ]; then stop "Changing the firewall needs root."; fi
command -v iptables >/dev/null || stop "iptables is not installed."

# Whether this firewall has Docker's chain. Without root it cannot be read: assumed for the preview.
has_docker_chain() { if [ "$(id -u)" -eq 0 ]; then "$1" -w -n -L DOCKER-USER >/dev/null 2>&1; else command -v "$1" >/dev/null; fi; }

if $remove; then
  for tool in iptables ip6tables; do
    has_docker_chain "$tool" || continue
    # Removed by its content, whatever interface it was made for.
    "$tool" -w -S DOCKER-USER 2>/dev/null | grep -- "-j $chain\$" | while read -r _ _ rule; do
      # shellcheck disable=SC2086 # the words of one rule
      run "$tool" -w -D DOCKER-USER $rule
    done || true
    if "$tool" -w -n -L "$chain" >/dev/null 2>&1; then
      run "$tool" -w -F "$chain"
      run "$tool" -w -X "$chain"
    fi
  done
  if $apply; then echo "Removed. Ports 80 and 443 are open to whoever can reach PUBLISH_ADDRESS."; fi
  exit 0
fi

[ -n "$allow" ] || stop "Name who may connect: --allow <IPv4 address or range>[,...]. An empty list is refused."
IFS=, read -r -a sources <<<"$allow"
for source in "${sources[@]}"; do
  [[ $source =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})(/([0-9]{1,2}))?$ ]] || stop "Not an IPv4 address or range: $source"
  for part in "${BASH_REMATCH[@]:1:4}"; do [ "$((10#$part))" -le 255 ] || stop "Not an IPv4 address or range: $source"; done
  prefix=${BASH_REMATCH[6]:-32}
  if [ "$((10#$prefix))" -gt 32 ]; then stop "Not an IPv4 address or range: $source"; fi
  if [ "$((10#$prefix))" -lt 8 ]; then stop "$source is most of the internet. Name the addresses that need access."; fi
done

[ -n "$interface" ] || interface=$(ip -4 route show default | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n 1)
[ -n "$interface" ] || stop "No default route: name the public interface with --interface."
ip link show dev "$interface" >/dev/null 2>&1 || stop "There is no interface $interface: with a wrong name the rules would match nothing."

has_docker_chain iptables || stop "Docker's DOCKER-USER chain does not exist. Is Docker running, with its own firewall rules on?"

# These rules drop everything that is not for this application, so they would cut other containers off.
# Ports on loopback or on docker0, where the sandboxes are, are not reached through the public interface.
bridge=$(ip -4 -o addr show dev docker0 2>/dev/null | sed -n 's/.* inet \([0-9.]*\).*/\1/p' | head -n 1)
others=$(docker ps --format '{{.Label "com.docker.compose.project"}}|{{.Names}}|{{.Ports}}' | awk -F'|' -v bridge="$bridge" '
  $1 == "incorta-prod" { next }
  { count = split($3, ports, ", ")
    for (i = 1; i <= count; i++) if (ports[i] ~ /->/ && ports[i] !~ /^127\./ && (bridge == "" || index(ports[i], bridge ":") != 1)) { print "  " $2; next } }')
if [ -n "$others" ]; then
  stop "Refused: other containers on this server have published ports, and these rules would cut them off:
$others"
fi

# Loaded as a whole, so that there is no moment without a filter. A chain named here is emptied
# first; --noflush leaves every other rule alone.
rules() {
  echo '*filter'
  echo ":$chain - [0:0]"
  echo "-A $chain -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN"
  if [ "$1" = iptables ]; then
    for source in "${sources[@]}"; do
      for port in 80 443; do echo "-A $chain -s $source -p tcp -m conntrack --ctorigdstport $port -j RETURN"; done
    done
  fi
  echo "-A $chain -j DROP"
  echo COMMIT
}

for tool in iptables ip6tables; do
  # No IPv6 rules by Docker: it forwards no IPv6 to containers, and there is nothing to filter.
  has_docker_chain "$tool" || continue
  if $apply; then
    rules "$tool" | "$tool-restore" -w --noflush
  else
    echo "  $tool-restore -w --noflush, with:"
    rules "$tool" | sed 's/^/    /'
  fi
  if $apply && "$tool" -w -C DOCKER-USER -i "$interface" -j "$chain" 2>/dev/null; then continue; fi
  run "$tool" -w -I DOCKER-USER 1 -i "$interface" -j "$chain"
done

if $apply; then echo "Applied on $interface for: $allow. Undo: bash deploy/firewall.sh --remove --apply"; fi
cat <<'NOTE'
Not changed here: traffic to the server itself. Set it with ufw, SSH first, from a second open session:
  ufw allow from <your address> to any port 22 proto tcp
  ufw default deny incoming
Then check from another network which ports are open.
NOTE
