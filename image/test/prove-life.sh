#!/bin/bash
# The life of a machine: installed, started, updated, broken, and installed again.
cd "$(dirname "$0")"; . ./lib.sh
answers="$WORK/answers"; mkdir -p "$answers"
system="$(disk "$WORK/system.raw" system)"
data="$(disk "$WORK/one.raw" one) $(disk "$WORK/two.raw" two)"

app_rows() { on docker exec notes-db-1 psql -U postgres -tAc '"select count(*) from notes"' 2>/dev/null || true; }
# Waits for the app and checks that it holds the expected number of notes.
app_is_back() {
  local start=$SECONDS rows
  until rows="$(app_rows)"; [ -n "$rows" ]; do
    [ $((SECONDS - start)) -lt 180 ] || { on 'docker ps -a; zpool status; mount | grep zfs; docker logs --tail 20 notes-db-1; journalctl -b --no-pager | grep -iE "cycle|zfs|pool"'; fail "The app is not back"; }
    sleep 1
  done
  [ "$rows" = "$1" ] || fail "The app has $rows notes instead of $1"
}
write_note() { on docker exec notes-db-1 psql -U postgres -qc '"insert into notes values (now())"'; }
healthy() {
  [ "$(on zpool list -H -o health tank)" = ONLINE ] || fail "The pool is not there"
  app_is_back "$1"
  local limit=$((SECONDS + 120))
  until on systemctl is-active --quiet greenboot-healthcheck.service; do
    [ "$SECONDS" -lt "$limit" ] || { on 'journalctl -b -u greenboot-healthcheck --no-pager'; fail "greenboot is not content"; }
    sleep 1
  done
}
kernel() { on uname -r; }
status() { on bootc status --json > "$answers/$1.json"; }
booted() { on bootc status --json | jq -r .status.booted.image.imageDigest; }
received() { on 'cat /sys/class/net/e*/statistics/rx_bytes' | head -1; }
allow_test_registry() {
  printf '[[registry]]\nlocation = "10.0.2.2:5000"\ninsecure = true\n' | on 'cat > /etc/containers/registries.conf.d/50-test.conf'
}

say "Install the first version on an empty disk"
tag first
start=$SECONDS
install_disk first "$WORK/system.raw"
result "Installed on an empty disk" "$((SECONDS - start)) seconds"
truncate -s 4G "$WORK/one.raw" "$WORK/two.raw"

say "Start it"
start=$SECONDS
# shellcheck disable=SC2086
vm_start den $system $data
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

say "Make a pool that TrueNAS 25.10 could open, and an app with its data on it"
on zpool create -R /mnt -o cachefile=/etc/zfs/zpool.cache -o compatibility=openzfs-2.3-linux -o ashift=12 \
  -O compression=lz4 -O xattr=sa -O acltype=posix -O atime=off -O mountpoint=/tank \
  tank mirror /dev/disk/by-id/virtio-one /dev/disk/by-id/virtio-two
on 'zfs create tank/notes && cat > /mnt/tank/notes/compose.yaml' <<'YAML'
name: notes
services:
  db:
    image: mirror.gcr.io/library/postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5
    restart: unless-stopped
    environment: { POSTGRES_HOST_AUTH_METHOD: trust }
    ports: ["5432:5432"]
    volumes: ["/mnt/tank/notes/data:/var/lib/postgresql"]
YAML
on 'docker compose --progress quiet -f /mnt/tank/notes/compose.yaml up -d --wait 2>&1 | tail -3; docker ps'
for _ in $(seq 60); do on docker exec notes-db-1 psql -U postgres -qc '"create table notes (at timestamptz)"' && break; sleep 1; done
write_note
app_is_back 1

say "Restart it"
result "Restart until SSH answers" "$(vm_reboot)"
healthy 1
result "Proof 3, an app is back after a restart with its data on the pool" yes

