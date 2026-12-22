#!/bin/bash
# The alternative to the image: plain Debian 13 with ZFS, Docker and the same app
# from packages. It is installed, restarted, updated and broken like the image.
# This proof reports what happens. It only fails when it cannot go on.
cd "$(dirname "$0")"; . ./lib.sh; . ./app.sh
answers="$WORK/answers"; mkdir -p "$answers"
sudo apt-get install -q -y --no-install-recommends socat > /dev/null
# This image has kernel 6.12.107. Debian still has the headers for exactly that
# kernel, for 6.12.117 and, among the security updates, for the newest one.
debian=https://cloud.debian.org/images/cloud/trixie/20260914-2601/debian-13-generic-amd64-20260914-2601.qcow2
sum=a733e7d49442a03e70d03e4eb5aaf3967f3efc69ef70952f9bb10fc1ee2c4876eb95956b5ad2d31350e5fada768feb651352535fb8cd1233f61998a5a7d2e93c

# sources SUITE...: what the machine installs from, besides Debian 13 itself.
sources() {
  {
    printf 'deb http://deb.debian.org/debian trixie main contrib\n'
    for suite in "$@"; do
      case "$suite" in
        security) printf 'deb http://security.debian.org/debian-security trixie-security main contrib\n' ;;
        *) printf 'deb http://deb.debian.org/debian trixie-%s main contrib\n' "$suite" ;;
      esac
    done
  } | on 'rm -f /etc/apt/sources.list.d/*; cat > /etc/apt/sources.list; apt-get update -q' > /dev/null
}
# apt FILE ARGUMENTS...: runs apt-get without questions and keeps what it says.
# Afterwards $code, $took and $megabytes tell how it went.
apt() {
  local file="$answers/debian-$1.txt" before start=$SECONDS; shift
  before="$(received)"; code=0
  on "DEBIAN_FRONTEND=noninteractive apt-get -y $*" > "$file" 2>&1 || code=$?
  took=$((SECONDS - start)); megabytes=$((($(received) - before) / 1000000))
  grep -iE 'dkms|zfs|headers|error|warning|fail' "$file" | tail -40 || true
  echo "apt-get $* ended with $code after $took seconds and $megabytes MB" | tee -a "$file"
}
build_time() { on "grep -h 'elapsed time' /var/lib/dkms/zfs/*/$1/x86_64/log/make.log" | sed 's/.*: //' | xargs; }
used() { on 'df --output=used -BM / | tail -1' | xargs; }
newest_kernel() { on 'ls /boot/vmlinuz-* | sort -V | tail -1' | sed 's/.*vmlinuz-//'; }
# The name of a kernel in the menu of GRUB, which is inside a submenu.
entry() {
  on cat /boot/grub/grub.cfg | grep -o "gnulinux-advanced-[^']*" | head -1 | tr '\n' '>'
  on cat /boot/grub/grub.cfg | grep -o "gnulinux-$1-advanced-[^']*" | head -1
}
pool_and_app_work() {
  [ "$(on zpool list -H -o health tank)" = ONLINE ] || fail "The pool is not there"
  app_is_back "$1"
}
# without_pool FILE: what the machine and the app do when ZFS is not there.
without_pool() {
  sleep 30
  on 'uname -r; systemctl is-system-running; systemctl --failed --no-pager; dkms status; modprobe zfs; zpool status; docker ps -a
    ls -laR /mnt/tank | head -20; docker exec notes-db-1 psql -U postgres -c "\dt"; docker logs --tail 15 notes-db-1' > "$answers/debian-$1.txt" 2>&1 || true
  cat "$answers/debian-$1.txt"
  if on lsmod | grep -q '^zfs '; then app=unknown; echo "ZFS is loaded after all"; return; fi
  if on docker exec notes-db-1 psql -U postgres -qc '"select 1"' > /dev/null 2>&1; then
    app="it runs with a new, empty database on the system disk"
  else
    app="it does not run"
  fi
}
back_to() {
  local entry; entry="$(entry "$1")"; echo "grub-reboot '$entry'"
  on "grub-reboot '$entry'"
  vm_reboot
  [ "$(kernel)" = "$1" ] || fail "GRUB started $(kernel) instead of $1"
}

