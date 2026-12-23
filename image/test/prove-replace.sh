#!/bin/bash
# Puts SnakeDen in place of a running Debian, as a provider rents it out: nobody
# sees the screen, and the disk is the one that Debian runs from.
# Once with UEFI and an address from DHCP, once with BIOS and a fixed one.
cd "$(dirname "$0")"; . ./lib.sh; . ./lan.sh
answers="$WORK/answers"; mkdir -p "$answers"
image="10.0.2.2:5000/$NAME"
debian=https://cloud.debian.org/images/cloud/trixie/20261217-2695/debian-13-genericcloud-amd64-20261217-2695.qcow2
sum=95353a3ba8480eb3560ccbb6cff82738d9d0fb066cc30fff9ce8d6978468f8cb82d5b935b8f150d3f481f33dba62be6b2236e7a79111e33569762269867a2e42
insecure='[[registry]]\nlocation = "10.0.2.2:5000"\ninsecure = true\n'

say "Fetch Debian"
curl -fsSL --retry 5 -o "$WORK/debian.qcow2" "$debian"
echo "$sum  $WORK/debian.qcow2" | sha512sum --check
lan_start
# As small as many rented machines.
export VM_MEMORY=4096

for firmware in uefi bios; do
  export FIRMWARE="$firmware"
  say "Start Debian with $firmware"
  tag first
  # The address of the second machine isn't one that DHCP gives.
  network=''
  if [ "$firmware" = bios ]; then
    VM_HOST=10.0.2.50
    printf 'version: 2\nethernets:\n  card:\n    match: { macaddress: "%s" }\n    addresses: [ 10.0.2.50/24 ]\n    routes: [ { to: 0.0.0.0/0, via: 10.0.2.2 } ]\n    nameservers: { addresses: [ 8.8.8.8 ] }\n' "$den_mac" > "$WORK/network"
    network="--network-config=$WORK/network"
  fi
  printf '#cloud-config\nhostname: rented\ndisable_root: false\nssh_authorized_keys:\n  - %s\n' "$(cat "$WORK/key.pub")" > "$WORK/user-data"
  cloud-localds $network "$WORK/seed.img" "$WORK/user-data"
  rm -f "$WORK/system.raw"
  qemu-img convert -O raw "$WORK/debian.qcow2" "$WORK/system.raw"; truncate -s 24G "$WORK/system.raw"
  vm_start "replace-$firmware" $(disk "$WORK/system.raw" system) \
    -drive "if=virtio,format=raw,readonly=on,file=$WORK/seed.img"
  vm_wait
  on 'cloud-init status --wait > /dev/null; cat /etc/os-release | head -1; lsblk -f; df -h /; free -m; ip address; ip route; [ -d /sys/firmware/efi ] && echo UEFI || echo BIOS' | tee "$answers/debian-$firmware.txt"
  key="$(on cat /etc/ssh/ssh_host_ed25519_key.pub)"

  say "Replace it"
  start=$SECONDS
  on 'apt-get update -q; DEBIAN_FRONTEND=noninteractive apt-get install -q -y podman' > /dev/null
  printf "$insecure" | on 'mkdir -p /etc/containers/registries.conf.d; cat > /etc/containers/registries.conf.d/50-test.conf'
  before="$(boot_id)"
  on podman run --rm --privileged --pid=host --network=host --volume /:/host --volume /run:/host/run "$image:stable" \
    /usr/libexec/snakeden/replace-linux --disk /dev/disk/by-id/virtio-system --from "$image:stable" \
    --karg console=tty0 --karg console=ttyS0,115200n8 2>&1 | tee "$answers/replace-$firmware.txt"
  # On the way, the small system in memory answers with the same kernel.
  limit=$((SECONDS + 700))
  until now="$(boot_id)"; [ -n "$now" ] && [ "$now" != "$before" ]; do
    [ "$SECONDS" -lt "$limit" ] || { sudo tail -c 6000 "$WORK/replace-$firmware.log"; fail "SnakeDen does not come"; }
    on 'journalctl -b -u snakeden-replace --no-pager -o cat | tail -60; findmnt; free -m' > "$answers/in-memory-$firmware.new" 2> /dev/null && mv "$answers/in-memory-$firmware.new" "$answers/in-memory-$firmware.txt"
    sleep 5
  done
  result "Debian with $firmware replaced, download and restart included" "$((SECONDS - start)) seconds"

  say "Look at it"
  on '. /etc/os-release; echo "$PRETTY_NAME"; uname -r; hostname; getenforce; lsblk -f; ip address; nmcli connection; findmnt --real; cat /proc/cmdline
    systemctl --failed; journalctl -b --no-pager -u bootloader-update -u snakeden-hostid; bootc status' | tee "$answers/after-$firmware.txt" || true
  grep -q '^SnakeDen' "$answers/after-$firmware.txt" || fail "This is another system"
  [ "$(on hostname)" = rented ] || fail "The machine has lost its name"
  [ "$(on findmnt -n -o FSTYPE /var/lib/snakeden)" = btrfs ] || fail "The disk is not as it should be"
  [ "$(on getenforce)" = Enforcing ] || fail "SELinux is not on"
  result "The machine answers at the same address, with its name ($firmware)" "$VM_HOST"
  vm_reboot

  say "Update it"
  tag second
  printf "$insecure" | on 'cat > /etc/containers/registries.conf.d/50-test.conf'
  old="$(on uname -r)"
  on bootc upgrade --quiet
  vm_reboot; vm_settled
  [ "$(on uname -r)" != "$old" ] || fail "The update did not start"
  result "Updated and started with $firmware" "$old, then $(on uname -r)"
  vm_stop
done
