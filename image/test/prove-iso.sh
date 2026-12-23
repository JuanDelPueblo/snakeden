#!/bin/bash
# Installs a machine from an ISO. The machine has a second disk with a ZFS pool,
# which has to be the same afterwards, bit for bit.
cd "$(dirname "$0")"; . ./lib.sh
answers="$WORK/answers"; mkdir -p "$answers"
sudo apt-get install -q -y --no-install-recommends mtools dosfstools zfsutils-linux socat netpbm tesseract-ocr

# The ISO is a USB stick here, as on a real machine. It comes first in the order of
# starting, as a person would choose in the menu of the machine.
stick="-device qemu-xhci -drive if=none,id=iso,format=raw,readonly=on,cache=none,file=$WORK/iso/snakeden-os.iso -device usb-storage,drive=iso,removable=on,bootindex=0"
system="$(disk "$WORK/system.raw" system)"
data="$(disk "$WORK/data.raw" data)"
sums() { sudo sha256sum "$WORK/system.raw" "$WORK/data.raw"; }
monitor() { echo "$1" | sudo socat - "unix-connect:$WORK/monitor" > /dev/null; sleep "${2:-0.3}"; }
# screen NAME: keeps a picture of what a person would see.
screen() {
  monitor "screendump $WORK/$1.ppm" 2
  sudo cat "$WORK/$1.ppm" | pnmtopng > "$answers/$1.png"
}
# read_screen NAME TEXT SECONDS: waits until the screen shows this text.
read_screen() {
  local limit=$((SECONDS + $3))
  until screen "$1"; sudo cat "$WORK/$1.ppm" | pnmscale 2 2> /dev/null | pnmtopng 2> /dev/null | tesseract - - --psm 6 2> /dev/null | tee "$answers/$1.txt" | grep -qi "$2"; do
    [ "$SECONDS" -lt "$limit" ] || { cat "$answers/$1.txt"; fail "The screen does not show: $2"; }
    sleep 3
  done
}
# type_in TEXT: what a person types, and Enter.
type_in() {
  local i key
  for ((i = 0; i < ${#1}; i++)); do
    key="${1:$i:1}"
    case "$key" in
      [A-Z]) key="shift-${key,}" ;;
      -) key=minus ;; .) key=dot ;; /) key=slash ;; :) key=shift-semicolon ;;
    esac
    monitor "sendkey $key"
  done
  monitor 'sendkey ret' 1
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
mkdir -p "$WORK/web"; cp "$WORK/key.pub" "$WORK/web/"
mkdir -p "$WORK/iso"
sudo podman pull --quiet --tls-verify=false "$REGISTRY/$NAME:first"
start=$SECONDS
sudo apparmor_parser --remove "$(grep -l unpriv_bwrap /etc/apparmor.d/* 2>/dev/null | head -1)"
sudo ../install/build-iso.sh "$REGISTRY/$NAME:first" "10.0.2.2:5000/$NAME:stable" "$WORK/iso"
result "ISO built" "$((SECONDS - start)) seconds, $(($(stat -c %s "$WORK/iso/snakeden-os.iso") / 1000000)) MB"
df -h /

say "Make an empty disk and a disk with a pool"
truncate -s 24G "$WORK/system.raw"; truncate -s 2G "$WORK/data.raw"
sudo modprobe zfs
loop="$(sudo losetup --find --show "$WORK/data.raw")"
sudo zpool create -m none -o compatibility=openzfs-2.1-linux tank "$loop"
sudo zfs create -o mountpoint="$WORK/tank" tank/photos
echo 'do not lose me' | sudo tee "$WORK/tank/photo" > /dev/null
sudo zpool export tank; sudo losetup --detach "$loop"
before="$(sums)"
data_before="$(sudo sha256sum "$WORK/data.raw")"

say "Start the ISO without answers: it has to wait for a person"
start=$SECONDS
vm_start waiting $system $data $stick
read_screen question 'Number of the disk' 300
cat "$answers/question.txt"
result "The installer asks after" "$((SECONDS - start)) seconds"
grep -qi 'pool.*tank' "$answers/question.txt" || result "The list of disks does not name the pool" "$(grep -i '^ *[12] ' "$answers/question.txt" | xargs)"
sleep 20
[ "$(sums)" = "$before" ] || fail "The installer changed a disk without being asked"
result "ISO without answers, two disks" "waits for a person and has changed neither"
# The empty disk is the first one in this machine.
type_in 1; read_screen name 'Name of this machine' 20
type_in den; read_screen github 'Your name on GitHub' 20
(cd "$WORK" && python3 -m http.server --directory "$WORK/web" 8000 > /dev/null 2>&1 &)
type_in http://10.0.2.2:8000/key.pub; sleep 20; screen installing
read_screen installed 'Take the stick out' 400
pull_the_plug
vm_start by-hand $system $data
vm_wait 150
[ "$(on hostname)" = den ] || fail "The machine has another name"
vm_stop
[ "$(sudo sha256sum "$WORK/data.raw")" = "$data_before" ] || fail "The other disk has changed"
result "Installed by answering the questions on the screen" yes