say "Start Debian"
curl -fsSL --retry 5 -o "$WORK/debian.qcow2" "$debian"
echo "$sum  $WORK/debian.qcow2" | sha512sum --check
printf '#cloud-config\ndisable_root: false\nssh_authorized_keys:\n  - %s\n' "$(cat "$WORK/key.pub")" > "$WORK/user-data"
cloud-localds "$WORK/seed.img" "$WORK/user-data"
qemu-img convert -O raw "$WORK/debian.qcow2" "$WORK/system.raw"; truncate -s 20G "$WORK/system.raw"
truncate -s 4G "$WORK/one.raw" "$WORK/two.raw"
# shellcheck disable=SC2086
vm_start debian $system $data -drive "if=virtio,format=raw,readonly=on,file=$WORK/seed.img"
vm_wait
on 'cloud-init status --wait' || true
# Debian installs security updates by itself every day. Here that would only disturb the measurements.
on 'systemctl is-enabled unattended-upgrades apt-daily-upgrade.timer; cat /etc/apt/apt.conf.d/20auto-upgrades; cat /etc/default/grub /etc/default/grub.d/*; systemctl mask --now apt-daily.timer apt-daily-upgrade.timer unattended-upgrades' \
  > "$answers/debian-start.txt" 2>&1 || true
cat "$answers/debian-start.txt"

say "1. Install ZFS and Docker"
sources
first="$(kernel)"; before="$(used)"; start=$SECONDS
apt install install "linux-headers-$first" zfs-dkms zfsutils-linux docker.io docker-compose smartmontools mokutil
[ "$code" = 0 ] || { tail -50 "$answers/debian-install.txt"; fail "The packages do not install"; }
on 'modprobe zfs && zfs version && docker version --format "{{.Server.Version}}"' | tee "$answers/debian-versions.txt"
result "Debian, from nothing to ZFS and Docker" "$((SECONDS - start)) seconds, $megabytes MB downloaded, disk from $before to $(used)"
result "Debian, versions" "$(xargs < "$answers/debian-versions.txt"), kernel $first"
result "Debian, time to build ZFS on the machine" "$(build_time "$first")"
on 'debconf-show zfs-dkms' | tee "$answers/debian-questions.txt"

say "2. The pool and the app come back after a restart"
make_pool_and_app
# The app is made for a pool that is opened below /mnt. Debian opens pools without
# that, so here the pool itself gets the full path.
on 'docker stop notes-db-1 && zpool export tank && zpool import tank && zfs set mountpoint=/mnt/tank tank && docker start notes-db-1'
pool_and_app_work 1
start=$SECONDS; back="$(vm_reboot)"; pool_and_app_work 1
result "Debian, restart with the pool and the app" "SSH $back, the app after $((SECONDS - start)) seconds"

say "3. Update the kernel"
apt update install linux-image-amd64 linux-headers-amd64
[ "$code" = 0 ] || fail "The kernel does not install"
second="$(newest_kernel)"
write_note; back="$(vm_reboot)"; pool_and_app_work 2
[ "$(kernel)" = "$second" ] && [ "$second" != "$first" ] || fail "The kernel is still $(kernel)"
result "Debian, kernel update from $first to $second" "$megabytes MB, $took seconds with apt, of which ZFS $(build_time "$second"), SSH $back, pool and app are back"

say "The key for Secure Boot"
on 'ls -l /var/lib/dkms/mok.*; openssl x509 -inform der -in /var/lib/dkms/mok.pub -noout -subject -enddate; modinfo -F signer zfs; mokutil --sb-state; mokutil --test-key /var/lib/dkms/mok.pub' 2>&1 |
  tee "$answers/debian-secureboot.txt" || true
result "Debian, the key that signs ZFS" "$(on 'test -s /var/lib/dkms/mok.pub && modinfo -F signer zfs' || echo missing)"

say "4a. Update the kernel without its headers"
on 'DEBIAN_FRONTEND=noninteractive apt-get remove -y linux-headers-amd64' > /dev/null
sources security
apt no-headers upgrade --with-new-pkgs
third="$(newest_kernel)"
[ "$third" != "$second" ] || fail "There is no newer kernel"
result "Debian, apt while the headers are missing" "ends with $code, and says: $(grep -iE 'skipped since' "$answers/debian-no-headers.txt" | head -1)"
vm_reboot
without_pool no-headers-state
result "Debian, $(kernel) without ZFS" "the pool is missing, and the app: $app"
# The usual guard: nobody can write into the folder while the pool is not mounted on it.
on 'docker stop notes-db-1; rm -rf /mnt/tank/*; chattr +i /mnt/tank' || true
back_to "$second"; on docker start notes-db-1; pool_and_app_work 2
result "Debian, back with grub-reboot and a restart" "yes, by hand, with $second"
apt repair install linux-headers-amd64
vm_reboot; pool_and_app_work 2
result "Debian, repaired by installing the headers" "yes, $took seconds, kernel $(kernel)"

