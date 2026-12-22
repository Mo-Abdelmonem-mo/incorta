#!/usr/bin/env bash
# Makes a disposable Ubuntu 24.04 machine look like a server on which every project has an ordinary account with a Docker
# of its own (rootless) and the server-wide Docker is switched off for good. Then this account gets one for the application,
# and the account `other` gets one with a project in it.
#
#   DISPOSABLE_MACHINE=yes DOCKER_VERSION=29.8.2 bash deploy/test/rootless-machine.sh     as an account that may use sudo
set -euo pipefail
[ "${DISPOSABLE_MACHINE:-}" = yes ] || { echo "Only for a machine that can be thrown away: set DISPOSABLE_MACHINE=yes." >&2; exit 2; }
step() { printf '\n== %s\n' "$1"; }

step "Docker ${DOCKER_VERSION:=29.8.2}, server-wide service off for good"
sudo apt-get update -q >/dev/null
if ! apt-cache madison docker-ce | grep -q "$DOCKER_VERSION"; then
  sudo install -m 0755 -d /etc/apt/keyrings
  sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" | sudo tee /etc/apt/sources.list.d/docker-rehearsal.list >/dev/null
  sudo apt-get update -q >/dev/null
fi
wanted=$(apt-cache madison docker-ce | awk -v v="$DOCKER_VERSION" 'index($3, v) {print $3; exit}')
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q --allow-downgrades "docker-ce=$wanted" "docker-ce-cli=$wanted" "docker-ce-rootless-extras=$wanted" uidmap slirp4netns fuse-overlayfs dbus-user-session >/dev/null
sudo systemctl stop docker.socket docker.service containerd.service
sudo systemctl mask docker.socket docker.service containerd.service 2>/dev/null
sudo ip link delete docker0 2>/dev/null || true
sudo rm -f /run/docker.sock
sudo sysctl -q -w net.ipv4.ip_forward=0
echo "AppArmor limits unprivileged namespaces: $(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)"

# A Docker of its own for one account: starts with the machine, and answers on /run/user/<id>/docker.sock.
own_docker() {
  local name=$1 id
  id=$(id -u "$name")
  grep -q "^$name:" /etc/subuid || sudo usermod --add-subuids "$((id * 65536 + 100000))-$((id * 65536 + 165535))" --add-subgids "$((id * 65536 + 100000))-$((id * 65536 + 165535))" "$name"
  sudo loginctl enable-linger "$name"
  for _ in $(seq 1 30); do [ -S "/run/user/$id/bus" ] && break; sleep 1; done
  (cd / && sudo -u "$name" env -i HOME="$(getent passwd "$name" | cut -d: -f6)" USER="$name" XDG_RUNTIME_DIR="/run/user/$id" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$id/bus" PATH=/usr/bin:/usr/sbin:/bin:/sbin dockerd-rootless-setuptool.sh install --skip-iptables 2>&1 | tail -2) || { sudo journalctl "_UID=$id" --no-pager | grep dockerd | tail -20; exit 1; }
}

step "The account of another project"
# GitHub's machine gives every account the directories of one, and one account rights to every home directory.
sudo sed -i '/^XDG_/d' /etc/environment
if command -v setfacl >/dev/null; then sudo setfacl -b -k /home; fi
sudo useradd -m -s /bin/bash other
own_docker other
sudo -u other sh -c 'umask 077; echo secret-of-the-other-project > ~/secret.txt'

step "The account of the application"
me=$(id -un) uid=$(id -u)
# Containers must reach the ports of the sandboxes, and with the usual port driver only the machine itself does. This one
# brings a published port to 10.0.2.100, an address inside this account's network that its containers can open.
mkdir -p ~/.config/systemd/user/docker.service.d ~/.config/docker
printf '[Service]\nEnvironment=DOCKERD_ROOTLESS_ROOTLESSKIT_NET=slirp4netns\nEnvironment=DOCKERD_ROOTLESS_ROOTLESSKIT_PORT_DRIVER=slirp4netns\n' >~/.config/systemd/user/docker.service.d/network.conf
printf '{ "host-gateway-ips": ["10.0.2.100"] }\n' >~/.config/docker/daemon.json
# Everything this account runs, sandboxes included, shares one hard limit.
sudo mkdir -p "/etc/systemd/system/user-$uid.slice.d"
printf '[Slice]\nMemoryMax=%s\nMemorySwapMax=0\nCPUQuota=%s\nTasksMax=%s\n' "${ACCOUNT_MEMORY:-12G}" "${ACCOUNT_CPU:-400%}" "${ACCOUNT_TASKS:-6000}" | sudo tee "/etc/systemd/system/user-$uid.slice.d/limits.conf" >/dev/null
sudo systemctl daemon-reload
own_docker "$me"
export DOCKER_HOST=unix:///run/user/$uid/docker.sock
docker info --format 'Docker {{.ServerVersion}}, {{.SecurityOptions}}, cgroup {{.CgroupVersion}} through {{.CgroupDriver}}, storage {{.Driver}}'
for limit in memory.max cpu.max pids.max; do echo "$limit of this account: $(cat "/sys/fs/cgroup/user.slice/user-$uid.slice/$limit")"; done
if [ -n "${GITHUB_ENV:-}" ]; then printf 'DOCKER_HOST=%s\nXDG_RUNTIME_DIR=/run/user/%s\n' "$DOCKER_HOST" "$uid" >>"$GITHUB_ENV"; fi
