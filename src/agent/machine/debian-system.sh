#!/bin/sh
# SnakeDen writes this file. It keeps the system from before each update on a disk with Btrfs, and makes
# GRUB start a kernel that has everything this machine needs. It works without SnakeDen's program, because
# apt, GRUB and the start of the machine use it too.
#
#   system check             says why this machine can't keep older systems, or nothing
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
# The logs come last, because their programs go on until all of it is done.
folders="/home /root /srv /var/lib/snakeden /var/lib/docker /var/lib/containerd /var/lib/incus /var/lib/tailscale /var/log"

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
is_apart() { [ -z "$(mixed)" ]; }
require_ready() {
  reason=$(why_not)
  [ -z "$reason" ] || fail "$reason"
}

# The subvolumes right below the one of a folder, as paths from the top of the disk.
subvolumes() { btrfs subvolume list -o "$1" | sed 's/^.* path //'; }
# What is in the folders of "mixed" and couldn't move with them.
why_mixed() {
  for folder in $(mixed); do
    [ -d "$folder" ] || continue
    # What is only in the memory comes back with the program that has made it.
    inside=$(findmnt --raw --noheadings --output TARGET,FSTYPE |
      awk -v folder="$folder/" 'index($1, folder) == 1 && $2 !~ /^(tmpfs|overlay|nsfs|proc|fuse[.]lxcfs)$/ { print $1; exit }')
    [ -z "$inside" ] || { echo "Something is mounted at $inside, so the data in $folder can't be separated from the system. Mount it somewhere else."; return; }
    inside=$(subvolumes "$folder" | sed "s|^$(main_name)/|/|" | awk -v folder="$folder/" 'index($0, folder) == 1 { print; exit }')
    [ -z "$inside" ] || { echo "$inside is a Btrfs subvolume, so the data in $folder can't be separated from the system. Make it an ordinary folder first."; return; }
  done
}

