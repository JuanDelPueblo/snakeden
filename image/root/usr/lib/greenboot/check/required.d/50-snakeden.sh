#!/bin/bash
# After an update, greenboot runs this. If it fails on every try, the machine
# goes back to the version before.
set -eu

# Greenboot would also restart a machine again and again without an update. But
# when a version has worked here before, the cause is something else, such as a
# broken disk, and a restart or an older version doesn't help. The same goes for
# a machine that was just installed, which has no version to go back to.
if [ ! -s /var/lib/snakeden/healthy-versions ] || /usr/libexec/snakeden/version worked; then
  echo "Nothing to check: this is not the first start after an update"
  exit 0
fi

modprobe zfs
# One call for each: with several names, systemctl is content if one is active.
for service in sshd snakeden-firewall docker; do
  systemctl is-active "$service.service" || { echo "$service does not run"; exit 1; }
done
docker version --format '{{.Server.Version}}'

# Every pool that this machine had when it shut down has to be there again. Its
# first dataset can be encrypted, or not meant to be mounted.
/usr/libexec/snakeden/pools | while read -r pool; do
  zpool list -H -o name,health "$pool"
  [ "$(zfs get -H -o value keystatus "$pool")" = unavailable ] || ! /usr/libexec/snakeden/is-mountable "$pool" || mountpoint "/var/mnt/$pool"
done
