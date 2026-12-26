#!/bin/bash
# The part of the agent that makes a machine what its machine.toml says, on a real
# one: users, shares, snapshots, the network, virtual machines and the UPS.
cd "$(dirname "$0")"; . ./lib.sh; . ./app.sh; . ./lan.sh; . ./guest.sh; . ./agent.sh
answers="$WORK/answers"; mkdir -p "$answers"
sudo apt-get install -q -y --no-install-recommends smbclient nfs-common > /dev/null
make_agent
make_guest
lan_start
tag second
install_disk second "$WORK/system.raw"
truncate -s 24G "$WORK/one.raw" "$WORK/two.raw"
export VM_MEMORY=10240
start_den() {
  # shellcheck disable=SC2086
  vm_start den $system $data
  vm_wait
}
start_den
allow_test_registry

say "What is on the machine before"
make_pool_and_app
key="$(openssl rand -hex 32)"
password="$(openssl rand -hex 12)"; other_password="$(openssl rand -hex 12)"
on "set -e
  zfs create tank/media; zfs create tank/media/films; echo 'a film' > /mnt/tank/media/films/film.txt; chown -R 1000:1000 /mnt/tank/media; chmod g+w /mnt/tank/media
  mkdir -p -m 700 /var/lib/snakeden/machine/keys/tank; cd /var/lib/snakeden/machine/keys/tank; (umask 077; echo $key > private.key)
  zfs create -o encryption=on -o keyformat=hex -o keylocation=file://\$PWD/private.key tank/private; zfs set keylocation=prompt tank/private
  echo 'nobody else reads this' > /mnt/tank/private/letter.txt; chown -R 1000:1000 /mnt/tank/private
  zfs create tank/old; zfs create -s -V 12G tank/old/dev; zfs create -s -V 12G tank/private/vm; udevadm settle"
on 'cat > /var/tmp/guest.qcow2' < "$WORK/guest.qcow2"
on 'set -e; for disk in old/dev private/vm; do qemu-img convert -n -O raw /var/tmp/guest.qcow2 "/dev/zvol/tank/$disk"; done; rm /var/tmp/guest.qcow2; sync; zpool sync tank
  zfs snapshot tank/old/dev@move; sha256sum /dev/zvol/tank/old/dev > /var/tmp/old-disk; mkdir -p /root/config'
put_agent
printf 'SHARE_PASSWORD_SAM=%s\nSHARE_PASSWORD_ADA=%s\n' "$password" "$other_password" | on 'umask 077; cat > /root/config/secrets.env'

nothing_differs() {
  local found; found="$(agent look)"
  [ "$(jq -c '[.changes, .problems]' <<< "$found")" = '[[],[]]' ] || { echo "$found"; denials; fail "$1: something still differs"; }
}
# apply NAME: makes the changes, and nothing may be left or have failed.
apply() {
  local made; agent look > "$answers/before-$1.json"
  jq -r '.changes[] | "- \(.topic): \(.title)"' "$answers/before-$1.json"
  made="$(agent apply)"
  [ "$(jq -c .failed <<< "$made")" = '[]' ] || { echo "$made"; on 'journalctl -b -p warning --no-pager | tail -40'; denials; fail "$1: not everything worked"; }
  nothing_differs "$1"
}
toml() { on 'cat > /root/config/machine.toml' <<< "$1"; }
smb() { smbclient --user "sam%$password" "//$VM_HOST/$1" --command "$2"; }
smb_as_ada() { smbclient --user "ada%$other_password" "//$VM_HOST/$1" --command "$2"; }
config='ports = ["22/tcp"]
pools = ["tank"]

[network]
address = "10.0.2.10/24"
gateway = "10.0.2.2"
dns = ["8.8.8.8"]
bridge = "br0"

[[group]]
name = "family"
gid = 1000

[[user]]
name = "sam"
uid = 1000
groups = ["family"]

[[user]]
name = "ada"
uid = 1001
groups = ["family"]

[[snapshots]]
dataset = "tank/media"
schedule = "* * * * *"
keep = 1

[[share]]
name = "Media"
path = "/mnt/tank/media"
users = ["sam", "ada"]
writable = ["sam"]

[[share]]
name = "Private"
path = "/mnt/tank/private"
users = ["sam"]

[[export]]
path = "/mnt/tank/media"
client = ["10.0.2.0/24", "100.64.0.7"]
user = "sam"

[[vm]]
name = "dev"
cpus = 1
memory = "1GiB"
disk = "tank/vms/dev"
from = "tank/old/dev@move"
mac = "'"$guest_mac"'"'
# Only one runs at a time. Two of them, three machines deep, are too slow here.
private_vm='
[[vm]]
name = "private"
cpus = 1
memory = "1GiB"
disk = "tank/private/vm"
mac = "'"$guest_mac"'"'

