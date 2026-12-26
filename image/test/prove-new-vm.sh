#!/bin/bash
# A new virtual machine from the image of a system, as somebody adds it in the
# app: its user, its address, its console, a larger disk, and snapshots.
cd "$(dirname "$0")"; . ./lib.sh; . ./app.sh; . ./lan.sh; . ./agent.sh
answers="$WORK/answers"; mkdir -p "$answers"
make_agent
lan_start
tag second
install_disk second "$WORK/system.raw"
truncate -s 32G "$WORK/one.raw" "$WORK/two.raw"
export VM_MEMORY=9216
# shellcheck disable=SC2086
vm_start den $system $data
vm_wait
allow_test_registry
make_pool_and_app
put_agent
on 'touch /root/config/secrets.env'

toml() { on 'cat > /root/config/machine.toml' <<< "$1"; }
# apply NAME: makes the changes, and nothing may be left or have failed.
apply() {
  local made
  made="$(agent apply)"
  [ "$(jq -c .failed <<< "$made")" = '[]' ] || { echo "$made"; denials; on 'journalctl -b -u incus --no-pager | tail -20'; fail "$1: not everything worked"; }
  [ "$(agent look | jq -c '[.changes, .problems]')" = '[[],[]]' ] || { denials; fail "$1: something still differs"; }
}
in_guest() { VM_HOST="$guest" VM_USER=sam on "$@"; }
# Three machines deep, each letter on the serial console takes long.
guest_answers() {
  local limit=$((SECONDS + 1500))
  until in_guest true 2> /dev/null; do
    [ "$SECONDS" -lt "$limit" ] || {
      on 'incus list; incus info --show-log web | tail -30; journalctl -b -u incus --no-pager | tail -20; ip -br address; bridge link; ls -lZ /var/lib/snakeden/machine/seeds
        echo The console:; incus console web --show-log | tail -c 4000' || true
      denials; fail "$1: the virtual machine does not answer"; }
    sleep 2
  done
}
base='ports = ["22/tcp"]
pools = ["tank"]

[network]
address = "10.0.2.10/24"
gateway = "10.0.2.2"
dns = ["8.8.8.8"]
bridge = "br0"
'
web='
[[vm]]
name = "web"
cpus = 2
memory = "2GiB"
disk = "tank/vms/web"
size = "6GB"
image = "debian-13"
login = "sam"
ssh_keys = ["'"$(cat "$WORK/key.pub")"'"]
mac = "'"$guest_mac"'"
'

say "Add a virtual machine with Debian"
toml "$base$web"
start=$SECONDS
apply "A new virtual machine"
made=$((SECONDS - start))
guest_answers "The first start"
result "A virtual machine from the image of Debian" "made after $made seconds, and its user can sign in after $((SECONDS - start))"
[ "$(in_guest sudo hostname)" = web ] || fail "It has another name, or its user has no rights"
[ "$(on getenforce)" = Enforcing ] || fail "SELinux is not on"
denials
limit=$((SECONDS + 300))
until address="$(agent state | jq -r '.vms[0].address // empty')"; [ -n "$address" ]; do
  [ "$SECONDS" -lt "$limit" ] || { on 'ip neighbour; incus query /1.0/instances/web/state'; fail "Nobody knows its address"; }
  sleep 5
done
[ "$address" = "$guest" ] || fail "It has the address $guest and not $address"
result "The agent knows its address without a program in it" yes
card="$(agent state | jq -c '.vms[0].network.cards[0]')"
[ "$(jq -r .mac <<< "$card")" = "$guest_mac" ] && [ "$(in_guest 'cat /sys/class/net/e*/address')" = "$guest_mac" ] || fail "The network card is $card"
[ "$(jq -r '.addresses[0], .network, .isHome, .isUp' <<< "$card" | xargs)" = "$guest br0 true true" ] || fail "The network card is $card"
result "Its network card, address and bridge are what the machine and the VM say" "$card"

say "Its console"
agent console web > "$answers/console.json"
grep -q 'login: ' "$answers/console.json" || { cat "$answers/console.json"; fail "The console says nothing"; }
result "Its text console asks who is there" yes
# From here on, its kernel is quiet. Each letter on the serial console stops all three machines for a moment. With
# them, a start took about twice as long on the computers of GitHub.
in_guest 'sudo sed -i -E "/vmlinuz/ s/ (console=ttyS0|earlyprintk=)[^ ]*//g; /vmlinuz/ s/\$/ quiet/; s/set timeout=[0-9]+/set timeout=0/" /boot/grub/grub.cfg; sync'
if in_guest 'grep -E "vmlinuz.*ttyS0" /boot/grub/grub.cfg'; then fail "The guest still writes to the serial console"; fi

