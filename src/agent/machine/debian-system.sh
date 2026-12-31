#!/bin/sh
# SnakeDen writes this file. It keeps the system from before each update on a disk with Btrfs, and makes
# GRUB start a kernel that has everything this machine needs. It works without SnakeDen's program, because
# apt, GRUB and the start of the machine use it too.
#
#   system check             says why this disk can't keep older systems, or nothing
#   system mixed             the folders with data that would go back with the system
#   system prepare           gives folders with data a place that doesn't go back with the system
#   system take WHY          keeps the system as it is now
#   system list              all that are kept, oldest first: ID, date, kernel and why, with tabs between
#   system back ID           makes that one the system from the next start on
#   system prune NUMBER      deletes the oldest ones until only so many are left
#   system settle            at each start: whatever was chosen in the menu stays the system
#   system refresh           writes the menu of GRUB again when it isn't right any more
#   system before-packages   apt calls it, and says on its input what will change
#   system menu              /etc/grub.d calls it
#   system kernel            the newest kernel, "ready" or what it's missing, and the one that starts instead
#   system may-restart       fails when the next start would use a kernel that misses something
set -eu
export LC_ALL=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

top=/run/snakeden-disk
kept=snakeden-systems
settings=/etc/snakeden/system
# Going back must not lose what apps and people have written since.
folders="/home /root /srv /var/log /var/lib/snakeden /var/lib/docker /var/lib/containerd /var/lib/incus /var/lib/tailscale"

fail() {
  echo "$1" >&2
  exit 1
}

# The name of the subvolume that is the system, as fstab says, such as "@rootfs".
main_name() {
  awk '$1 !~ /^#/ && $2 == "/" { print $4 }' /etc/fstab | tr , '\n' | sed -n 's|^subvol=/*||p' | head -1
}
running() { findmnt --noheadings --first-only --output FSROOT / | sed 's|^/||'; }

why_not() {
  [ "$(findmnt --noheadings --first-only --output FSTYPE /)" = btrfs ] ||
    { echo "The system of this machine isn't on Btrfs."; return; }
  name=$(main_name)
  case $name in
    '' | */*) echo "/etc/fstab doesn't say which subvolume the system is in."; return ;;
  esac
  [ "$(findmnt --noheadings --first-only --output FSROOT,UUID --target /boot | tr -s ' ')" = "$(findmnt --noheadings --first-only --output FSROOT,UUID / | tr -s ' ')" ] ||
    { echo "/boot is on another partition than the system."; return; }
  command -v update-grub >/dev/null || { echo "This machine doesn't start with GRUB."; return; }
  command -v btrfs >/dev/null || { echo "The package btrfs-progs is missing."; return; }
  [ "$(running)" = "$name" ] || { echo "Another system starts next. Restart the machine first."; return; }
}
is_apart() { [ "$(findmnt --noheadings --first-only --output TARGET --target /var/lib/snakeden)" = /var/lib/snakeden ]; }
require_ready() {
  reason=$(why_not)
  [ -z "$reason" ] || fail "$reason"
}

stopped=''
connected=''
in_tailscale() {
  command -v tailscale >/dev/null && tailscale status --json --peers=false 2>/dev/null | grep -q '"BackendState": *"Running"'
}
close() {
  # shellcheck disable=SC2086 # These are several words.
  [ -z "$stopped" ] || systemctl start $stopped
  # It needs some seconds, and the den can be an address that only Tailscale reaches.
  if [ "$connected" ]; then
    for _ in $(seq 30); do
      ! in_tailscale || break
      sleep 1
    done
  fi
  umount "$top" 2>/dev/null || true
}
# Shows the whole disk below $top for as long as this script runs. One at a time.
open_disk() {
  exec 9>/run/snakeden-system.lock
  flock 9
  mkdir -p "$top"
  mountpoint -q "$top" || mount -t btrfs -o subvolid=5 "UUID=$(findmnt --noheadings --first-only --output UUID /)" "$top"
  trap close EXIT
  mkdir -p "$top/$kept"
}

# Those with "info" are complete.
ids() {
  for one in "$top/$kept"/*/info; do
    [ ! -e "$one" ] || basename "$(dirname "$one")"
  done
}
info() { sed -n "s/^$2=//p" "$top/$kept/$1/info"; }
write_info() { # ID KERNEL WHY RUN
  printf 'at=%s\nkernel=%s\nwhy=%s\nrun=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" "$3" "$4" >"$top/$kept/$1/info.new"
  sync "$top/$kept/$1/info.new"
  mv "$top/$kept/$1/info.new" "$top/$kept/$1/info"
}
newest_kernel_in() {
  for one in "$1"/boot/vmlinuz-*; do
    version=${one##*/vmlinuz-}
    [ ! -e "$1/boot/initrd.img-$version" ] || echo "$version"
  done | sort --version-sort | tail -1
}

remove() {
  rm -f "$top/$kept/$1/info"
  [ ! -e "$top/$kept/$1/root" ] || btrfs --quiet subvolume delete --commit-after "$top/$kept/$1/root"
  rm -rf "${top:?}/$kept/${1:?}"
}
prune() {
  # Half of one, from a machine that lost its power.
  for one in "$top/$kept"/*; do
    [ ! -e "$one" ] || [ -e "$one/info" ] || remove "${one##*/}"
  done
  count=$(ids | wc -l)
  for id in $(ids | sort); do
    [ "$count" -gt "$1" ] || break
    remove "$id"
    count=$((count - 1))
  done
}