say "Make the machine what machine.toml says"
toml "$config"
start=$SECONDS
apply first
result "Everything in machine.toml was made, and a second look finds nothing" "yes, after $((SECONDS - start)) seconds"

shares_work() {
  smb Media 'get films\film.txt -' 2> /dev/null | grep -q 'a film' || { denials; fail "$1: the share does not work"; }
  smb Private 'get letter.txt -' 2> /dev/null | grep -q 'nobody else' || { denials; fail "$1: the share on the encrypted dataset does not work"; }
  sudo mkdir -p /mnt/media
  sudo mount -t nfs4 -o vers=4.2,soft,timeo=100 "$VM_HOST:/mnt/tank/media" /mnt/media || { on 'cat /etc/exports.d/*; exportfs -v; journalctl -b -u nfs-server -u nfs-mountd --no-pager | tail'; denials; fail "$1: NFS does not work"; }
  [ "$(sudo cat /mnt/media/films/film.txt)" = 'a film' ] || fail "$1: the dataset below looks empty over NFS"
  echo "written over NFS" | sudo tee /mnt/media/films/nfs.txt > /dev/null || fail "$1: NFS cannot write"
  sudo umount /mnt/media
  [ "$(on stat -c %u:%g /mnt/tank/media/films/nfs.txt)" = 1000:1000 ] || fail "$1: a file from NFS has the wrong owner"
}
shares_work "The first time"
[ "$(on getenforce)" = Enforcing ] || fail "SELinux is not on"
result "Shares over SMB and NFS 4.2 with SELinux, a dataset below included" yes

say "The commands for a Linux desktop, as the app shows them"
shown() { (cd ../.. && bun -e 'import { nfsMount } from "./src/features/storage/nfs-mount.ts"; console.log(nfsMount({ address: process.argv.at(-2), path: "/mnt/tank/media" })[process.argv.at(-1)])' "$VM_HOST" "$1"); }
bash -e -c "$(shown once)" || { denials; fail "The command to open the folder does not work"; }
# Another user than the one of the share, and not root.
echo "from a desktop" > /mnt/media/desktop.txt || { ls -lan /mnt/media; fail "A person on a desktop cannot save a file"; }
[ "$(on stat -c %u:%g /mnt/tank/media/desktop.txt)" = 1000:1000 ] || fail "A file from a desktop has the wrong owner"
# The computers of GitHub have a line for /mnt with a disk that isn't there, and systemd opens nothing below it.
findmnt /mnt > /dev/null || sudo sed -i -E '\#^\S+\s+/mnt\s#d' /etc/fstab
shown desktop | sudo tee -a /etc/fstab
bash -e -c "$(shown afterwards)" || fail "The line for a desktop does not work"
[ "$(cat /mnt/media/films/film.txt)" = 'a film' ] || fail "The folder does not open by itself"
sudo iptables -I OUTPUT -d "$VM_HOST" -p tcp --dport 2049 -j DROP
start=$SECONDS
if timeout 400 cat /mnt/media/desktop.txt; then fail "The machine is away, and its file is still there"; fi
waited=$((SECONDS - start))
[ "$waited" -lt 300 ] || fail "A program on a desktop hangs when the machine is away"
# The first one waits longest. With the wrong options, a later one never ends.
start=$SECONDS
if timeout 400 cat /mnt/media/films/film.txt; then fail "The machine is away, and its file is still there"; fi
second=$((SECONDS - start))
[ "$second" -lt 300 ] || fail "The second program on a desktop hangs when the machine is away"
sudo iptables -D OUTPUT -d "$VM_HOST" -p tcp --dport 2049 -j DROP
limit=$((SECONDS + 120))
until [ "$(timeout 60 cat /mnt/media/desktop.txt 2> /dev/null)" = 'from a desktop' ]; do [ "$SECONDS" -lt "$limit" ] || fail "The folder does not come back"; sleep 2; done
sudo sed -i '\| /mnt/media nfs4 |d' /etc/fstab
sudo systemctl stop mnt-media.automount; sudo umount /mnt/media 2> /dev/null || true; sudo systemctl daemon-reload
result "A Linux desktop over NFS: opens the folder by itself, and gives up when the machine is away" "after $waited seconds, and the next program after $second"