say "A snapshot, and a larger disk"
in_guest 'timeout 300 cloud-init status --wait' || fail "Debian did not finish its first boot cleanly"
in_guest 'echo before > note; sync'
agent save web > /dev/null
state="$(agent state | jq -r '.vms[0].states[0].id')"
in_guest 'echo after > note; sync'
toml "$base${web/6GB/8GB}"
apply "A larger disk"
guest_answers "With a larger disk"
in_guest 'df -BG --output=size / | tail -1' | tee "$answers/size.txt"
[ "$(tr -dc 0-9 < "$answers/size.txt")" -ge 7 ] || fail "The files have no more room than before"
[ "$(in_guest cat note)" = after ] || fail "A larger disk has lost something"
start=$SECONDS
agent undo web "$state" > /dev/null
result "Going back to a snapshot" "takes $((SECONDS - start)) seconds"
guest_answers "At the snapshot"
[ "$(in_guest cat note)" = before ] || fail "This is not the snapshot"
in_guest 'timeout 300 cloud-init status --wait' || fail "Debian did not finish starting after the restore"
app_is_back 1

say "How busy the machine is"
image="$(on docker inspect --format '{{.Config.Image}}' notes-db-1)"
check_load() {
  local boot
  boot="$(in_guest cat /proc/sys/kernel/random/boot_id)" || fail "$1: the guest stopped answering"
  [ "$boot" = "$load_boot" ] || fail "$1: the guest restarted during measurement ($load_boot to $boot)"
  in_guest 'systemctl is-active --quiet vm-load &&
    pid=$(systemctl show -p MainPID --value vm-load) &&
    test "$(sudo stat -c %s "/proc/$pid/root/dev/shm/x")" = 300000000' || {
    in_guest 'sudo journalctl -b -u vm-load --no-pager | tail -20' || true
    fail "$1: the guest lost its CPU or memory load"
  }
}
# usage NAME: what the agent says, next to what the system says about the same 20 seconds.
usage() {
  on 'nohup sh -c "vmstat 20 2 | tail -1 > /run/vmstat & top -b -d 20 -n 2 -p $(pgrep -x qemu-kvm) | tail -1 > /run/top" > /dev/null 2>&1 &'
  agent usage > "$answers/usage-$1.json"
  on 'sleep 22; set -x; cat /run/vmstat /run/top; free -b; docker stats --no-stream; grep -E "^(size|c_min|c_max|dnode_size|dbuf_size|bonus_size|scatter_data_size) " /proc/spl/kstat/zfs/arcstats /proc/spl/kstat/zfs/abdstats | cut -d: -f2
    grep -E "^Pss_(Anon|Shmem)" "/proc/$(pgrep -x qemu-kvm)/smaps_rollup"' > "$answers/system-$1.txt" 2>&1
  on 'grep -E "^(MemTotal|MemAvailable|SReclaimable|SUnreclaim)" /proc/meminfo' >> "$answers/system-$1.txt"
  jq -c . "$answers/usage-$1.json"; cat "$answers/system-$1.txt"
  if [ "$1" != idle ]; then check_load "$1"; fi
}
# number NAME FILTER: from what the agent has said.
number() { jq -r "$2" "$answers/usage-$1.json"; }
# within WHAT NUMBER LEAST MOST
within() {
  awk -v n="$2" -v a="$3" -v b="$4" 'BEGIN { exit !(n != "" && n != "null" && n >= a && n <= b) }' || fail "$1 is $2, and not between $3 and $4"
}
# Startup jobs can also begin after the first idle reading. Only the independent
# measurement can tell us to wait. Never retry a low load or a bad agent reading.
settled_usage() {
  local limit=$((SECONDS + 360)) measured
  while :; do
    usage "$1"
    measured="$(awk '$NF == "qemu-kvm" && $9 ~ /^[0-9.]+$/ {print $9 / 100}' "$answers/system-$1.txt")"
    [ -n "$measured" ] || fail "Missing CPU measurement for qemu-kvm in top"
    if awk -v n="$measured" -v max="$2" 'BEGIN { exit !(n <= max) }'; then return; fi
    echo "$1: top measured $measured cores. Checking for other work in the guest."
    in_guest 'top -b -d 2 -n 2 -o %CPU | awk "/^top -/ { sample++ } sample == 2 && ++n <= 15"'
    [ "$SECONDS" -lt "$limit" ] || fail "$1: the virtual machine still uses $measured cores"
  done
}
settled_usage idle 0.5
within "What the idle virtual machine keeps busy" "$(number idle '.vms[0].cores')" 0 0.5
# A container with one full thread, 300 MB of memory, and 200 MB of files that Linux only keeps for the
# next time. The same in the virtual machine, whose files are inside its memory anyway.
on "docker run --detach --name busy --label com.docker.compose.project=busy --shm-size 400m --entrypoint sh $image \
  -c 'head -c 300000000 /dev/zero > /dev/shm/x; head -c 200000000 /dev/zero > /tmp/x; while :; do :; done'"
# Run the load outside the SSH session. A private /dev/shm prevents logout
# from clearing the file and releases the memory when the service stops.
load_boot="$(in_guest cat /proc/sys/kernel/random/boot_id)"
in_guest 'sudo systemd-run --quiet --unit=vm-load --uid=sam -p RuntimeMaxSec=30min \
  -p TemporaryFileSystem=/dev/shm:size=400M,mode=1777 \
  sh -ec "head -c 300000000 /dev/zero > /dev/shm/x; while :; do :; done"'
