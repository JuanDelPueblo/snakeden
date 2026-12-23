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

look_at_disk() {
  on 'set +e; d=/dev/zvol/tank/vms/web; ls -l $d $d-part1
    echo "direct   $(dd if=$d-part1 bs=1M iflag=direct status=none | sha256sum)"
    echo "buffered $(dd if=$d-part1 bs=1M status=none | sha256sum)"
    mkdir -p /run/look; mount -o ro,noload $d-part1 /run/look && cd /run/look && {
      for f in $(ls var/lib/dpkg/info/linux-image-*.md5sums); do grep -E "vmlinuz" $f | md5sum -c -; done; md5sum boot/vmlinuz* boot/initrd* usr/lib/modules/*/vmlinuz 2>/dev/null
      cd /; umount /run/look; }
    zpool status -v; zpool events | tail -5; dmesg | tail -15' 2>&1 | sed "s/^/LOOK $1: /"
}
lscpu | grep -E 'Model name|Flags' | cut -c1-2000
toml "$base$web"; apply "first"
bad=0; starts=0; until_time=$((SECONDS + 2700)); quiet=no
patience=90
while [ "$SECONDS" -lt "$until_time" ]; do
  starts=$((starts + 1)); start=$SECONDS
  if wait_for "start $starts" "$patience" guest_signs in_guest true; then
    echo "START $starts fine after $((SECONDS - start))"
    if [ $quiet = no ]; then quiet=yes
      in_guest 'sudo sed -i -E "/vmlinuz/ s/ (console=ttyS0|earlyprintk=)[^ ]*//g; /vmlinuz/ s/\$/ quiet/; s/set timeout=[0-9]+/set timeout=0/" /boot/grub/grub.cfg; sudo touch /etc/cloud/cloud-init.disabled; sync'
      look_at_disk before
    fi
    # The kernel is what matters, so nobody waits for a clean end.
    in_guest sync || true
  else
    bad=$((bad + 1)); echo "START $starts BAD"; guest_consoles | tail -25 | cat -v | cut -c1-300; look_at_disk "bad$bad"
  fi
  on 'incus restart web --force' || on 'incus list; incus start web' || true
  sleep 3
done
result "Starts" "$starts, of which $bad did not work, on $(lscpu | sed -n 's/Model name: *//p')"
denials
