#!/bin/bash
# After an update, greenboot runs this. If it fails on every try, the machine
# goes back to the version before.
set -eu

# Greenboot would also restart a machine again and again without an update. But
# when a version has worked here before, the cause is something else, such as a
# broken disk, and a restart or an older version doesn't help. The same goes for
# a machine that was just installed, which has no version to go back to.
healthy=/var/lib/snakeden/healthy-version
if [ ! -s "$healthy" ] || [ "$(cat "$healthy")" = "$(/usr/libexec/snakeden/version)" ]; then
  echo "Nothing to check: this is not the first start after an update"
  exit 0
fi

modprobe zfs
systemctl is-active sshd.service snakeden-firewall.service docker.service
docker version --format '{{.Server.Version}}'

# Every pool that this machine had when it shut down has to be there again.
/usr/libexec/snakeden/pools | while read -r pool; do
  zpool list -H -o name,health "$pool"
  mountpoint "/var/mnt/$pool"
done