sleep 10
settled_usage busy 1.4
app="$(number busy '.apps[] | select(.app == "busy")')"
within "What the container keeps busy" "$(jq .cores <<< "$app")" 0.85 1.05
within "The memory of the container" "$(jq .memoryBytes <<< "$app")" 300000000 330000000
within "What the virtual machine keeps busy" "$(number busy '.vms[0].cores')" 0.85 1.4
within "What top says about it" "$(on cat /run/top | awk '{ print $9 / 100 }')" 0.85 1.4
shown="$(awk '/^Pss_/ { sum += $2 * 1024 } END { printf "%d", sum }' "$answers/system-busy.txt")"
within "The memory of the virtual machine" "$(number busy '.vms[0].memoryBytes')" "$((shown - 50000000))" "$((shown + 50000000))"
within "The memory of the virtual machine" "$shown" 300000000 2300000000
# vmstat: 15 idle, 16 waiting, 17 taken by others. The rest is work, also what it names on its own for virtual machines.
within "What the machine keeps busy" "$(number busy .machine.cores)" $(on cat /run/vmstat | awk -v t="$(number busy .machine.threads)" '{ busy = t * (100 - $15 - $16 - $17) / 100; print busy - 0.3, busy + 0.3 }')
[ "$(number busy .machine.threads)" = "$(on nproc)" ] || fail "The machine has another number of threads"
result "One full thread in a container and in a virtual machine" "$(jq .cores <<< "$app") and $(number busy '.vms[0].cores') of the $(number busy .machine.cores) that are busy"
result "300 MB in a container, and a virtual machine of 2 GiB" "$(jq .memoryBytes <<< "$app") and $(number busy '.vms[0].memoryBytes') bytes"
# Linux counts the cache of ZFS as used, and the agent doesn't. So it says the same with a large one and a small one.
cache() { awk '$1 == "size" { print $3 }' "$answers/system-$1.txt"; }
used_by_linux() { awk '/^Mem:/ { print $2 - $7 }' "$answers/system-$1.txt"; }
on 'head -c 2500M /dev/urandom > /mnt/tank/notes/large; sync; cat /mnt/tank/notes/large > /dev/null'
usage large
on 'echo 400000000 > /sys/module/zfs/parameters/zfs_arc_max; echo 2 > /proc/sys/vm/drop_caches
  for _ in $(seq 60); do [ "$(awk "\$1 == \"size\" { print \$3 }" /proc/spl/kstat/zfs/arcstats)" -gt 600000000 ] || break; sleep 2; done'
usage small
fallen="$(($(cache large) - $(cache small)))"
within "What the cache of ZFS has given back" "$fallen" 500000000 9000000000
within "What Linux counts less" "$(($(used_by_linux large) - $(used_by_linux small)))" "$((fallen / 2))" 9000000000
large="$(number large .machine.memory.usedBytes)" small="$(number small .machine.memory.usedBytes)"
# Rather a little too much than too little.
within "What the agent counts less" "$((large - small))" -150000000 400000000
within "All parts together" "$(jq '[.apps[], .vms[]] | map(.memoryBytes) | add' "$answers/usage-small.json")" 1 "$small"
result "The machine uses $((small / 1000000)) MB" "and $((large / 1000000)) MB while the cache of ZFS is $((fallen / 1000000)) MB larger"
on /usr/libexec/snakeden/limit-zfs-memory
# What ZFS knows about very many small files is in its cache too, in lists that Linux may count as free by itself.
on 'echo 1500000000 > /sys/module/zfs/parameters/zfs_arc_dnode_limit; mkdir /mnt/tank/notes/many; cd /mnt/tank/notes/many
  for folder in $(seq 100); do mkdir "$folder"; (cd "$folder"; seq 4000 | split -l 1 -a 3 -); done; sync'
usage many
in_guest 'sudo systemctl stop vm-load'
result "The guest kept its load through all four measurements without restarting" yes
known="$(awk '$1 == "dnode_size" { print $3 }' "$answers/system-many.txt")"
within "What ZFS knows about the small files" "$known" 250000000 1500000000
many="$(number many .machine.memory.usedBytes)"
# Never too little, and at worst what Linux says itself.
within "What the agent counts more" "$((many - small))" -100000000 "$(($(used_by_linux many) - $(used_by_linux small) + 50000000))"
result "With 400,000 small files, of which ZFS holds $((known / 1000000)) MB" "the machine uses $((many / 1000000)) MB, and $(($(used_by_linux many) / 1000000)) MB for Linux"
on 'docker rm --force busy; rm -r /mnt/tank/notes/large /mnt/tank/notes/many; echo 0 > /sys/module/zfs/parameters/zfs_arc_dnode_limit'

say "Remove it"
toml "$base"
apply "Without the virtual machine"
agent delete web tank/vms/web > /dev/null
[ -z "$(on incus list --format csv)" ] || fail "It is still there"
if on 'zfs list -H -o name -r tank' | grep -q web; then fail "Its disk is still there"; fi
result "It is gone, and its disk too" yes
denials
vm_stop