say "The firewall"
reach() { timeout 5 bash -c 'exec 3<>/dev/tcp/127.0.0.1/5432 && printf "\0\0\0\10\4\322\26\57" >&3 && [ -n "$(head -c1 <&3)" ]' 2>/dev/null; }
if reach; then fail "The port of an app is open to the network"; fi
on 'mkdir -p /etc/snakeden/firewall.d; echo "add rule inet snakeden allowed tcp dport 5432 accept" > /etc/snakeden/firewall.d/notes.nft; systemctl reload snakeden-firewall'
reach || fail "The port of an app stays closed after opening it"
on 'rm /etc/snakeden/firewall.d/notes.nft; systemctl reload snakeden-firewall'
result "Firewall closes the port of an app until a file on the machine opens it" yes

say "The place for the helper, and Periphery as the helper starts it"
on 'printf "#!/bin/bash\nid -Z > /run/helper-ran; exec sleep infinity\n" > /var/lib/snakeden/bin/snakeden-helper && chmod 700 /var/lib/snakeden/bin/snakeden-helper && systemctl start snakeden-helper && sleep 2 && systemctl is-active snakeden-helper && cat /run/helper-ran' ||
  { on 'ls -laZ /var/lib/snakeden/bin; journalctl -b -u snakeden-helper --no-pager'; fail "The helper cannot start"; }
on docker run --detach --name periphery --restart unless-stopped --volume /var/run/docker.sock:/var/run/docker.sock \
  --volume /proc:/proc ghcr.io/moghtech/komodo-periphery:2.4.0@sha256:f7bc1821f469c3e689411467685d210a785e6a76cc51337113dbced26a5ddef3
sleep 5
on docker exec periphery docker ps --format '{{.Names}}' | grep -q notes-db-1 || { on docker logs periphery; fail "Periphery cannot use Docker"; }
result "A helper from /var/lib/snakeden/bin and Periphery in a container run with SELinux" "$(on getenforce)"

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
healthy 2
[ "$(kernel)" != "$old_kernel" ] || fail "The kernel is the same"
status updated
result "Proof 4, an update with another kernel" "yes, from $old_kernel to $(kernel)"

say "Go back by hand"
on bootc rollback; status rollback-queued
write_note; vm_reboot; healthy 3
[ "$(booted)" = "$old_digest" ] || fail "It did not go back"
status rolled-back
result "Proof 5a, going back by hand" yes
on bootc upgrade 2>&1 | tail -3; vm_reboot; healthy 3
good="$(booted)"

# An update that cannot work: the machine has to come back by itself.
broken() {
  say "Update to $1"
  tag "$1"
  on bootc upgrade 2>&1 | tail -3
  write_note
  local start=$SECONDS notes="$2"
  on systemctl reboot || true
  sleep 20
  while :; do
    [ $((SECONDS - start)) -lt 1200 ] || { sudo tail -100 "$WORK/den.log"; fail "It does not go back from $1"; }
    # Greenboot has gone back when the good version is running and content.
    if [ "$(booted 2>/dev/null || true)" = "$good" ] && on systemctl is-active --quiet greenboot-healthcheck.service; then break; fi
    sleep 5
  done
  result "Proof 5b, going back by itself from $1" "yes, after $((SECONDS - start)) seconds"
  healthy "$notes"
  status "back-from-$1"
  on 'journalctl --no-pager | grep -i greenboot | tail -60' > "$answers/greenboot-$1.txt" || true
}
broken broken-zfs 4
broken broken-start 5
tag second

say "Throw the system disk away and install again"
vm_stop
install_disk second "$WORK/system.raw"
rm -f "$WORK/den.vars"
# shellcheck disable=SC2086
vm_start den $system $data
vm_wait
allow_test_registry
on zpool import | tee "$answers/import-found.txt"
start=$SECONDS
on zpool import -f -R /mnt -o cachefile=/etc/zfs/zpool.cache tank
on 'docker compose --progress quiet -f /mnt/tank/notes/compose.yaml up -d 2>&1 | tail -3'
app_is_back 5
result "Proof 6, the pool and the app are back on a new system disk" "yes, $((SECONDS - start)) seconds after the start"
vm_reboot; healthy 5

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
vm_start den $system $data
vm_wait
on 'docker start notes-db-1' || true
healthy 5
result "An app does not begin anew when its pool is missing" yes
on 'zpool status tank; zpool get compatibility tank; bootc status'
vm_stop
