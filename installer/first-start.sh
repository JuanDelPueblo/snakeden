#!/bin/bash
# The first start of a server that make-stick.sh has installed. first-start.service runs it until it works,
# and each part may run again. "journalctl -u first-start" shows what it does.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8 HOME=/root

folder=/var/lib/first-start
# shellcheck source=/dev/null
. "$folder/settings"
apt() { apt-get -qq -o DPkg::Lock::Timeout=600 -o Dpkg::Use-Pty=0 -y "$@" < /dev/null; }
# once NAME COMMAND...: not again after it has worked.
once() {
  local name="$1"; shift
  [ ! -e "$folder/$name.done" ] || return 0
  echo "$name"
  # Not in a condition, or "set -e" wouldn't count in there.
  "$@"
  touch "$folder/$name.done"
}
# add_repository NAME KEY-URL LINE
add_repository() {
  curl -fsSL --retry 5 "$2" -o "/etc/apt/keyrings/$1.new"
  mv "/etc/apt/keyrings/$1.new" "/etc/apt/keyrings/$1.asc"
  echo "deb [signed-by=/etc/apt/keyrings/$1.asc] $3" > "/etc/apt/sources.list.d/$1.list"
}

packages() {
  mkdir -p /etc/apt/keyrings
  add_repository docker https://download.docker.com/linux/debian/gpg "https://download.docker.com/linux/debian trixie stable"
  add_repository tailscale https://pkgs.tailscale.com/stable/debian/trixie.asc "https://pkgs.tailscale.com/stable/debian trixie main"
  apt update
  apt install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin tailscale
  docker info > /dev/null
}

join_tailscale() {
  [ -e "$folder/tailscale-key" ] || return 0
  tailscale up --auth-key="file:$folder/tailscale-key" --timeout=60s
  rm -f "$folder/tailscale-key"
}

newest_snakeden() {
  local token
  token="$(curl -fsSL --retry 5 'https://ghcr.io/token?scope=repository:juandelpueblo/snakeden:pull' | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')"
  curl -fsSL --retry 5 -H "Authorization: Bearer $token" 'https://ghcr.io/v2/juandelpueblo/snakeden/tags/list?n=10000' |
    grep -oE '"[0-9]+\.[0-9]+\.[0-9]+"' | tr -d '"' | sort --version-sort | tail -n 1
}
install_snakeden() {
  local image
  [ "$snakeden" != none ] || return 0
  [ "$snakeden" != newest ] || snakeden="$(newest_snakeden)"
  image="ghcr.io/juandelpueblo/snakeden:$snakeden"
  docker run --rm --entrypoint cat "$image" dist/agent/install.sh > "$folder/install.sh"
  SNAKEDEN_IMAGE="$image" sh "$folder/install.sh" --setup
}

once "Docker and Tailscale" packages
once "The Tailscale network" join_tailscale
once "SnakeDen" install_snakeden
if [ -e "$folder/extra/first-start.sh" ]; then bash "$folder/extra/first-start.sh"; fi
systemctl disable --quiet first-start.service
echo "The first start is complete."
