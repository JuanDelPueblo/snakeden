#!/bin/bash
# A new virtual machine from the image of a system, as somebody adds it in the
# app: its user, its address, its console, a larger disk, and earlier states.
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
      on 'incus list; incus info --show-log web | tail -30; journalctl -b -u incus --no-pager | tail -20; ip -br address; bridge link; ls -lZ /var/lib/snakeden/machine/seeds'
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
size = "6GiB"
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

say "Its console"
agent console web > "$answers/console.json"
grep -q 'login: ' "$answers/console.json" || { cat "$answers/console.json"; fail "The console says nothing"; }
result "Its text console asks who is there" yes

say "An earlier state, and a larger disk"
in_guest 'echo before > note; sync'
agent save web > /dev/null
state="$(agent state | jq -r '.vms[0].states[0].id')"
in_guest 'echo after > note; sync'
toml "$base${web/6GiB/8GiB}"
apply "A larger disk"
guest_answers "With a larger disk"
in_guest 'df -BG --output=size / | tail -1' | tee "$answers/size.txt"
[ "$(tr -dc 0-9 < "$answers/size.txt")" -ge 7 ] || fail "The files have no more room than before"
[ "$(in_guest cat note)" = after ] || fail "A larger disk has lost something"
start=$SECONDS
agent undo web "$state" > /dev/null
result "Going back to an earlier state" "takes $((SECONDS - start)) seconds"
guest_answers "At the earlier state"
[ "$(in_guest cat note)" = before ] || fail "This is not the earlier state"
app_is_back 1

say "Remove it"
toml "$base"
apply "Without the virtual machine"
agent delete web tank/vms/web > /dev/null
[ -z "$(on incus list --format csv)" ] || fail "It is still there"
if on 'zfs list -H -o name -r tank' | grep -q web; then fail "Its disk is still there"; fi
result "It is gone, and its disk too" yes
denials
vm_stop