take() { # WHY RUN
  id=$(date -u +%Y%m%dt%H%M%S)
  while [ -e "$top/$kept/$id" ]; do
    sleep 1
    id=$(date -u +%Y%m%dt%H%M%S)
  done
  mkdir "$top/$kept/$id"
  sync --file-system /
  btrfs --quiet subvolume snapshot / "$top/$kept/$id/root"
  # This kernel runs, so it's the one that is known to work with this system.
  write_info "$id" "$(uname -r)" "$1" "$2"
}

# The system and an older one change places in one step, so there is a whole one at each moment.
exchange() { # ID WHY
  write_info "$1" "$(newest_kernel_in "$top/$(main_name)")" "$2" ''
  # Debian would install the same update again in the next night. The look at machine.toml shows this, and
  # applying it turns the updates on again.
  mkdir -p "$top/$kept/$1/root/etc/apt/apt.conf.d"
  printf '// SnakeDen writes this file. An older system was started, so updates wait for somebody.\nAPT::Periodic::Unattended-Upgrade "0";\n' \
    >"$top/$kept/$1/root/etc/apt/apt.conf.d/zz-snakeden-paused"
  mv --exchange --no-copy --no-target-directory "$top/$kept/$1/root" "$top/$(main_name)"
  sync --file-system "$top"
}

