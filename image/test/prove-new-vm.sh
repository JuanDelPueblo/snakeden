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
guest_user=sam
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


if [ "$TRY" = crash ]; then
  if [ ! -d "$WORK/answers/before-the-crash" ]; then
    echo 'CPU 0/KVM[991]: segfault at 7f ip 00 sp 00 error 4 in qemu-system-x86_64[55d+1]' | sudo tee /dev/kmsg > /dev/null
    sudo kill -9 "$(sudo cat "$WORK/pid")"
  fi
  agent look; result "Crash" "started over"; find "$answers"; vm_stop; exit
fi
# timed NAME CPUS: starts it like that, and says how long it takes until it answers.
timed() {
  toml "$base${web/cpus = 2/cpus = $2}"
  local start=$SECONDS; apply "$1"; local up=$SECONDS
  guest_answers "$1"
  result "$1" "$((up - start)) + $((SECONDS - up)) seconds; $(in_guest 'systemd-analyze 2>&1 | head -1; nproc' | tr '\n' ' ')"
}
lscpu | grep 'Model name'
timed "first, 2 cpus, loud" 2
in_guest 'cat /proc/cmdline; grep -n "terminal\|timeout\|vmlinuz" /boot/grub/grub.cfg'
timed "1 cpu, loud" 1
timed "2 cpus, loud" 2
guest_consoles
in_guest 'sudo sed -i -E "/vmlinuz/ s/ (console=ttyS0|earlyprintk=)[^ ]*//g; /vmlinuz/ s/\$/ quiet/" /boot/grub/grub.cfg; grep vmlinuz /boot/grub/grub.cfg | head -1; sync'
timed "1 cpu, quiet" 1
timed "2 cpus, quiet" 2
in_guest 'sudo sed -i -E "s/^( *)terminal_(input|output).*/\1true/; s/set timeout=[0-9]+/set timeout=0/" /boot/grub/grub.cfg; sync'
timed "1 cpu, quiet with GRUB" 1
timed "2 cpus, quiet with GRUB" 2
denials
vm_stop