say "One person can write, the other can only read, and then the other way round"
echo 'a note' > "$WORK/note.txt"
smb Media "put $WORK/note.txt from-sam.txt" || { denials; fail "sam cannot write"; }
smb_as_ada Media 'get films\film.txt -' 2> /dev/null | grep -q 'a film' || fail "ada cannot read"
if smb_as_ada Media "put $WORK/note.txt from-ada.txt"; then fail "ada can write"; fi
# sam has the share open while his right to write goes away.
mkfifo "$WORK/typed"
smbclient --user "sam%$password" "//$VM_HOST/Media" < "$WORK/typed" > "$answers/open-share.txt" 2>&1 & typing=$!
exec 7> "$WORK/typed"
echo "put $WORK/note.txt open-before.txt" >&7
limit=$((SECONDS + 60))
until on test -e /mnt/tank/media/open-before.txt; do [ "$SECONDS" -lt "$limit" ] || { cat "$answers/open-share.txt"; fail "The open share does not take a file"; }; sleep 1; done
old='writable = ["sam"]'; new='writable = ["ada"]'
config="${config/"$old"/"$new"}"
toml "$config"
apply rights
jq -r '.changes[].details[]?' "$answers/before-rights.json" | grep 'sam can only read. ada can change files.' || fail "Nothing says whose rights change"
echo "put $WORK/note.txt open-after.txt" >&7
exec 7>&-; wait "$typing" || true
if on test -e /mnt/tank/media/open-after.txt; then fail "sam can still write over the share that he had open"; fi
if smb Media "put $WORK/note.txt again.txt"; then fail "sam can still write"; fi
smb Media 'get films\film.txt -' 2> /dev/null | grep -q 'a film' || fail "sam cannot read anymore"
smb_as_ada Media "put $WORK/note.txt from-ada.txt" || { denials; fail "ada cannot write"; }
[ "$(on stat -c %U:%G /mnt/tank/media/from-ada.txt)" = ada:family ] || fail "A file of ada has the wrong owner"
result "Who can write in a share is changed, also for somebody who has it open" yes
guest_answers "The first time"
on 'sha256sum --check /var/tmp/old-disk' || fail "The old disk has changed"
result "A virtual machine from the clone of a snapshot answers, and the old disk is untouched" yes
app_is_back 1

say "Change the memory of a virtual machine"
before="$(in_guest cat /proc/sys/kernel/random/boot_id)"
toml "${config/memory = \"1GiB\"/memory = \"1280MiB\"}"
apply memory
guest_answers "After the change"
[ "$(in_guest cat /proc/sys/kernel/random/boot_id)" != "$before" ] || fail "The virtual machine has not started again"
in_guest 'free -m; journalctl -b -1 -o cat --no-pager | tail -5' | tee "$answers/guest-changed.txt"
grep -q 'Journal stopped' "$answers/guest-changed.txt" || fail "The virtual machine was cut off"
[ "$(in_guest "awk '/MemTotal/ { print int(\$2 / 1024) }' /proc/meminfo")" -gt 1050 ] || fail "The virtual machine has the old memory"
result "More memory for a virtual machine, with a clean stop and start" yes
config="${config/memory = \"1GiB\"/memory = \"1280MiB\"}"

say "Try an address that doesn't work"
toml "$(sed 's|address = "10.0.2.10/24"|address = "10.0.2.77/24"|; s|gateway = "10.0.2.2"|gateway = "10.0.2.99"|' <<< "$config")"
agent apply 10.0.2.99 > "$answers/bad-network.json"
jq -c .failed "$answers/bad-network.json"
[ "$(jq -r '.failed[0].topic' "$answers/bad-network.json")" = network ] || fail "The wrong address was kept"
toml "$config"
nothing_differs "After going back"
guest_answers "After going back"
app_is_back 1
on 'iptables -S DOCKER-USER; nmcli connection show --active; ip -br address' | tee "$answers/network-back.txt"
result "A wrong address goes back by itself, and virtual machines and apps stay reachable" yes

say "Old snapshots go, except those that something needs"
snapshots() { on 'zfs list -H -o name -t snapshot -d 1 tank/media'; }
tend() { sleep 62; agent tend > /dev/null; }
agent tend > /dev/null; first="$(snapshots | tail -1)"; on "zfs clone $first tank/kept"
tend; second="$(snapshots | tail -1)"; on "zfs hold needed $second"
tend; tend
snapshots | tee "$answers/snapshots.txt"
[ "$(snapshots | wc -l)" = 3 ] && snapshots | grep -qx "$first" && snapshots | grep -qx "$second" || fail "The wrong snapshots are left"
result "Snapshots with a clone or a hold stay, and of the others the newest one" yes

