#!/bin/bash
# prove.sh NAME: runs prove-NAME.sh. When QEMU itself has crashed, which happens now and then on the computers of
# GitHub, it cleans up and starts over once.
set -euo pipefail
cd "$(dirname "$0")"
code=0; "./prove-$1.sh" || code=$?
[ "$code" = 75 ] || exit "$code"

printf '\n=== Start over, because QEMU has crashed\n'
work="${WORK:-$HOME/snakeden-os}"
for file in pid router.pid; do sudo kill "$(sudo cat "$work/$file")" 2> /dev/null || true; done
sleep 3
sudo ip link delete lan0 2> /dev/null || true
sudo sed -i '\| /mnt/media nfs4 |d' /etc/fstab; sudo systemctl daemon-reload
sudo umount --lazy /mnt/media "$work/used" "$work/debian" 2> /dev/null || true
sudo losetup --detach-all
# What the first try has found out is still worth a look.
sudo rm -rf "$work.crashed"; sudo mv "$work" "$work.crashed"
mkdir -p "$work/answers"
sudo cp "$work.crashed"/*.log "$work.crashed/answers/" 2> /dev/null || true
sudo mv "$work.crashed/answers" "$work/answers/before-the-crash"
sudo chown -R "$USER" "$work"; sudo rm -rf "$work.crashed"
exec "./prove-$1.sh"
