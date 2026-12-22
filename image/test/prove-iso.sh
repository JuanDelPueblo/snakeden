#!/bin/bash
# Installs a machine from an ISO. The machine has a second disk with a ZFS pool,
# which has to be the same afterwards, bit for bit.
cd "$(dirname "$0")"; . ./lib.sh
answers="$WORK/answers"; mkdir -p "$answers"
sudo apt-get install -q -y --no-install-recommends mtools dosfstools zfsutils-linux

# The ISO is a USB stick here, as on a real machine. It comes first in the order of
# starting, as a person would choose in the menu of the machine.
stick="-device qemu-xhci -drive if=none,id=iso,format=raw,readonly=on,file=$WORK/iso/snakeden-os.iso -device usb-storage,drive=iso,removable=on,bootindex=0"
system="$(disk "$WORK/system.raw" system)"
data="$(disk "$WORK/data.raw" data)"
sums() { sudo sha256sum "$WORK/system.raw" "$WORK/data.raw"; }
monitor() { echo "$1" | sudo socat - "unix-connect:$WORK/monitor" > /dev/null; sleep 2; }
# screen NAME: keeps a picture of what a person would see.
screen() {
  monitor "screendump $WORK/$1.ppm"
  sudo cat "$WORK/$1.ppm" | pnmtopng > "$answers/$1.png"
}
# off SECONDS: waits until the machine has switched itself off.
off() {
  local pid limit=$((SECONDS + $1)); pid="$(sudo cat "$WORK/pid")"
  while sudo kill -0 "$pid" 2>/dev/null; do
    [ "$SECONDS" -lt "$limit" ] || { screen stuck; fail "The machine is still on after $1 seconds"; }
    sleep 2
  done
}
# look_inside: the labels and the journal on the disk of a machine that does not answer.
look_inside() {
  local loop; loop="$(sudo losetup --find --show --partscan --read-only "$WORK/system.raw")"; sleep 2
  sudo mkdir -p /mnt/system; sudo mount -o ro,norecovery "${loop}p3" /mnt/system || sudo mount -o ro,norecovery "${loop}p4" /mnt/system
  sudo sh -c 'cd /mnt/system/ostree/deploy/default; getfattr -n security.selinux var var/roothome var/roothome/.ssh var/roothome/.ssh/* deploy/*.0/etc deploy/*.0/etc/passwd deploy/*.0/etc/shadow
    journalctl --directory var/log/journal --no-pager | grep -i -E "avc|denied|fail|sshd" | head -80'
}
pull_the_plug() { sudo kill "$(sudo cat "$WORK/pid")"; sleep 3; }

say "Build the ISO"
sudo apt-get install -q -y --no-install-recommends attr socat netpbm tesseract-ocr
mkdir -p "$WORK/iso"
sudo podman pull --quiet --tls-verify=false "$REGISTRY/$NAME:first"
start=$SECONDS
sudo apparmor_parser --remove "$(grep -l unpriv_bwrap /etc/apparmor.d/* 2>/dev/null | head -1)"
sudo ../install/build-iso.sh "$REGISTRY/$NAME:first" "10.0.2.2:5000/$NAME:stable" "$WORK/iso"
result "ISO built" "$((SECONDS - start)) seconds, $(($(stat -c %s "$WORK/iso/snakeden-os.iso") / 1000000)) MB"
df -h /

say "Make an empty disk and a disk with a pool"
truncate -s 20G "$WORK/system.raw"; truncate -s 2G "$WORK/data.raw"
sudo modprobe zfs
loop="$(sudo losetup --find --show "$WORK/data.raw")"
sudo zpool create -m none -o compatibility=openzfs-2.1-linux tank "$loop"
sudo zfs create -o mountpoint="$WORK/tank" tank/photos
echo 'do not lose me' | sudo tee "$WORK/tank/photo" > /dev/null
sudo zpool export tank; sudo losetup --detach "$loop"
before="$(sums)"

say "Start the ISO without answers: it has to wait for a person"
start=$SECONDS
vm_start waiting $system $data $stick
until screen welcome; tesseract "$answers/welcome.png" - 2>/dev/null | grep -i 'language'; do
  [ $((SECONDS - start)) -lt 300 ] || fail "The installer shows no window"
  sleep 5