say "A virtual machine on the encrypted dataset in place of the other one"
config="${config%%\[\[vm\]\]*}$private_vm"
toml "$config"
apply private
[ "$(on incus list --format csv --columns ns | sort | xargs)" = 'dev,STOPPED private,RUNNING' ] || { on incus list; fail "The wrong virtual machine runs"; }
guest_answers "On the encrypted dataset"

say "Restart: the encrypted dataset has to come back"
vm_reboot 600
on 'zfs get -H -o value keystatus tank/private; incus list; systemctl --failed --no-pager' | tee "$answers/after-restart-before-agent.txt"
agent recover > "$answers/recover.json"; cat "$answers/recover.json"
jq -e '.failed == []' "$answers/recover.json" > /dev/null || fail "After the restart: the agent reported a recovery failure"
nothing_differs "After the restart"
shares_work "After the restart"
guest_answers "After the restart"
[ "$(on incus list --format csv --columns ns | sort | xargs)" = 'dev,STOPPED private,RUNNING' ] || { on incus list; fail "The wrong virtual machine runs"; }
app_is_back 1
result "After a restart: the encrypted dataset is unlocked, with its share and its virtual machine" yes

say "Start without the pool"
on 'incus stop --all --timeout 200; systemctl stop docker docker.socket smb nfs-server; zpool export tank && systemctl reboot' || true
sleep 10; vm_wait 300
agent recover > "$answers/recover-without-pool.json"
agent state | tee "$answers/state-without-pool.json" | jq -c '[.shares, .exports]'
[ "$(jq '[.shares[], .exports[]] | map(select(.problem)) | length' "$answers/state-without-pool.json")" = 3 ] || fail "Nothing says that the pool is missing"
on 'cat /etc/samba/shares.conf /etc/exports.d/snakeden.exports' | tee "$answers/files-without-pool.txt"
if grep -E '/mnt/tank' "$answers/files-without-pool.txt"; then fail "Shares of a missing pool are on"; fi
if smb Media ls; then fail "The share of a missing pool is on"; fi
on 'zpool import -R /mnt -o cachefile=/etc/zfs/zpool.cache tank'
# This is what the agent does by itself every five minutes.
agent repair | tee "$answers/repair.json"
shares_work "After the pool is back"
nothing_differs "After the pool is back"
result "Shares of a missing pool are off, and on again once it is back" yes
on 'systemctl start docker'

say "A power cut"
toml "$config
[ups]
shutdown_after = 20"
# There is no UPS here. This one reads what it says from a file.
on 'mount --bind /usr/sbin/dummy-ups /usr/sbin/usbhid-ups; printf "device.mfr: Test\nups.status: OL\nbattery.charge: 100\nTIMER 5\n" > /etc/ups/auto; chgrp nut /etc/ups/auto; chmod 640 /etc/ups/auto'
apply ups
on 'systemctl status "nut-driver@ups" nut-server nut-monitor --no-pager; upsc ups@localhost' | tee "$answers/ups-on-power.txt" || { denials; on 'journalctl -b --no-pager | grep -iE "nut|ups" | tail -40'; fail "Nobody looks after the UPS"; }
agent state | jq -c .ups | tee "$answers/ups-state.json"
result "NUT runs, and the agent reads" "$(cat "$answers/ups-state.json")"
# The file is there only for the last moments, so systemd looks for it.
on 'systemd-run --quiet --unit file-for-ups --path-property=PathExists=/etc/killpower echo "The file for the UPS was written"'
start=$SECONDS
on 'sed -i "s/ups.status: OL/ups.status: OB/" /etc/ups/auto'
pid="$(sudo cat "$WORK/pid")"
while sudo kill -0 "$pid" 2> /dev/null; do
  [ $((SECONDS - start)) -lt 420 ] || { denials; on 'journalctl -b --no-pager | grep -iE "nut|ups|power" | tail -60'; fail "The machine stays on without power"; }
  sleep 1
done
seconds=$((SECONDS - start))
start_den
on 'journalctl -b -1 -o short-precise --no-pager | grep -E "nut-monitor|upsmon|upssched|file-for-ups|file for the UPS|nutshutdown|Power Off|docker.service|Stopping incus" | tail -40' | tee "$answers/ups-shutdown.txt"
grep -qi 'on battery' "$answers/ups-shutdown.txt" || fail "The machine went off for another reason"
grep -qiE 'automatic power-fail shutdown|forced shutdown' "$answers/ups-shutdown.txt" || fail "NUT did not switch the machine off"
grep -q 'The file for the UPS was written' "$answers/ups-shutdown.txt" || fail "The UPS would not be told to cut the power"
result "On battery, NUT has shut the machine down, and written the file that lets the UPS cut the power" "after $seconds seconds"
denials
vm_stop