mixed() {
  for folder in $folders; do
    mountpoint -q "$folder" || echo "$folder"
  done
}
prepare() {
  uuid=$(findmnt --noheadings --first-only --output UUID /)
  main=$(main_name)
  missing=$(mixed)
  [ "$missing" ] || return 0
  # A session that ends in the middle must not leave the services off.
  trap '' HUP PIPE
  ! in_tailscale || connected=yes
  # One after the other: without containerd, Docker can't stop its containers, and they go on writing.
  for unit in snakeden-agent.service docker.socket docker.service containerd.service incus-startup.service incus.socket incus.service tailscaled.service; do
    systemctl is-active --quiet "$unit" || continue
    stopped="$unit $stopped"
    systemctl stop "$unit"
  done
  for folder in $missing; do
    name="@$(echo "${folder#/}" | tr / -)"
    # It was never used without its line in fstab.
    [ ! -e "$top/$name" ] || btrfs --quiet subvolume delete "$top/$name"
    btrfs --quiet subvolume create "$top/$name"
    mkdir -p "$folder"
    # Logs can't share their space with a copy, because Btrfs doesn't check their sums.
    cp --archive --one-file-system --reflink=auto "$folder/." "$top/$name/"
    cp /etc/fstab /etc/fstab.snakeden
    [ -z "$(tail -c 1 /etc/fstab.snakeden)" ] || echo >>/etc/fstab.snakeden
    echo "UUID=$uuid $folder btrfs defaults,subvol=$name 0 0" >>/etc/fstab.snakeden
    sync --file-system /
    mv /etc/fstab.snakeden /etc/fstab
    mount "$folder"
    # What was there before is hidden now, and would only take space.
    find "$top/$main$folder" -mindepth 1 -delete || true
  done
  systemctl daemon-reload
  systemctl restart systemd-journald.service
  systemctl try-restart rsyslog.service 2>/dev/null || true
  echo "These folders don't go back with the system: $(echo "$missing" | tr '\n' ' ')"
}

# Whether a kernel can start this machine. Without ZFS, the pools would be missing.
lacks() {
  [ -e "/boot/initrd.img-$1" ] || { echo initrd; return; }
  [ -d /var/lib/dkms/zfs ] || return 0
  for one in "/lib/modules/$1/updates/dkms/zfs.ko"*; do
    [ ! -e "$one" ] || return 0
  done
  echo zfs
}
kernels() {
  for one in /boot/vmlinuz-*; do
    [ ! -e "$one" ] || echo "${one##*/vmlinuz-}"
  done | sort --version-sort --reverse
}
# The newest one that has everything, unless that is the newest of all, which GRUB starts anyway.
other_kernel() {
  newest=$(kernels | head -1)
  [ "$newest" ] && [ "$(lacks "$newest")" ] || return 0
  for version in $(kernels); do
    [ "$(lacks "$version")" ] || { echo "$version"; return; }
  done
}

menu() {
  echo "# SnakeDen's part, which $0 writes"
  device=$(findmnt --noheadings --first-only --output UUID /)
  other=$(other_kernel)
  if [ "$other" ]; then
    entry="gnulinux-$other-advanced-$device"
    [ "${GRUB_DISABLE_SUBMENU:-}" = y ] || [ "${GRUB_DISABLE_SUBMENU:-}" = true ] || entry="gnulinux-advanced-$device>$entry"
    echo "# The newest kernel isn't complete, so the one before it starts."
    echo "set default=\"$entry\""
  fi
  [ -e "$settings" ] && [ -z "$(why_not)" ] || return 0
  [ -d "$top/$kept" ] || return 0
  all=$(ids | sort --reverse)
  [ "$all" ] || return 0
  echo "submenu 'Older systems' --id snakeden-older {"
  for id in $all; do
    kernel=$(info "$id" kernel)
    [ -e "$top/$kept/$id/root/boot/vmlinuz-$kernel" ] || continue
    root="$kept/$id/root"
    title="$(info "$id" at | sed 's/T/ /; s/:..Z$/ UTC/'), $(info "$id" why)"
    cat <<END
  menuentry '$title' --id 'snakeden-$id' {
    insmod gzio
    insmod part_gpt
    insmod part_msdos
    insmod btrfs
    search --no-floppy --fs-uuid --set=root $device
    linux /$root/boot/vmlinuz-$kernel root=UUID=$device ro rootflags=subvol=$root ${GRUB_CMDLINE_LINUX:-} ${GRUB_CMDLINE_LINUX_DEFAULT:-}
    initrd /$root/boot/initrd.img-$kernel
  }
END
  done
  echo "}"
}

refresh() {
  command -v update-grub >/dev/null && [ -e /boot/grub/grub.cfg ] && [ -x /etc/grub.d/42_snakeden ] || return 0
  # Only the names count here, because the rest follows from them.
  wanted=$(menu | grep -oE "^set default=.*|snakeden-[0-9t]+'" || true)
  now=$(sed -n '/^### BEGIN .*42_snakeden/,/^### END .*42_snakeden/p' /boot/grub/grub.cfg | grep -oE "^set default=.*|snakeden-[0-9t]+'" || true)
  [ "$wanted" != "$now" ] || return 0
  # update-grub calls this script again.
  exec 9>&-
  update-grub >/dev/null 2>&1 || fail "update-grub couldn't write the menu of GRUB."
}

# At a start with a BIOS, GRUB is in front of the first partition and reads the rest of itself from the
# system. Both must have the same version.
renew_grub() {
  [ ! -d /sys/firmware/efi ] || return 0
  devices=$(debconf-show grub-pc 2>/dev/null | sed -n 's/.*install_devices: //p' | tr -d ,)
  for device in $devices; do
    [ ! -e "$device" ] || grub-install "$device" >/dev/null 2>&1 || echo "Couldn't install GRUB on $device." >&2
  done
}

command=${1:-}
case $command in
  check)
    why_not
    ;;
  mixed)
    mixed
    ;;
  prepare)
    require_ready
    open_disk
    prepare
    ;;
  take)
    require_ready
    is_apart || fail "The data of the apps isn't apart from the system yet."
    open_disk
    [ ! -e "$settings" ] || prune "$(($(cat "$settings") - 1))"
    take "$2" ''
    echo "$id"
    refresh
    ;;
  before-packages)
    # Only updates count. A line about one is such as "bash 5.2-1 < 5.2-2 /var/cache/…".
    # It reads to the end, because apt stops when nobody listens.
    [ "$(grep -cE '^[^ ]+ [^ -][^ ]* < ')" != 0 ] || exit 0
    [ -e "$settings" ] && [ -z "$(why_not)" ] && is_apart || exit 0
    open_disk
    # Debian installs its automatic updates in many small steps, and only the first one counts.
    last=$(ids | sort | tail -1)
    if [ "${INVOCATION_ID:-}" ] && [ "$last" ] && [ "$(info "$last" run)" = "$INVOCATION_ID" ]; then exit 0; fi
    echo "SnakeDen keeps the system as it is now."
    prune "$(($(cat "$settings") - 1))"
    take "before an update" "${INVOCATION_ID:-}"
    refresh
    ;;
  list)
    [ -z "$(why_not)" ] || [ "$(running)" != "$(main_name)" ] || exit 0
    open_disk
    for id in $(ids | sort); do
      printf '%s\t%s\t%s\t%s\n' "$id" "$(info "$id" at)" "$(info "$id" kernel)" "$(info "$id" why)"
    done
    ;;
  back)
    require_ready
    open_disk
    [ -e "$top/$kept/$2/info" ] || fail "This older system isn't there any more."
    exchange "$2" "left on purpose"
    # Debian's own sign for this.
    touch /run/reboot-required
    ;;
  prune)
    require_ready
    open_disk
    prune "$2"
    refresh
    ;;
  settle)
    [ "$(findmnt --noheadings --first-only --output FSTYPE /)" = btrfs ] || { refresh; exit 0; }
    now=$(running)
    open_disk
    case $now in
      "$kept"/*/root)
        id=${now#"$kept"/}
        id=${id%/root}
        exchange "$id" "left in the menu"
        echo "The machine started the system of $id, which is its system from now on."
        renew_grub
        ;;
    esac
    refresh
    ;;
  refresh)
    [ -z "$(why_not)" ] && [ -e "$settings" ] && open_disk
    refresh
    ;;
  menu)
    if [ -e "$settings" ] && [ -z "$(why_not)" ] && ! mountpoint -q "$top"; then open_disk; fi
    menu
    ;;
  kernel)
    newest=$(kernels | head -1)
    [ "$newest" ] || exit 0
    lack=$(lacks "$newest")
    printf '%s\t%s\t%s\n' "$newest" "${lack:-ready}" "$(other_kernel)"
    ;;
  may-restart)
    newest=$(kernels | head -1)
    [ "$newest" ] && [ "$(lacks "$newest")" ] || exit 0
    other=$(other_kernel)
    [ "$other" ] || fail "No kernel of this machine is complete. The newest one, $newest, has no $(lacks "$newest")."
    refresh
    grep -q "^set default=\".*gnulinux-$other-advanced-" /boot/grub/grub.cfg 2>/dev/null ||
      fail "The new kernel $newest isn't complete, and GRUB doesn't start the one from before."
    ;;
  *)
    fail "Unknown command: $command"
    ;;
esac
