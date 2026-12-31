#!/bin/sh
# SnakeDen writes this file. It makes the running network what the files say: SnakeDen's settings when they
# are there, else those that this machine had before. An undo calls it too, without SnakeDen's program.
#
#   network load CARD
set -eu
export LC_ALL=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

if [ "${1:-}" != load ] || [ -z "${2:-}" ]; then
  echo "Say: network load CARD" >&2
  exit 1
fi
card=$2
folder=/etc/NetworkManager/system-connections
bridge_of() { basename "$(readlink "/sys/class/net/$card/master")" 2>/dev/null || true; }
uuid_of() { sed -n 's/^uuid=//p' "$1"; }
# It takes a card over in several steps, and refuses to use it before the last one.
can_use() {
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    state=$(nmcli --get-values GENERAL.STATE device show "$card" 2>/dev/null || echo 0)
    [ "${state%% *}" -lt 30 ] || return 0
    sleep 0.3
  done
  return 1
}
active() { nmcli --terse --get-values UUID connection show --active; }

# VMs lose their bridge when it's set up again, and have to come back to it.
old=$(bridge_of)
ports=''
if [ "$old" ]; then
  for port in "/sys/class/net/$old/brif"/*; do
    port=${port##*/}
    [ "$port" = "$card" ] || [ "$port" = '*' ] || ports="$ports $port"
  done
fi

ours=''
for file in "$folder"/snakeden-lan*.nmconnection; do
  [ ! -e "$file" ] || ours="$ours $file"
done

nmcli connection reload
if [ "$ours" ]; then
  # Whoever had the card before has to let go of it.
  if command -v ifdown >/dev/null; then
    # The file doesn't have the card any more, but its state says that it's up, and how.
    if [ -e "/run/network/ifstate.$card" ] || grep -q "^$card=" /run/network/ifstate 2>/dev/null; then
      if command -v dhcpcd >/dev/null; then dhcpcd --exit "$card" >/dev/null 2>&1 || true; fi
      pkill -f "^dhclient .*$card" 2>/dev/null || true
      rm -f "/run/network/ifstate.$card"
      sed -i "/^$card=/d" /run/network/ifstate 2>/dev/null || true
    fi
  fi
  if systemctl is-active --quiet systemd-networkd.service; then networkctl reload || true; fi
  if ! active | grep -qxF "$(uuid_of "$(echo "$ours" | awk '{ print $1 }')")"; then ip address flush dev "$card" scope global || true; fi
  nmcli device set "$card" managed yes
  if ! can_use; then
    # It reads only at its start which cards belong to ifupdown.
    systemctl restart NetworkManager.service
    nmcli device set "$card" managed yes
    can_use || true
  fi
  # The bridge comes first, because the card can't take the place of an older one with the same name.
  for kind in bridge ethernet; do
    for file in $ours; do
      grep -q "^type=$kind\$" "$file" || continue
      nmcli --wait 60 connection up uuid "$(uuid_of "$file")" >/dev/null
    done
  done
else
  # Without their files, the settings of SnakeDen end, and their bridge goes.
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    [ "$(nmcli --terse --get-values NAME connection show --active | grep -c '^snakeden-lan')" != 0 ] || break
    sleep 1
  done
  ip link set dev "$card" nomaster 2>/dev/null || true
  if command -v ifquery >/dev/null && ifquery --list --allow auto --allow hotplug 2>/dev/null | grep -qx "$card"; then
    nmcli device set "$card" managed no 2>/dev/null || true
    ip address flush dev "$card" scope global || true
    # In a unit of its own. Else its DHCP client ends together with the service that has called this.
    systemd-run --quiet --scope ifup --force "$card"
  elif systemctl is-active --quiet systemd-networkd.service; then
    nmcli device set "$card" managed no 2>/dev/null || true
    networkctl reload
    networkctl reconfigure "$card"
  else
    nmcli device set "$card" managed yes
    nmcli device connect "$card" >/dev/null
  fi
fi

new=$(bridge_of)
if [ "$new" ] && [ "$ports" ]; then
  # NetworkManager takes them off some moments after it was told to set up the bridge.
  for _ in 1 2 3 4 5; do
    for port in $ports; do
      [ ! -e "/sys/class/net/$port" ] || [ -e "/sys/class/net/$new/brif/$port" ] || ip link set dev "$port" master "$new" || true
    done
    sleep 1
  done
fi
/usr/local/lib/snakeden/pools bridge || true
