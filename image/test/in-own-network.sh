#!/bin/bash
# Runs a rehearsal in a network of its own, without root and without a change to this computer:
#
#   in-own-network.sh COMMAND...
#
# The command is root in there, but only over what belongs to you: it can make bridges, network cards and
# rules of a firewall, and all of them are gone with its end. "sudo" does nothing more there. It reaches the
# internet, and no private address of the network around this computer.
#
# It needs pasta (the package passt), and that you may open /dev/kvm.
set -euo pipefail

if [ "${1:-}" != --inside ]; then
  work="${WORK:-$HOME/snakeden-rehearsal}"; mkdir -p "$work"
  exec env WORK="$work" pasta --quiet --config-net --address 10.77.0.2 --netmask 24 --gateway 10.77.0.1 --ipv4-only \
    -- unshare --mount -- "$0" --inside "$@"
fi
shift
own="$WORK/own"; rm -rf "$own"; mkdir -p "$own/etc" "$own/bin" "$own/run"
mount --make-rprivate /
# A copy that programs can change. What only the real root can read isn't in it.
cp -rL --no-preserve=ownership /etc/. "$own/etc/" 2> /dev/null || true
printf 'nameserver 9.9.9.9\nnameserver 149.112.112.112\n' > "$own/etc/resolv.conf"
mount --bind "$own/etc" /etc
mount --bind "$own/run" /run
mkdir -p /run/netns /run/lock /run/systemd/resolve
cp /etc/resolv.conf /run/systemd/resolve/resolv.conf
for net in 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16; do
  ip route add unreachable "$net" metric 9999
done
# The options of sudo that the scripts use.
cat > "$own/bin/sudo" <<'SH'
#!/bin/bash
while [ $# -gt 0 ]; do
  case "$1" in --*) shift ;; *=*) export "${1?}"; shift ;; *) break ;; esac
done
case "$1 ${2:-}" in
  "apt-get "* | "sysctl kernel."*) exit 0 ;;
esac
exec "$@"
SH
chmod +x "$own/bin/sudo"
export PATH="$own/bin:$PATH:/usr/sbin:/sbin" USER=root HOME="$own"
unset XDG_RUNTIME_DIR
# This is the first program in here. Linux ends all others with it, such as machines and servers.
"$@"
