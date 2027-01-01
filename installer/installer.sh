#!/bin/sh
# Runs inside the installer of Debian. preseed.cfg calls it.
#
#   stick.sh disk     chooses the disk for the system, by its serial number or because it's the only one
#   stick.sh finish   puts everything for the first start on the new system
set -eu

# A server without a screen can't ask, so it starts from its own disk again.
stop() {
  for to in /dev/console /dev/tty1; do
    printf '\n\n%s\nNothing was erased. The server restarts in a minute.\n' "$1" > "$to" 2> /dev/null || true
  done
  logger -t stick "$1"
  sleep 60
  reboot
  sleep 600
}

open_stick() {
  mkdir -p /stick
  grep -q ' /stick ' /proc/mounts && return
  modprobe vfat 2> /dev/null || true
  device=$(blkid | sed -n 's/^\([^:]*\):.*LABEL="DEB-INSTALL".*/\1/p' | head -n 1)
  [ -n "$device" ] && mount -t vfat "$device" /stick
}

property() { udevadm info --query=property --name="$1" | sed -n "s/^$2=//p"; }

# Disks that aren't on USB. Each line has the device and its serial numbers.
disks() {
  for path in /sys/block/*; do
    disk=/dev/${path##*/}
    case ${path##*/} in loop* | ram* | zram* | sr* | fd* | md* | dm-*) continue ;; esac
    [ "$(cat "$path/size")" -gt 0 ] && [ "$(property "$disk" ID_BUS)" != usb ] || continue
    echo "$disk $(property "$disk" ID_SERIAL_SHORT) $(property "$disk" ID_SCSI_SERIAL) $(property "$disk" ID_SERIAL)"
  done
}

choose_disk() {
  open_stick || stop "The stick can't be read."
  wanted=$(tr -d ' \r\n' < /stick/disk-serial) || stop "The stick has no file disk-serial."
  udevadm settle || true
  disks > /tmp/disks
  logger -t stick "Disks: $(tr '\n' ';' < /tmp/disks)"
  if [ -n "$wanted" ]; then
    found=$(awk -v wanted="$wanted" '{ for (i = 2; i <= NF; i++) if ($i == wanted) { print $1; next } }' /tmp/disks)
    [ "$(echo "$found" | grep -c .)" = 1 ] || stop "There isn't exactly one disk with the serial number $wanted."
  else
    found=$(cut -d ' ' -f 1 /tmp/disks)
    [ "$(echo "$found" | grep -c .)" = 1 ] || stop "This server doesn't have exactly one disk. Make the stick again, with --disk."
  fi
  # From here on, the stick doesn't install by itself any more.
  echo 'set start=disk' > /stick/boot/grub/start.cfg || stop "The stick can't be written to."
  sync
  debconf-set partman-auto/disk "$found"
  debconf-set grub-installer/bootdev "$found"
}

finish() {
  open_stick
  user=$(debconf-get passwd/username)
  home=/target/home/$user
  mkdir -p "$home/.ssh"
  cp /stick-key "$home/.ssh/authorized_keys"
  chmod 700 "$home/.ssh"
  chmod 600 "$home/.ssh/authorized_keys"
  chown -R 1000:1000 "$home/.ssh"

  mkdir -p /target/var/lib/first-start
  cp -r /stick/first-start/. /target/var/lib/first-start/
  chown -R 0:0 /target/var/lib/first-start
  chmod -R go= /target/var/lib/first-start
  cp /target/var/lib/first-start/first-start.service /target/etc/systemd/system/
  in-target systemctl enable first-start.service
  cp /var/log/syslog /target/var/lib/first-start/installer.log || true
  sync
  umount /stick
}

case $1 in
  disk) choose_disk ;;
  finish) finish ;;
esac