# answers_for DISK DATA [KEY]: a second stick with the file of answers for this machine.
answers_for() {
  sed -e "s/DISK\$/$1/" -e "s/^data=.*/data=$2/" -e "s|SSH_KEY|$(cat "${3:-$WORK/key.pub}")|" -e 's/HOSTNAME/den/' ../install/answers.txt > "$WORK/answers.txt"
  echo 'kernel=console=tty0 console=ttyS0,115200n8' >> "$WORK/answers.txt"
  rm -f "$WORK/answers.img"; truncate -s 8M "$WORK/answers.img"; mkfs.vfat -n ANSWERS "$WORK/answers.img"
  mcopy -i "$WORK/answers.img" "$WORK/answers.txt" ::answers.txt
}
second_stick="-drive if=none,id=answers,format=raw,file=$WORK/answers.img -device usb-storage,drive=answers"

say "Start it with answers that don't fit"
before="$(sums)"
answers_for virtio-other erase
vm_start wrong $system $data $stick $second_stick
read_screen wrong-disk 'Correct the file' 300; pull_the_plug
answers_for virtio-system ''
vm_start not-empty $system $data $stick $second_stick
read_screen not-empty 'Correct the file' 300; pull_the_plug
[ "$(sums)" = "$before" ] || fail "The installer took another disk"
result "Answers with a wrong name of the disk, or for a disk that is not empty" "nothing is installed and no disk has changed"

for firmware in uefi bios; do
  export FIRMWARE="$firmware"
  say "Install with the right answers ($firmware)"
  tag first
  # Another system is on the disk.
  truncate -s 0 "$WORK/system.raw"; truncate -s 24G "$WORK/system.raw"; mkfs.ext4 -q "$WORK/system.raw"
  answers_for virtio-system erase
  start=$SECONDS
  vm_start "install-$firmware" $system $data $stick $second_stick
  off 500
  result "Installed from the ISO without a hand ($firmware)" "$((SECONDS - start)) seconds"
  [ "$(sudo sha256sum "$WORK/data.raw")" = "$data_before" ] || fail "The other disk has changed"
  result "Disk with the pool after the installation ($firmware)" "the same, bit for bit"

  # Nobody has taken the sticks out, and the machine starts from them again.
  if [ "$firmware" = uefi ]; then
    before="$(sums)"
    vm_start sticks-left $system $data $stick $second_stick
    read_screen sticks-left 'Take both sticks out' 300; pull_the_plug
    [ "$(sums)" = "$before" ] || fail "The machine installs itself again and again"
    result "Started again with both sticks left in" "says so, and nothing is installed"
  fi

  say "Start the installed machine ($firmware)"
  vm_start "installed-$firmware" $system $data
  vm_wait 150
  on 'uname -r; getenforce; hostname; lsblk -f; findmnt /sysroot; systemctl --failed; journalctl -b --no-pager -p err; journalctl -b --no-pager -u bootloader-update -u zfs-zed
    ls -laZ /root/ /root/.ssh; cat /proc/cmdline; bootc status' | tee "$answers/iso-machine-$firmware.txt" || true
  on bootc status --json > "$answers/status-iso-$firmware.json"
  source="$(jq -r .status.booted.image.image.image "$answers/status-iso-$firmware.json")"
  [ "$source" = "10.0.2.2:5000/$NAME:stable" ] || fail "Updates would come from $source"
  result "Updates after the installation come from ($firmware)" "$source"
  [ "$(on getenforce)" = Enforcing ] || fail "SELinux is not on"
  # Nothing is imported for good, so that the disk stays the same.
  [ "$(on 'zpool import -N -o readonly=on -o cachefile=none -f tank && mkdir -p /run/photos && mount -t zfs -o zfsutil,ro tank/photos /run/photos; cat /run/photos/photo; umount /run/photos; zpool export tank')" = 'do not lose me' ] ||
    fail "The pool cannot be opened"
  result "The pool opens in the installed machine ($firmware)" yes

  say "Update it ($firmware)"
  tag second
  printf '[[registry]]\nlocation = "10.0.2.2:5000"\ninsecure = true\n' | on 'cat > /etc/containers/registries.conf.d/50-test.conf'
  old="$(booted)"
  on bootc upgrade --quiet
  vm_reboot; vm_settled
  [ "$(booted)" != "$old" ] || fail "The update did not start"
  result "Updated and started ($firmware)" "$old, then $(booted)"
  on 'echo "of an app" > /var/lib/snakeden/data-of-an-app; cat /etc/ssh/ssh_host_ed25519_key.pub' > "$WORK/host-key"
  vm_stop

  say "Install again from the ISO and keep the data ($firmware)"
  # A key that is named now comes on top.
  [ -f "$WORK/second" ] || ssh-keygen -q -t ed25519 -N '' -C second -f "$WORK/second"
  answers_for virtio-system keep "$WORK/second.pub"
  vm_start "again-$firmware" $system $data $stick $second_stick
  off 500
  vm_start "kept-$firmware" $system $data
  vm_wait 150
  [ "$(on cat /var/lib/snakeden/data-of-an-app)" = "of an app" ] || fail "The data of the apps is gone"
  [ "$(on 'sort -u /root/.ssh/authorized_keys | grep -c ^ssh-')" = 2 ] || { on cat /root/.ssh/authorized_keys; fail "The new key does not come on top of the old one"; }
  [ "$(on cat /etc/ssh/ssh_host_ed25519_key.pub)" = "$(cat "$WORK/host-key")" ] || fail "The machine has new keys"
  [ "$(booted)" = "$old" ] || fail "The system is still the old one"
  [ "$(sudo sha256sum "$WORK/data.raw")" = "$data_before" ] || fail "The other disk has changed"
  result "Installed again from the ISO, with the data of the apps kept ($firmware)" yes
  vm_stop
done
