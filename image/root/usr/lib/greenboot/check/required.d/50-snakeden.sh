#!/bin/bash
# After an update, greenboot runs this. If it fails on every try, the machine
# goes back to the version before.
set -eu

modprobe zfs
systemctl is-active sshd.service snakeden-firewall.service docker.service
docker version --format '{{.Server.Version}}'

# Every pool that this machine had when it shut down has to be there again.
/usr/lib/snakeden/pools | while read -r pool; do
  zpool list -H -o name,health "$pool"
  mountpoint "/var/mnt/$pool"
done
