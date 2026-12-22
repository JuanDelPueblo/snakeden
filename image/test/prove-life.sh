#!/bin/bash
# The life of a machine: installed, started, updated, broken, and installed again.
cd "$(dirname "$0")"; . ./lib.sh
answers="$WORK/answers"; mkdir -p "$answers"

say "Install the first version on an empty disk"
tag first
start=$SECONDS
install_disk first "$WORK/system.raw"
result "Installed on an empty disk" "$((SECONDS - start)) seconds"

say "Start it"
start=$SECONDS
vm_start den $(disk "$WORK/system.raw" system)
vm_wait
result "First start until SSH answers" "$((SECONDS - start)) seconds"
on 'uname -r; zfs version; lsmod | grep zfs; systemctl --failed; systemctl is-system-running --wait' || true
on 'bootc status; systemctl status greenboot-healthcheck --no-pager; docker version; nft list table inet snakeden' || true
on bootc status --json > "$answers/status-installed.json"
on zfs version | grep -q 'zfs-kmod-2' || fail "ZFS is not loaded"
result "Proof 1, ZFS is loaded in a machine from the image" yes
vm_stop
