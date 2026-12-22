#!/bin/bash
# After an update, greenboot runs this. If it fails on every try, the machine
# goes back to the version before.
set -eu

modprobe zfs
systemctl is-active sshd.service snakeden-firewall.service docker.service
docker version --format '{{.Server.Version}}'

# Every pool that this machine had when it shut down has to be there again.
if [ -s /etc/zfs/zpool.cache ]; then
  systemctl is-active zfs-import-cache.service
  zdb -C -U /etc/zfs/zpool.cache | sed -n "s/^    name: '\(.*\)'$/\1/p" | while read -r pool; do
    zpool list -H -o name,health "$pool"
  done
fi
