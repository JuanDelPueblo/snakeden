#!/bin/bash
# The life of a machine: installed, started, updated, broken, and installed again.
cd "$(dirname "$0")"; . ./lib.sh; . ./app.sh
answers="$WORK/answers"; mkdir -p "$answers"
say "What the installer refuses"
sudo podman pull --quiet --tls-verify=false "$REGISTRY/$NAME:first"
truncate -s 1G "$WORK/used.raw"; mkfs.ext4 -q "$WORK/used.raw"
used="$(sudo losetup --find --show "$WORK/used.raw")"
# refused NAME TEXT [PODMAN OPTIONS...] -- [OPTIONS...]
refused() {
  local name="$1" text="$2" more=(); shift 2
  while [ "$1" != -- ]; do more+=("$1"); shift; done; shift
  if sudo podman run --rm --privileged --security-opt label=type:unconfined_t --volume /dev:/dev --volume "$WORK:/keys:ro" "${more[@]}" \
    "$REGISTRY/$NAME:first" /usr/libexec/snakeden/install --disk "$used" "$@" > "$answers/refused.txt" 2>&1; then fail "The installer takes $name"; fi
  grep -q "$text" "$answers/refused.txt" || { cat "$answers/refused.txt"; fail "The installer does not say what is wrong with $name"; }
  result "The installer, with $name" "refuses: $(tail -1 "$answers/refused.txt")"
}
key=(--key /keys/key.pub --erase)
used_before="$(sudo sha256sum "$WORK/used.raw")"
refused "a private key" 'is the private key' --pid=host -- --key /keys/key --erase
refused "a container that does not see the computer" 'Add --pid=host' -- "${key[@]}"
# As with LVM: something that can reach to other disks lies on this one.
echo "0 100000 linear $used 0" | sudo dmsetup create on-top
refused "a disk that something else is made of" 'belongs to a RAID' --pid=host -- "${key[@]}"
sudo dmsetup remove --retry on-top
[ "$(sudo sha256sum "$WORK/used.raw")" = "$used_before" ] || fail "The installer has changed a disk that it refuses"
mkdir -p "$WORK/used"; sudo mount "$used" "$WORK/used"
refused "a disk that the computer has mounted" 'is mounted' --pid=host -- "${key[@]}"
refused "the same with --keep" 'is mounted' --pid=host -- --keep
sudo umount "$WORK/used"
sudo mkswap --quiet "$used"; sudo swapon "$used"
refused "a disk with swap in use" 'in use' --pid=host -- "${key[@]}"
sudo swapoff "$used"; sudo losetup --detach "$used"

say "Install the first version on an empty disk"
tag first
start=$SECONDS
install_disk first "$WORK/system.raw"
result "Installed on an empty disk" "$((SECONDS - start)) seconds"
truncate -s 4G "$WORK/one.raw" "$WORK/two.raw" "$WORK/three.raw" "$WORK/four.raw"
data="$data $(disk "$WORK/four.raw" four)"

say "Start it"
start=$SECONDS
# shellcheck disable=SC2086
vm_start den $system $data $(disk "$WORK/three.raw" three)
vm_wait
result "First start until SSH answers" "$((SECONDS - start)) seconds"
on 'systemctl is-system-running --wait; systemctl --failed --no-pager; uname -r; zfs version; getenforce; systemd-analyze; journalctl -b -p err --no-pager | tail -30' || true
on 'journalctl -b -u greenboot-healthcheck --no-pager; systemctl list-timers --no-pager; ss -tulpn; nft list table inet snakeden; df -h /; free -m' || true
on zfs version | grep -q 'zfs-kmod-2' || fail "ZFS is not loaded"
result "Proof 1, ZFS is loaded in a machine from the image" "yes, kernel $(kernel), $(on zfs version | tail -1)"
[ -z "$(on systemctl --failed --plain --no-legend)" ] || fail "A service has failed"
if on journalctl -b --no-pager | grep 'ordering cycle'; then fail "Services wait for each other"; fi
allow_test_registry
status installed
on bootc status > "$answers/installed.txt"
on 'cat /usr/share/snakeden/release /etc/os-release' | tee "$answers/release.txt"
grep -q '^NAME="SnakeDen"' "$answers/release.txt" || fail "The system has another name"

