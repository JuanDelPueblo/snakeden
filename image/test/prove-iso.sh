#!/bin/bash
# Installs a machine from an ISO. The machine has a second disk with a ZFS pool,
# which has to be the same afterwards, bit for bit.
cd "$(dirname "$0")"; . ./lib.sh
answers="$WORK/answers"; mkdir -p "$answers"
sudo apt-get install -q -y --no-install-recommends mtools dosfstools zfsutils-linux

# The ISO is a USB stick here, as on a real machine.
stick="-device qemu-xhci -drive if=none,id=iso,format=raw,readonly=on,file=$WORK/iso/snakeden-os.iso -device usb-storage,drive=iso,removable=on"
system="$(disk "$WORK/system.raw" system)"
data="$(disk "$WORK/data.raw" data)"
sums() { sudo sha256sum "$WORK/system.raw" "$WORK/data.raw"; }
# screen NAME: keeps a picture of what a person would see.
screen() {
  echo "screendump $WORK/$1.ppm" | sudo socat - "unix-connect:$WORK/monitor" > /dev/null; sleep 2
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
pull_the_plug() { sudo kill "$(sudo cat "$WORK/pid")"; sleep 3; }

say "Build the ISO"
sudo apt-get install -q -y --no-install-recommends socat netpbm
mkdir -p "$WORK/iso"
sudo podman pull --quiet --tls-verify=false "$REGISTRY/$NAME:first"
start=$SECONDS
build() { sudo ../install/build-iso.sh "$REGISTRY/$NAME:first" "10.0.2.2:5000/$NAME:stable" "$WORK/iso"; }
if ! build; then
  sudo dmesg | grep -i apparmor | tail; sudo aa-status | grep -i -E 'bwrap|podman|crun'
  sudo aa-teardown; build
fi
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
vm_start waiting $system $data $stick
sleep 240
screen installer-waits
sudo kill -0 "$(sudo cat "$WORK/pid")" || fail "The installer did not wait"
pull_the_plug
[ "$(sums)" = "$before" ] || fail "The installer changed a disk without being asked"
result "ISO without answers, two disks" "waits, and has changed neither after 4 minutes"

say "Start it again, now with a second stick that holds the answers"
sed -e 's/DISK$/virtio-system/' -e "s|SSH_KEY|$(cat "$WORK/key.pub")|" -e 's/HOSTNAME/den/' \
  ../install/ks.cfg > "$WORK/ks.cfg"
cp "$WORK/ks.cfg" "$answers/"
truncate -s 8M "$WORK/answers.img"; mkfs.vfat -n OEMDRV "$WORK/answers.img"
mcopy -i "$WORK/answers.img" "$WORK/ks.cfg" ::ks.cfg
start=$SECONDS
vm_start install $system $data $stick -drive "if=none,id=ks,format=raw,file=$WORK/answers.img" -device usb-storage,drive=ks
sleep 60; screen installing
off 1200
result "Installed from the ISO without a hand" "$((SECONDS - start)) seconds"
[ "$(sums | grep data)" = "$(grep data <<< "$before")" ] || fail "The other disk has changed"
result "Disk with the pool after the installation" "the same, bit for bit"

say "Start the installed machine"
vm_start installed $system $data
vm_wait
on 'uname -r; getenforce; lsblk -f; findmnt /; findmnt /sysroot; systemctl --failed; ls -laZ /root/ /root/.ssh; cat /proc/cmdline; bootc status' | tee "$answers/iso-machine.txt" || true
on bootc status --json > "$answers/status-iso.json"
source="$(jq -r .status.booted.image.image.image "$answers/status-iso.json")"
[ "$source" = "10.0.2.2:5000/$NAME:stable" ] || fail "Updates would come from $source"
result "Updates after the installation come from" "$source"
[ "$(on 'zpool import -N -R /mnt tank && zfs set mountpoint=/tank tank/photos && zfs mount tank/photos; cat /mnt/tank/photo')" = 'do not lose me' ] ||
  fail "The pool cannot be opened"
result "The pool opens in the installed machine" yes
vm_stop
