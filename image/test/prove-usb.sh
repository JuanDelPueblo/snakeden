#!/bin/bash
# A disk with exFAT on USB, with files of somebody on it: a real den and the real service set up backups
# there and restore them, while the disk is pulled out, damaged and filled. And a disk with NTFS.
cd "$(dirname "$0")"; . ./lib.sh
answers="$WORK/answers"; mkdir -p "$answers"
sudo apt-get install -q -y --no-install-recommends ntfs-3g > /dev/null
tag second
install_disk second "$WORK/system.raw"
truncate -s 4G "$WORK/one.raw" "$WORK/two.raw"
truncate -s 3G "$WORK/films.raw" "$WORK/pulled.raw"
truncate -s 200M "$WORK/windows.raw"
printf 'label: gpt\nstart=1MiB, size=198MiB, type=EBD0A0A2-B9E5-4433-87C0-68B6B72699C7\n' | sfdisk --quiet "$WORK/windows.raw"
truncate -s 198M "$WORK/ntfs.part"
mkntfs --quick --force --quiet --label Windows "$WORK/ntfs.part"
dd if="$WORK/ntfs.part" of="$WORK/windows.raw" bs=1M seek=1 conv=notrunc status=none

# The tests in the machine reach the monitor as 10.0.2.2:4445, and pull the disks out themselves.
usb=(-device qemu-xhci,id=usb -monitor tcp:127.0.0.1:4445,server,nowait)
for name in films windows pulled; do
  usb+=(-blockdev "driver=raw,node-name=$name,file.driver=file,file.filename=$WORK/$name.raw")
done
# shellcheck disable=SC2046
vm_start den $(disk "$WORK/system.raw" system) $(disk "$WORK/one.raw" one) $(disk "$WORK/two.raw" two) "${usb[@]}"
vm_wait
vm_settled
[ "$(on getenforce)" = Enforcing ] || fail "SELinux is not on"
on 'uname -r; rpm -q exfatprogs util-linux; modinfo -n exfat; lsblk --version' | tee "$answers/usb-versions.txt"
on 'zpool create -R /mnt -O mountpoint=/tank -O xattr=sa -O acltype=posix tank /dev/disk/by-id/virtio-one && zfs create tank/photos'

say "Bring the den and the service"
on 'mkdir -p /var/lib/snakeden/bin /var/lib/snakeden/usb/tmp; cat > /var/lib/snakeden/bin/bun; chmod 700 /var/lib/snakeden/bin/bun; restorecon -R /var/lib/snakeden/bin' < "$(command -v bun)"
tar --create --gzip --directory ../.. package.json tsconfig.json src templates node_modules | on 'tar --extract --gzip --directory /var/lib/snakeden/usb'

say "Use the disks"
# What SELinux has refused so far, each once. The start of the system has a few.
refused() { on 'journalctl -b --no-pager -o cat | grep -aE "avc: +denied"' | sort --unique || true; }
refused > "$WORK/refused-before"
done=0
# use NAME TEST [OPTIONS...]: runs a test there as the service would run.
use() {
  local name="$1" test="$2"; shift 2
  on "systemd-run --quiet --wait --pipe --unit $name -p UMask=0077 -p WorkingDirectory=/var/lib/snakeden/usb \
    -E HOME=/root -E TMPDIR=/var/lib/snakeden/usb/tmp -E USB_MONITOR=10.0.2.2:4445 $* /var/lib/snakeden/bin/bun test $test 2>&1"
}
use usb src/whole-system.usb-disk.test.ts -E USB_FOLDER=/mnt/tank/photos | tee "$answers/usb.txt" || done=$?
use pulls src/agent/backups/usb-pulls.test.ts -E USB_PULLS=60 | tee --append "$answers/usb.txt" || done=$?
say "Recover files, apps and machine state with the installed restic and SELinux policy"
use recovery src/agent/backups/real.test.ts -E BACKUP_TEST=1 | tee "$answers/recovery.txt" || fail "Backup and recovery"
grep -q '(pass).*a new machine gets everything back' "$answers/recovery.txt" || fail "Machine recovery did not run"
say "Copy a VM disk to another pool and restore its snapshots"
on 'zpool create -R /mnt -O mountpoint=/vault vault /dev/disk/by-id/virtio-two'
use copies src/agent/backups/vm-copies.real.test.ts -E VM_COPY_TEST=1 | tee "$answers/vm-copies.txt" || fail "The real VM copy test"
if grep -qE '[1-9][0-9]* skip' "$answers/vm-copies.txt"; then fail "The real VM copy test was skipped"; fi
grep -q '^RESULT real VM copy:' "$answers/vm-copies.txt" || fail "The real VM copy test did not prove a copy and restore"
result "A VM disk is copied by ZFS to another pool, incrementally, and both snapshots are restored to fresh volumes" yes
on 'dmesg | grep -iE "exfat|usb|sd[a-z]" | tail -100' > "$answers/usb-kernel.txt"
# The disk with exFAT is still plugged in, and the program of the image looks at it before the machine is in a den.
on '/usr/lib/snakeden/snakeden check-disks' | tee "$answers/usb-check.txt" || true
refused | comm -13 "$WORK/refused-before" - | tee "$answers/usb-denials.txt"
[ "$done" = 0 ] || fail "The tests with disks"
if grep -qE '[1-9][0-9]* skip' "$answers/usb.txt"; then fail "Something was not tested"; fi
grep -q 'The disk "My Films" with .* is good for backups' "$answers/usb-check.txt" || fail "The program does not accept the disk"
[ ! -s "$answers/usb-denials.txt" ] || fail "SELinux has refused something"
while read -r _ what; do result "A disk ${what%%: *}" "${what#*: }"; done < <(grep '^RESULT' "$answers/usb.txt")
result "A disk with exFAT is set up, pulled out, damaged and filled, and other files on it stay" yes
result "SELinux refused nothing meanwhile" "$(on getenforce)"
vm_stop