# A running getty may still be waiting for its terminal before it prints the prompt.
console_version="$(sed -n 's/^VERSION="\(.*\)"$/\1/p' "$answers/release.txt" | head -n 1)"
[ -n "$console_version" ] || fail "The release file has no version"
check_console() {
  local log="$1" from="$2" art=../root/usr/share/snakeden/boot-logo-ascii.txt
  local limit=$((SECONDS + 30)) row index=0 line expected banner
  until sudo tail -c "+$from" "$WORK/den.log" | tr -d '\r' > "$log" && grep -aq 'login:' "$log"; do
    [ "$SECONDS" -lt "$limit" ] || fail "The boot console doesn't show the login prompt"
    sleep 1
  done
  on 'for unit in snakeden-boot-brand.service getty@tty1.service serial-getty@ttyS0.service; do systemctl is-active --quiet "$unit" || exit 1; done' ||
    fail "A console service isn't active"
  row=$((($(wc -l < "$art") + 1) / 2))
  while IFS= read -r line; do
    index=$((index + 1))
    expected="$line"
    if [ "$index" = "$row" ]; then
      expected="$line  SnakeDen $console_version"
      banner="$expected"
    fi
    grep -aFxq -- "$expected" "$log" || fail "The console doesn't show the logo line: $expected"
  done < "$art"
  # The welcome message also includes the version. Start counting from the logo itself.
  awk -v banner="$banner" '
    $0 == banner { logo = NR }
    logo && /Starting |Finished |Reached target / { messages = NR }
    messages && /login:/ { ok = 1 }
    END { exit !ok }
  ' "$log" || fail "Expected startup messages and a login prompt after the logo"
}
say "The boot console"
check_console "$answers/console-first.txt" 1
result "The boot console shows the SnakeDen logo, version, service messages and login prompt" "$console_version"

say "What the first start changes in /etc"
on 'ostree admin config-diff | sort' | tee "$answers/changed-in-etc.txt"

say "The disk"
on 'lsblk -o NAME,SIZE,FSTYPE,LABEL,PARTLABEL,MOUNTPOINTS; cat /proc/cmdline /etc/fstab; findmnt --real; btrfs filesystem usage /var/lib/snakeden; ls -laZ /var/lib/snakeden; docker info' | tee "$answers/disk.txt"
[ "$(on findmnt -n -o FSTYPE /sysroot)" = btrfs ] || fail "The system is not on btrfs"
[ "$(on findmnt -n -o FSTYPE /boot)" = ext4 ] || fail "/boot is not on ext4"
[ "$(on findmnt -n -o OPTIONS /var/lib/snakeden | grep -o 'subvol=[^,]*')" = subvol=/snakeden ] || fail "The data of the apps has no place of its own"
grep -q 'Storage Driver: overlayfs' "$answers/disk.txt" || fail "Docker uses $(grep 'Storage Driver' "$answers/disk.txt")"
result "System and apps on btrfs, /boot on ext4, Docker's images on" "$(grep -m1 'Storage Driver' "$answers/disk.txt" | xargs)"

say "Memory"
on 'free -m; swapon --show; zramctl; cat /sys/module/zfs/parameters/zfs_arc_max; awk "/^c_max/" /proc/spl/kstat/zfs/arcstats' | tee "$answers/memory.txt"
arc() { on "awk '\$1 == \"c_max\" { print int(\$3 / 1048576) }' /proc/spl/kstat/zfs/arcstats"; }
all="$(on "awk '/^MemTotal/ { print int(\$2 / 1024) }' /proc/meminfo")"; quarter="$(arc)"
[ $((quarter * 4)) -le $((all + 8)) ] && [ $((quarter * 5)) -gt "$all" ] || fail "ZFS may use $quarter MiB of $all MiB"
on 'swapon --show --noheadings' | grep -q zram0 || fail "There is no swap in compressed memory"
on 'echo 700 > /etc/snakeden/zfs-memory; systemctl reload snakeden-zfs-memory'
[ "$(arc)" = 700 ] || fail "The limit of this machine is ignored"
result "Memory that ZFS may use for its cache" "$quarter of $all MiB, and 700 MiB when a file on the machine says so"