stopped=''
connected=''
in_tailscale() {
  command -v tailscale >/dev/null && tailscale status --json --peers=false 2>/dev/null | grep -q '"BackendState": *"Running"'
}
close() {
  if [ "$stopped" ]; then
    # Docker may start only three times in a minute, and somebody can try this again and again.
    # shellcheck disable=SC2086 # These are several words.
    systemctl reset-failed $stopped 2>/dev/null || true
    # shellcheck disable=SC2086
    systemctl start $stopped
  fi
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
open_if_kept() {
  if [ -e "$settings" ] && [ -z "$(why_not)" ]; then open_disk; fi
}

is_whole() { [ -e "$top/$kept/$1/info" ] && [ -d "$top/$kept/$1/root" ]; }
# Oldest first.
ids() {
  for one in "$top/$kept"/*; do
    ! is_whole "${one##*/}" || echo "${one##*/}"
  done | sort
}
new_id() {
  id=$(date -u +%Y%m%dt%H%M%S)
  while [ -e "$top/$kept/$id" ]; do
    sleep 1
    id=$(date -u +%Y%m%dt%H%M%S)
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

# Btrfs doesn't delete one that has other subvolumes in it. That one stays, with everything in it.
remove() {
  if [ -e "$top/$kept/$1/root" ] && ! btrfs --quiet subvolume delete --commit-after "$top/$kept/$1/root"; then
    echo "Couldn't delete the older system $1." >&2
    return 1
  fi
  rm -rf "${top:?}/$kept/${1:?}"
}
prune() {
  # Half of one, from a machine that lost its power.
  for one in "$top/$kept"/*; do
    [ ! -e "$one" ] || is_whole "${one##*/}" || remove "${one##*/}" || true
  done
  count=$(ids | wc -l)
  for id in $(ids); do
    [ "$count" -gt "$1" ] || break
    if remove "$id"; then count=$((count - 1)); fi
  done
}

take() { # WHY RUN
  new_id
  mkdir "$top/$kept/$id"
  sync --file-system /
  btrfs --quiet subvolume snapshot / "$top/$kept/$id/root"
  # This kernel runs, so it's the one that is known to work with this system.
  write_info "$id" "$(uname -r)" "$1" "$2"
  rm -f "$settings-failed"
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
  # It was the system until now, so it isn't as old as the one that has taken its place.
  new_id
  mv --no-target-directory "$top/$kept/$1" "$top/$kept/$id"
}
# A snapshot is without the subvolumes in it, for example what somebody has made for a database. They stay with
# the system that was left, and have to come along.
bring_subvolumes() {
  for id in $(ids); do
    subvolumes "$top/$kept/$id/root" | while read -r path; do
      place="$top/$(main_name)/${path#"$kept/$id/root/"}"
      # The snapshot has an empty folder there.
      rmdir "$place" 2>/dev/null || true
      [ -e "$place" ] || mv --no-copy --no-target-directory "$top/$path" "$place" || true
    done
  done
}

mixed() {
  for folder in $folders; do
    mountpoint -q "$folder" || echo "$folder"
  done
}
# A program that goes on writing into a file that has moved loses what it writes.
writer_in() {
  find /proc/[0-9]*/fd -maxdepth 1 -type l -printf '%h %f %l\n' 2>/dev/null | while read -r at number path; do
    case $path in "$1"/*' (deleted)') continue ;; "$1"/*) ;; *) continue ;; esac
    # Whoever only reads it gets the same from the old one.
    case $(sed -n 's/^flags:[[:space:]]*//p' "${at}info/$number" 2>/dev/null) in *[12]) ;; *) continue ;; esac
    cat "${at%/fd}/comm"
    break
  done
}
# The same for two folders when every file has the same name, kind, rights, owner, size and time.
describe() {
  what='%P %y %m %U:%G %n %T@ %l'
  (cd "$1" && find . -xdev \( -type d -printf "$what\\0" \) -o -printf "$what %s\\0" | sort --zero-terminated | sha256sum)
}
prepare() {
  uuid=$(findmnt --noheadings --first-only --output UUID /)
  main=$(main_name)
  missing=$(mixed)
  [ "$missing" ] || return 0
  reason=$(why_mixed)
  [ -z "$reason" ] || fail "$reason"
  # A session that ends in the middle must not leave the services off.
  trap '' HUP PIPE
  ! in_tailscale || connected=yes
  # One after the other: without containerd, Docker can't stop its containers, and they go on writing.
  for unit in snakeden-agent.service docker.socket docker.service containerd.service incus-startup.service incus.socket incus.service tailscaled.service; do
    # All of them first, because one can stop another, such as the socket of Docker its service.
    ! systemctl is-active --quiet "$unit" || stopped="$unit $stopped"
  done
  for unit in $(echo "$stopped" | tr ' ' '\n' | tac); do
    systemctl stop "$unit"
  done
  # Docker has a setting for that, "live-restore".
  ! grep -qx containerd-shim /proc/[0-9]*/comm 2>/dev/null ||
    fail "Containers go on without Docker here, so their data can't move. Stop all containers and try again."
  for folder in $missing; do
    # Logs may lose a line, and their programs start again below.
    [ "$folder" != /var/log ] || continue
    writer=$(writer_in "$folder")
    [ -z "$writer" ] || fail "The program $writer is writing into $folder. Stop it and try again."
  done
  new="$top/@snakeden-new"
  for folder in $missing; do
    name="@$(echo "${folder#/}" | tr / -)"
    # Half of one, from a machine that lost its power.
    [ ! -e "$new" ] || btrfs --quiet subvolume delete "$new"
    btrfs --quiet subvolume create "$new"
    mkdir -p "$folder"
    # Logs can't share their space with a copy, because Btrfs doesn't check their sums.
    cp --archive --one-file-system --reflink=auto "$folder/." "$new/"
    [ "$folder" = /var/log ] || [ "$(describe "$folder")" = "$(describe "$new")" ] ||
      fail "The files in $folder have changed while they were copied, so they stay where they are. Try again."
    # From another Linux on this disk, or from this one before somebody went back to a system without it.
    if [ -e "$top/$name" ]; then
      other="$name-$(date -u +%Y%m%dt%H%M%S)"
      mv --no-copy --no-target-directory "$top/$name" "$top/$other"
      echo "Another subvolume had the name $name already, and is called $other now."
    fi
    mv --no-copy --no-target-directory "$new" "$top/$name"
    cp /etc/fstab /etc/fstab.snakeden
    [ -z "$(tail -c 1 /etc/fstab.snakeden)" ] || echo >>/etc/fstab.snakeden
    echo "UUID=$uuid $folder btrfs defaults,subvol=$name 0 0" >>/etc/fstab.snakeden
    sync --file-system /
    mv /etc/fstab.snakeden /etc/fstab
    systemctl daemon-reload
    mount "$folder"
    # What was there before is hidden now, and would only take space.
    find "$top/$main$folder" -xdev -mindepth 1 -delete || true
  done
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
  all=$(ids | tac)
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
  # update-grub calls this script again, which must not wait for the disk that is open here.
  SNAKEDEN_DISK=open update-grub >/dev/null 2>&1 || fail "update-grub couldn't write the menu of GRUB."
}

# At a start with a BIOS, GRUB is in front of the first partition and reads the rest of itself from the
# system. Both must have the same version.
renew_grub() { # [SYSTEM]
  [ ! -d /sys/firmware/efi ] || return 0
  devices=$(debconf-show grub-pc 2>/dev/null | sed -n 's/.*install_devices: //p' | tr -d ,)
  for device in $devices; do
    [ ! -e "$device" ] || grub-install ${1:+"--boot-directory=$1/boot" "--directory=$1/usr/lib/grub/i386-pc"} "$device" >/dev/null 2>&1 || echo "Couldn't install GRUB on $device." >&2
  done
}

command=${1:-}
case $command in
  check)
    reason=$(why_not)
    [ "$reason" ] || reason=$(why_mixed)
    [ -z "$reason" ] || echo "$reason"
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
    last=$(ids | tail -1)
    if [ "${INVOCATION_ID:-}" ] && [ "$last" ] && [ "$(info "$last" run)" = "$INVOCATION_ID" ]; then exit 0; fi
    echo "SnakeDen keeps the system as it is now."
    prune "$(($(cat "$settings") - 1))"
    take "before an update" "${INVOCATION_ID:-}"
    refresh
    ;;
  list)
    [ -z "$(why_not)" ] || [ "$(running)" != "$(main_name)" ] || exit 0
    open_disk
    for id in $(ids); do
      printf '%s\t%s\t%s\t%s\n' "$id" "$(info "$id" at)" "$(info "$id" kernel)" "$(info "$id" why)"
    done
    ;;
  back)
    require_ready
    open_disk
    is_whole "$2" || fail "This older system isn't there any more."
    exchange "$2" "left on purpose"
    renew_grub "$top/$(main_name)"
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
    bring_subvolumes
    refresh
    ;;
  refresh)
    open_if_kept
    refresh
    ;;
  menu)
    [ "${SNAKEDEN_DISK:-}" ] || open_if_kept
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
    open_if_kept
    refresh
    grep -q "^set default=\".*gnulinux-$other-advanced-" /boot/grub/grub.cfg 2>/dev/null ||
      fail "The new kernel $newest isn't complete, and GRUB doesn't start the one from before."
    ;;
  *)
    fail "Unknown command: $command"
    ;;
esac
