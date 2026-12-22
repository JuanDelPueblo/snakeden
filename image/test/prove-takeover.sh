#!/bin/bash
# Turns a running Debian machine, as a provider rents them out, into the image.
# Once with UEFI and once with BIOS.
cd "$(dirname "$0")"; . ./lib.sh
answers="$WORK/answers"; mkdir -p "$answers"
image="10.0.2.2:5000/$NAME"
debian=https://cloud.debian.org/images/cloud/trixie/20261217-2695/debian-13-genericcloud-amd64-20261217-2695.qcow2
sum=95353a3ba8480eb3560ccbb6cff82738d9d0fb066cc30fff9ce8d6978468f8cb82d5b935b8f150d3f481f33dba62be6b2236e7a79111e33569762269867a2e42

say "Fetch Debian"
curl -fsSL --retry 5 -o "$WORK/debian.qcow2" "$debian"
echo "$sum  $WORK/debian.qcow2" | sha512sum --check
printf '#cloud-config\ndisable_root: false\nssh_authorized_keys:\n  - %s\n' "$(cat "$WORK/key.pub")" > "$WORK/user-data"
cloud-localds "$WORK/seed.img" "$WORK/user-data"

for firmware in uefi bios; do
  export FIRMWARE="$firmware"
  say "Start Debian with $firmware"
  tag first
  rm -f "$WORK/system.raw"
  qemu-img convert -O raw "$WORK/debian.qcow2" "$WORK/system.raw"; truncate -s 20G "$WORK/system.raw"
  vm_start "takeover-$firmware" $(disk "$WORK/system.raw" system) \
    -drive "if=virtio,format=raw,readonly=on,file=$WORK/seed.img"
  vm_wait
  on 'cloud-init status --wait > /dev/null; cat /etc/os-release | head -1; lsblk -f; df -h /; [ -d /sys/firmware/efi ] && echo UEFI || echo BIOS' | tee "$answers/debian-$firmware.txt"
  on 'echo "from Debian" > /srv/old-file; apt-get update -q; DEBIAN_FRONTEND=noninteractive apt-get install -q -y podman' > /dev/null

  say "Take it over"
  start=$SECONDS
  on podman pull --quiet --tls-verify=false "$image:stable"
  on podman run --rm --privileged --pid=host --security-opt label=type:unconfined_t \
    --volume /dev:/dev --volume /var/lib/containers:/var/lib/containers --volume /:/target \
    "$image:stable" bootc install to-existing-root --acknowledge-destructive --skip-fetch-check \
    --root-ssh-authorized-keys /target/root/.ssh/authorized_keys --target-imgref "$image:stable" 2>&1 |
    tee "$answers/takeover-$firmware.txt"
  # With BIOS, bootc leaves the EFI partition of Debian empty, and the service that
  # updates the bootloader then fails on every start because it misses this folder.
  on mkdir -p /boot/efi/EFI
  on 'df -h /; ls -la / /boot /boot/efi/EFI' || true
  before="$(boot_id)"
  on systemctl reboot || true
  vm_wait_new_boot "$before" 400
  result "Debian with $firmware became the image, download and restart included" "$((SECONDS - start)) seconds"

  say "Look at it"
  on '. /etc/os-release; echo "$PRETTY_NAME"; uname -r; getenforce; lsblk -f; df -h /sysroot /boot; findmnt /sysroot; cat /proc/cmdline
    systemctl --failed; journalctl -b --no-pager -u bootloader-update -u snakeden-hostid; ls -laZ /root/.ssh; ls -la /sysroot; bootc status' | tee "$answers/after-$firmware.txt" || true
  on bootc status --json > "$answers/status-takeover-$firmware.json"
  source="$(jq -r .status.booted.image.image.image "$answers/status-takeover-$firmware.json")"
  [ "$source" = "$image:stable" ] || fail "Updates would come from $source"
  [ "$(on cat /sysroot/srv/old-file)" = "from Debian" ] || fail "The files of Debian are gone"
  result "Files of Debian after the restart ($firmware)" "still there, under /sysroot"

  say "Remove what is left of Debian and restart"
  # bootc install has --cleanup for this, but that only removes packages of RPM.
  on 'df --output=used -BM /sysroot | tail -1' | tee "$answers/used-$firmware.txt"
  on 'unshare --mount bash -c "mount -o remount,rw /sysroot && find /sysroot -xdev -mindepth 1 -maxdepth 1 ! -name boot ! -name ostree ! -name .bootc-aleph.json ! -name lost+found -exec rm -r --one-file-system {} +"'
  on 'df --output=used -BM /sysroot | tail -1; ls -la /sysroot' | tee -a "$answers/used-$firmware.txt"
  result "Used on the disk before and after removing Debian ($firmware)" "$(grep -E '^ *[0-9]+M' "$answers/used-$firmware.txt" | xargs)"

  say "Update it"
  tag second
  printf '[[registry]]\nlocation = "10.0.2.2:5000"\ninsecure = true\n' | on 'cat > /etc/containers/registries.conf.d/50-test.conf'
  old="$(on uname -r)"
  on bootc upgrade --quiet
  vm_reboot; vm_settled
  on 'systemctl --failed; bootc status; journalctl -b --no-pager -u bootloader-update -u snakeden-hostid; ls /sysroot' | tee "$answers/updated-$firmware.txt" || true
  [ "$(on uname -r)" != "$old" ] || fail "The update did not start"
  result "Updated and started with $firmware after Debian was removed" "$old, then $(on uname -r)"
  vm_stop
done