say "The tools for the agent"
on 'set -e; git --version; sops --version; age --version; restic version; rclone version | head -1; btrfs --version; upsd -V; smartctl --version | head -1; incus --version; smbd --version; qemu-ga --version; systemctl is-enabled qemu-guest-agent' 2>&1 | tee "$answers/tools.txt"

make_pool_and_app
# Some people keep files only in the datasets below the first one, which is mounted nowhere then.
on 'zpool create -R /mnt -o cachefile=/etc/zfs/zpool.cache -O canmount=off -O mountpoint=/flat flat /dev/disk/by-id/virtio-four; zfs create flat/files; echo here > /mnt/flat/files/note'
flat() { [ "$(on cat /mnt/flat/files/note)" = here ] && ! on lsattr -d /mnt/flat | grep -q -- '-i-'; }

say "Restart it"
console_offset="$(sudo stat -c %s "$WORK/den.log")"
result "Restart until SSH answers" "$(vm_reboot)"
healthy 1
flat || fail "The pool without a folder of its own is not there"
check_console "$answers/console-restart.txt" "$((console_offset + 1))"
result "After a restart the console shows the logo again, before service messages and the login prompt" yes
result "Proof 3, an app is back after a restart with its data on the pool" yes

say "The firewall"
reach() { timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.1/5432 && printf "\0\0\0\10\4\322\26\57" >&3 && [ -n "$(head -c1 <&3)" ]' 2>/dev/null; }
if reach; then fail "The port of an app is open to the network"; fi
# This is for a program of the machine. Many containers listen on the same port, so it opens none of them.
on 'mkdir -p /etc/snakeden/firewall.d; echo "add rule inet snakeden allowed tcp dport 5432 accept" > /etc/snakeden/firewall.d/notes.nft; systemctl reload snakeden-firewall'
if reach; then fail "A port of the machine opens a container"; fi
on 'echo "add rule inet snakeden published meta l4proto tcp ct original proto-dst 5432 accept" > /etc/snakeden/firewall.d/notes.nft; systemctl reload snakeden-firewall'
reach || fail "The port of an app stays closed after opening it"
# A mistake in one file must neither open everything nor hide the other files.
on 'echo "this is no rule" > /etc/snakeden/firewall.d/mistake.nft; systemctl reload snakeden-firewall'
reach || fail "A mistake in one file closes what another one opens"
on 'rm /etc/snakeden/firewall.d/notes.nft; systemctl restart snakeden-firewall'
if reach; then fail "A mistake in one file opens everything"; fi
on 'rm /etc/snakeden/firewall.d/mistake.nft'
result "Firewall closes the port of an app until a file on the machine opens it" yes

say "The program of SnakeDen"
on 'snakeden version; ls -lZ /usr/lib/snakeden/snakeden /var/lib/snakeden/bin/snakeden; systemctl is-active snakeden-agent' 2>&1 | tee "$answers/program.txt" || true
[ "$(grep -c ':bin_t:' "$answers/program.txt")" = 2 ] || fail "The program is missing, or has the wrong label"
grep -qx inactive "$answers/program.txt" || fail "The agent runs on a machine that has not joined"
on 'mv /var/lib/snakeden/bin/snakeden /var/lib/snakeden/program; touch /var/lib/snakeden/state.json; printf "#!/bin/bash\necho \"\$1 \$(id -Z)\" > /run/snakeden/ran; exec sleep infinity\n" > /var/lib/snakeden/bin/snakeden && chmod 700 /usr/bin/snakeden && systemctl start snakeden-agent && sleep 2 && systemctl is-active snakeden-agent && cat /run/snakeden/ran' | tee "$answers/agent.txt" ||
  { on 'ls -laZ /var/lib/snakeden/bin; journalctl -b -u snakeden-agent --no-pager'; fail "The agent cannot start"; }
on 'systemctl stop snakeden-agent; rm /var/lib/snakeden/state.json; mv /var/lib/snakeden/program /var/lib/snakeden/bin/snakeden; restorecon /var/lib/snakeden/bin/snakeden; snakeden version > /dev/null'
grep -q '^agent ' "$answers/agent.txt" || fail "The agent does not start as \"snakeden agent\""
result "A program in /var/lib/snakeden/bin runs as the agent, with SELinux" "$(on getenforce)"

say "An app on the system disk, a snapshot of its data, and the app started from the snapshot"
folder=/var/lib/snakeden/apps/diary
on "mkdir -p /var/lib/snakeden/apps /var/lib/snakeden/snapshots && btrfs subvolume create $folder && mkdir $folder/compose && cat > $folder/compose/compose.yaml" <<'YAML'
name: diary
services:
  db:
    image: mirror.gcr.io/library/postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5
    restart: unless-stopped
    environment: { POSTGRES_HOST_AUTH_METHOD: trust }
    volumes: ["/var/lib/snakeden/apps/diary/data:/var/lib/postgresql"]
YAML
diary() { on docker exec diary-db-1 psql -U postgres -tAqc "'$1'"; }
diary_up() {
  on "docker compose --progress quiet -f $folder/compose/compose.yaml up -d --wait 2>&1 | tail -3"
  for _ in $(seq 60); do diary 'select 1' > /dev/null 2>&1 && return; sleep 1; done
  fail "The app on the system disk does not start"
}
diary_up
diary 'create table notes (text varchar)'; diary 'insert into notes values ($$before$$)'
# While the app runs, as for a backup.
on "btrfs subvolume snapshot -r $folder /var/lib/snakeden/snapshots/diary-1"
diary 'insert into notes values ($$after$$)'
on "cd $folder/compose && docker compose down 2>&1 | tail -1; cd /; btrfs subvolume delete $folder && btrfs subvolume snapshot /var/lib/snakeden/snapshots/diary-1 $folder"
diary_up
[ "$(diary 'select * from notes')" = before ] || fail "The app does not have the data of the snapshot"
result "An app starts from a snapshot that was made while it ran" yes
denials

say "Update to the second version"
old_kernel="$(kernel)"; old_digest="$(booted)"
on 'bootc upgrade --check' | tee "$answers/check-nothing.txt"
tag second
on 'bootc upgrade --check' | tee "$answers/check-available.txt"
status update-available
before="$(received)"; start=$SECONDS
on bootc upgrade 2>&1 | tail -5
result "Download for the update" "$((($(received) - before) / 1000000)) MB in $((SECONDS - start)) seconds"
status update-staged
write_note
result "Restart into the update until SSH answers" "$(vm_reboot)"
vm_settled
healthy 2
[ "$(booted)" != "$old_digest" ] || fail "The update did not start"
status updated
flat || fail "The pool without a folder of its own is not there"
result "Proof 4, an update" "yes, from the kernel $old_kernel to $(kernel)"

say "Go back by hand, with a pool that is newer than the update"
on zpool create -R /mnt -o cachefile=/etc/zfs/zpool.cache -O mountpoint=/late late /dev/disk/by-id/virtio-three
on bootc rollback; status rollback-queued
write_note; vm_reboot; healthy 3
[ "$(booted)" = "$old_digest" ] || fail "It did not go back"
on mountpoint /mnt/late || { on 'journalctl -b -1 --no-pager -u snakeden-guard-pools | tail -5; journalctl -b --no-pager -u snakeden-recall-pools -u zfs-import-cache -u zfs-mount; ls -la --time-style=full-iso /etc/zfs /var/lib/snakeden; zpool list'; fail "The machine has forgotten a pool"; }
status rolled-back
result "Proof 5a, going back by hand" yes
on bootc upgrade 2>&1 | tail -3; vm_reboot; healthy 3

say "Start with one pool of two"
vm_stop
# shellcheck disable=SC2086
vm_start den $system $data
vm_wait; healthy 3
on lsattr -d /mnt/late | grep -q -- '-i-' || fail "The folder of the missing pool is not protected"
result "A second pool survives going back, and its folder is protected when it is missing" yes

say "Install the system again on the same disk"
identity() { on 'hostname; cat /etc/hostid /etc/machine-id | sha256sum; cat /etc/ssh/ssh_host_*_key.pub'; }
identity > "$WORK/identity"
# The newest system on the disk is not always the one that runs.
on 'echo left > /etc/snakeden/mark'
on bootc rollback; vm_reboot; healthy 3
on 'test ! -e /etc/snakeden/mark && echo stays > /etc/snakeden/mark'
on 'btrfs subvolume list -o /var/lib/snakeden; echo 900 > /etc/snakeden/zfs-memory' | tee "$answers/subvolumes-before.txt"
vm_stop
pools_before="$(sudo sha256sum "$WORK/one.raw" "$WORK/two.raw")"
start=$SECONDS
install_disk second "$WORK/system.raw" --keep
result "System installed again on the same disk" "$((SECONDS - start)) seconds"
[ "$(sudo sha256sum "$WORK/one.raw" "$WORK/two.raw")" = "$pools_before" ] || fail "Installing has changed another disk"
rm -f "$WORK/den.vars"
start=$SECONDS
# shellcheck disable=SC2086
vm_start den $system $data
vm_wait
allow_test_registry
on 'btrfs subvolume list /sysroot; docker ps -a; zpool status; journalctl -b -u greenboot-healthcheck --no-pager' | tee "$answers/installed-again.txt"
identity | diff "$WORK/identity" - || fail "The machine is another one now"
[ "$(arc)" = 900 ] || fail "The settings of the machine are gone"
[ "$(on cat /etc/snakeden/mark)" = stays ] || fail "The settings are from a version that the machine had left"
flat || fail "The pool without a folder of its own is not there"
[ -z "$(on docker ps -aq)" ] || fail "The old system is still there"
diary_up
[ "$(diary 'select * from notes')" = before ] || fail "The app on the system disk has lost its data"
on test -f /var/lib/snakeden/snapshots/diary-1/data/18/docker/PG_VERSION || on 'find /var/lib/snakeden/snapshots/diary-1 -name PG_VERSION | grep -q .' || fail "The snapshot is gone"
on 'docker compose --progress quiet -f /mnt/tank/notes/compose.yaml up -d 2>&1 | tail -3'
app_is_back 3
result "After installing again on the same disk: data and snapshots of apps, name, keys and pool are there" "yes, $((SECONDS - start)) seconds after the start"
vm_reboot; healthy 3

say "Throw the system disk away and install on a new one"
vm_stop
install_disk second "$WORK/system.raw"
rm -f "$WORK/den.vars"
start=$SECONDS
# shellcheck disable=SC2086
vm_start den $system $data
vm_wait
allow_test_registry
on zpool import | tee "$answers/import-found.txt"
start=$SECONDS
on zpool import -f -R /mnt -o cachefile=/etc/zfs/zpool.cache tank
on 'docker compose --progress quiet -f /mnt/tank/notes/compose.yaml up -d 2>&1 | tail -3'
app_is_back 3
result "Proof 6, the pool and the app are back on a new system disk" "yes, $((SECONDS - start)) seconds after the start"
vm_reboot; healthy 3

say "Start without the data of the apps"
on 'sed -i "s|subvol=snakeden,|subvol=gone,|" /etc/fstab'
vm_reboot
on 'systemctl is-active docker; findmnt /var/lib/snakeden' | tee "$answers/without-data.txt" || true
grep -qx active "$answers/without-data.txt" && fail "Docker runs without the data of the apps"
on 'sed -i "s|subvol=gone,|subvol=snakeden,|" /etc/fstab'
vm_reboot; healthy 3
result "Without the data of the apps, the machine answers and Docker waits" yes

say "Start without the disks of the pool"
vm_stop
# shellcheck disable=SC2086
vm_start den $system
vm_wait
started="$(boot_id)"; sleep 60
[ "$(boot_id)" = "$started" ] || fail "A missing pool makes the machine restart"
on 'docker ps -a; ls -la /mnt/tank; lsattr -d /mnt/tank; systemctl is-active docker; bootc status --json' | tee "$answers/without-pool.txt"
[ -z "$(on ls -A /mnt/tank)" ] || fail "An app has written into the folder of a pool that is not there"
vm_stop
# shellcheck disable=SC2086
vm_start den $system $data -cpu Westmere
vm_wait
if on grep -qw avx /proc/cpuinfo; then fail "This processor is not an old one"; fi
on 'docker start notes-db-1' || true
healthy 3
result "An app does not begin anew when its pool is missing" yes
result "The image, ZFS, Docker and an app run on a processor without AVX" "yes, $(on grep -m1 'model.name' /proc/cpuinfo | cut -d: -f2)"
on 'zpool status tank; zpool get compatibility tank; bootc status'
vm_stop
