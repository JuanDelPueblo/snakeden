#!/bin/sh
# SnakeDen writes this file. It protects the folders of the ZFS pools of this machine, and works without
# SnakeDen's program, because Docker and the shares can start before that one.
#
#   pools before   at the start, before ZFS opens the pools
#   pools missing  then: opens those of machine.toml that were open here before and that ZFS has forgotten
#   pools guard    after that: nothing can be written into the folder of a pool that isn't there
#   pools remember at a shutdown: which pools were open
#   pools bridge   lets the packets of VMs on a bridge pass through the firewall of Docker
set -eu
export LC_ALL=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

data=/var/lib/snakeden/machine
cache=/etc/zfs/zpool.cache

# The pools of machine.toml, and those that were open at the last shutdown.
names() {
  cat /etc/snakeden/pools "$data/pools" 2>/dev/null | grep -E '^[a-zA-Z][a-zA-Z0-9_.:-]*$' | sort -u
}

# Whether the first dataset of a pool belongs at /mnt/POOL. Some people only use the datasets below it.
is_mountable() {
  [ "$(zfs get -H -o value canmount "$1")" = on ] && [ "$(zfs get -H -o value mountpoint "$1")" = "/mnt/$1" ]
}

case ${1:-} in
  before)
    # The list of ZFS goes back together with the system, and a pool from after that would be forgotten.
    if [ -s "$data/zpool.cache" ]; then
      cp --update --preserve=timestamps "$data/zpool.cache" "$cache"
    fi
    # ZFS would take most of the memory, and gives it back too slowly when an app or a VM wants it.
    limit=$(($(awk '$1 == "MemTotal:" { print $2 }' /proc/meminfo) / 4096))
    own=$(tr -d '[:space:]' 2>/dev/null </etc/snakeden/zfs-memory || true)
    case $own in
      '') ;;
      *[!0-9]* | 0* | ? | ??) echo "Ignoring /etc/snakeden/zfs-memory: it isn't a number of MiB." ;;
      *) limit=$own ;;
    esac
    if [ -e /sys/module/zfs/parameters/zfs_arc_max ]; then
      echo "$((limit * 1024 * 1024))" >/sys/module/zfs/parameters/zfs_arc_max
      echo "The cache of ZFS may use $limit MiB."
    fi
    ;;
  missing)
    # ZFS forgets a pool as soon as it opens the others without it, for example when a cable was loose for one
    # start. A person opens a pool for the first time. Without -f, one that another system has used last stays
    # closed.
    grep -E '^[a-zA-Z][a-zA-Z0-9_.:-]*$' /etc/snakeden/pools 2>/dev/null | while read -r pool; do
      grep -qxF "$pool" "$data/pools.known" 2>/dev/null || continue
      zpool list "$pool" >/dev/null 2>&1 || zpool import -N -R /mnt -o cachefile="$cache" "$pool" || true
    done
    ;;
  guard)
    for pool in $(names); do
      folder=/mnt/$pool
      if zpool list "$pool" >/dev/null 2>&1 && ! is_mountable "$pool"; then continue; fi
      mountpoint -q "$folder" && continue
      # An app would make a new folder there and begin with nothing. A pool can still be mounted over it.
      mkdir -p "$folder"
      chattr +i "$folder"
      echo "The pool $pool isn't open, so nothing can be written into $folder."
    done
    ;;
  remember)
    # Without its module, ZFS knows no pools, and that must not count.
    [ -e /sys/module/zfs ] || exit 0
    mkdir -p "$data"
    # "none" means that somebody opened the pool only for now.
    zpool get -H -o name,value cachefile | awk '$2 != "none" { print $1 }' >"$data/pools.new"
    cat "$data/pools.known" "$data/pools.new" 2>/dev/null | sort -u >"$data/pools.known.new"
    mv "$data/pools.known.new" "$data/pools.known"
    mv "$data/pools.new" "$data/pools"
    if [ -s "$cache" ]; then cp --preserve=timestamps "$cache" "$data/zpool.cache"; fi
    ;;
  bridge)
    # As soon as something loads br_netfilter, what passes a bridge goes through the rules of Docker too,
    # which drop everything that isn't for an app. Only bridges with a real network card count.
    for port in /sys/class/net/*/brif/*; do
      if [ -e "/sys/class/net/${port##*/}/device" ]; then echo "${port%/brif/*}"; fi
    done | sort -u | while read -r bridge; do
      bridge=${bridge##*/}
      for program in iptables ip6tables; do
        command -v "$program" >/dev/null || continue
        "$program" --wait --numeric --list DOCKER-USER >/dev/null 2>&1 || continue
        set -- DOCKER-USER --in-interface "$bridge" --out-interface "$bridge" --jump ACCEPT
        "$program" --wait --check "$@" 2>/dev/null || "$program" --wait --insert "$@"
      done
    done
    ;;
  *)
    echo "Unknown command: ${1:-}" >&2
    exit 1
    ;;
esac