done
result "Installer shows its window after" "$((SECONDS - start)) seconds"
monitor 'sendkey alt-c'; sleep 40; screen overview
tesseract "$answers/overview.png" - 2>/dev/null | grep -v '^ *$' | tee "$answers/overview.txt"
pull_the_plug
[ "$(sums)" = "$before" ] || fail "The installer changed a disk without being asked"
result "ISO without answers, two disks" "waits for a person and has changed neither"

# answers_for DISK: a second stick with the file of answers for this machine.
answers_for() {
  sed -e "s/DISK\$/$1/" -e "s|SSH_KEY|$(cat "$WORK/key.pub")|" -e 's/HOSTNAME/den/' ../install/ks.cfg > "$WORK/ks.cfg"
  rm -f "$WORK/answers.img"; truncate -s 8M "$WORK/answers.img"; mkfs.vfat -n OEMDRV "$WORK/answers.img"
  mcopy -i "$WORK/answers.img" "$WORK/ks.cfg" ::ks.cfg
}
second_stick="-drive if=none,id=ks,format=raw,file=$WORK/answers.img -device usb-storage,drive=ks"

say "Start it with answers that name a disk that is not there"
answers_for virtio-other
vm_start wrong $system $data $stick $second_stick
sleep 90; screen wrong-disk
pull_the_plug
[ "$(sums)" = "$before" ] || fail "The installer took another disk"
result "Answers with a wrong name of the disk" "nothing is installed and no disk has changed"

for firmware in uefi bios; do
  export FIRMWARE="$firmware"
  say "Install with the right answers ($firmware)"
  tag first
  rm "$WORK/system.raw"; truncate -s 20G "$WORK/system.raw"
  answers_for virtio-system; cp "$WORK/ks.cfg" "$answers/"
  data_before="$(sudo sha256sum "$WORK/data.raw")"
  start=$SECONDS
  vm_start "install-$firmware" $system $data $stick $second_stick
  sleep 75; screen "installing-$firmware"
  off 400
  result "Installed from the ISO without a hand ($firmware)" "$((SECONDS - start)) seconds"
  [ "$(sudo sha256sum "$WORK/data.raw")" = "$data_before" ] || fail "The other disk has changed"
  result "Disk with the pool after the installation ($firmware)" "the same, bit for bit"

  say "Start the installed machine ($firmware)"
  vm_start "installed-$firmware" $system $data
  (vm_wait 150) || { screen silent; pull_the_plug; look_inside; fail "The installed machine does not answer"; }
  on 'uname -r; getenforce; lsblk -f; findmnt /sysroot; systemctl --failed; journalctl -b --no-pager -p err; journalctl -b --no-pager -u bootloader-update -u zfs-zed
    ls -laZ /root/ /root/.ssh; cat /proc/cmdline; bootc status' | tee "$answers/iso-machine-$firmware.txt" || true
  on bootc status --json > "$answers/status-iso-$firmware.json"
  source="$(jq -r .status.booted.image.image.image "$answers/status-iso-$firmware.json")"
  [ "$source" = "10.0.2.2:5000/$NAME:stable" ] || fail "Updates would come from $source"
  result "Updates after the installation come from ($firmware)" "$source"
  [ "$(on getenforce)" = Enforcing ] || fail "SELinux is not on"
  [ "$(on 'zpool import -f -R /mnt tank && zfs set mountpoint=/tank tank/photos; cat /mnt/tank/photo')" = 'do not lose me' ] ||
    fail "The pool cannot be opened"
  result "The pool opens in the installed machine ($firmware)" yes

  say "Update it ($firmware)"
  tag second
  printf '[[registry]]\nlocation = "10.0.2.2:5000"\ninsecure = true\n' | on 'cat > /etc/containers/registries.conf.d/50-test.conf'
  old="$(on uname -r)"
  on bootc upgrade --quiet
  vm_reboot; vm_settled
  [ "$(on uname -r)" != "$old" ] || fail "The update did not start"
  result "Updated and started ($firmware)" "$old, then $(on uname -r)"
  vm_stop
done