say "4b. A kernel that this version of ZFS does not know"
sources security backports
new="$(on apt-cache show linux-headers-amd64/trixie-backports | sed -n 's/.*linux-headers-\([0-9][^ ]*-amd64\).*/\1/p' | head -1)"
# This also needs newer versions of a few other packages, which "-t" allows.
apt failing-build install -t trixie-backports "linux-image-$new" "linux-headers-$new"
on 'dkms status; dpkg --audit; tail -n 25 /var/lib/dkms/zfs/*/build/make.log; ls /boot' > "$answers/debian-failing-build-log.txt" 2>&1 || true
cat "$answers/debian-failing-build-log.txt"
result "Debian, apt while ZFS does not build for $new" "ends with $code"
[ "$(newest_kernel)" = "$new" ] || fail "$new is not installed"
vm_reboot
without_pool failing-build-state
result "Debian, $(kernel) after the failed build, with the empty folder locked" "the app: $app"
back_to "$third"; on docker start notes-db-1; pool_and_app_work 2
apt purge purge "linux-image-$new" "linux-headers-$new"
[ "$(newest_kernel)" = "$third" ] || fail "$new is still there"

say "4c. A kernel that cannot start"
# This image for clouds hides the menu of GRUB. Debian's installer shows it for 5 seconds.
on 'echo GRUB_TIMEOUT=10 > /etc/default/grub.d/98-menu.cfg; update-grub' 2>&1 | tail -3
# The place of the good kernel in the submenu of GRUB, counted before anything is broken.
place="$(on cat /boot/grub/grub.cfg | grep -oE "gnulinux-[0-9][^']*-(advanced|recovery)-" | grep -n "^gnulinux-$second-advanced" | cut -d: -f1)"
on "cp /boot/initrd.img-$third /root/initrd; truncate -s 1M /boot/initrd.img-$third; sync"
on systemctl reboot || true
sleep 90
sudo grep -a 'Kernel panic' "$WORK/debian.log" | tee "$answers/debian-panic.txt" || true
if on true 2> /dev/null; then fail "The broken kernel starts"; fi
result "Debian, a kernel that cannot start" "after 90 seconds nothing has gone back: $(tail -1 "$answers/debian-panic.txt" | tr -d '\r')"
monitor() { echo "$1" | sudo socat - "unix-connect:$WORK/monitor" > /dev/null; sleep 0.5; }
menus() { sudo grep -ac 'GNU GRUB' "$WORK/debian.log" || true; }
menu="$(menus)"; start=$SECONDS
monitor system_reset
until [ "$(menus)" -gt "$menu" ] || [ $((SECONDS - start)) -gt 60 ]; do sleep 0.5; done
monitor 'sendkey down'; monitor 'sendkey ret'; sleep 2
for _ in $(seq 2 "$place"); do monitor 'sendkey down'; done
monitor "screendump $answers/debian-menu.png -f png"
monitor 'sendkey ret'
vm_wait
[ "$(kernel)" = "$second" ] || fail "The menu of GRUB started $(kernel)"
pool_and_app_work 2
result "Debian, back from it at the console" "a reset and the older kernel in the menu of GRUB, $((SECONDS - start)) seconds"

say "4d. The same with two settings that let Debian go back by itself"
# panic=10 restarts after a kernel panic. GRUB tries the new kernel only once and
# then starts the saved one. Somebody has to save the new kernel when it works.
on 'printf "GRUB_DEFAULT=saved\nGRUB_CMDLINE_LINUX=\"\$GRUB_CMDLINE_LINUX panic=10\"\n" > /etc/default/grub.d/99-go-back.cfg; update-grub' 2>&1 | tail -3
on "grub-set-default '$(entry "$second")'; grub-reboot '$(entry "$third")'; grub-editenv list" | tee "$answers/debian-go-back.txt"
panics="$(sudo grep -ac 'Kernel panic' "$WORK/debian.log" || true)"
back="$(vm_reboot)"
[ "$(sudo grep -ac 'Kernel panic' "$WORK/debian.log")" -gt "$panics" ] || fail "The broken kernel was not tried"
[ "$(kernel)" = "$second" ] || fail "It started $(kernel)"
pool_and_app_work 2
result "Debian, going back by itself with these settings" "yes, $back, pool and app are there"
on "mv /root/initrd /boot/initrd.img-$third"

vm_stop
