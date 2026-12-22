# Virtual machines for the proofs. Source this file; it needs QEMU with KVM,
# OVMF, podman and a registry with the images on port 5000 of this computer,
# which the machines reach as 10.0.2.2:5000.
set -euo pipefail

# Not in /tmp: "bootc install" hides that from the disk that it writes to.
export WORK="${WORK:-$HOME/snakeden-os}"
export REGISTRY=localhost:5000
export NAME=snakeden-os
mkdir -p "$WORK"
[ -f "$WORK/key" ] || ssh-keygen -q -t ed25519 -N '' -C test -f "$WORK/key"

say() { printf '\n=== %s\n' "$*"; }
fail() { printf '\nFAILED: %s\n' "$*" >&2; exit 1; }
# result NAME VALUE: a number or an outcome for the summary of the run.
result() {
  printf 'RESULT %s: %s\n' "$1" "$2"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then printf -- '- %s: %s\n' "$1" "$2" >> "$GITHUB_STEP_SUMMARY"; fi
}

# tag VERSION: what the machines get when they ask for "stable".
tag() { skopeo copy --quiet --src-tls-verify=false --dest-tls-verify=false "docker://$REGISTRY/$NAME:$1" "docker://$REGISTRY/$NAME:stable"; }

# install_disk VERSION FILE: puts the image on a new, empty disk.
install_disk() {
  rm -f "$2"; truncate -s 20G "$2"
  sudo podman pull --quiet --tls-verify=false "$REGISTRY/$NAME:$1"
  sudo podman run --rm --privileged --pid=host --security-opt label=type:unconfined_t \
    --volume /dev:/dev --volume /var/lib/containers:/var/lib/containers --volume "$(dirname "$2"):/disks" --volume "$WORK/key.pub:/key.pub:ro" \
    "$REGISTRY/$NAME:$1" bootc install to-disk --via-loopback --generic-image --skip-fetch-check \
    --karg console=tty0 --karg console=ttyS0,115200n8 --root-ssh-authorized-keys /key.pub --target-imgref "10.0.2.2:5000/$NAME:stable" "/disks/$(basename "$2")"
}

# vm_start NAME [QEMU OPTIONS...]: one machine at a time, with SSH on port 2222.
# Its console goes to $WORK/NAME.log. It has UEFI, or BIOS with FIRMWARE=bios.
vm_start() {
  local name="$1" uefi; shift
  uefi=(-drive "if=pflash,format=raw,readonly=on,file=${OVMF_CODE:-/usr/share/OVMF/OVMF_CODE_4M.fd}"
    -drive "if=pflash,format=raw,file=$WORK/$name.vars")
  if [ "${FIRMWARE:-uefi}" = bios ]; then uefi=(); fi
  [ -f "$WORK/$name.vars" ] || cp "${OVMF_VARS:-/usr/share/OVMF/OVMF_VARS_4M.fd}" "$WORK/$name.vars"
  sudo qemu-system-x86_64 -name "$name" -machine q35,smm=on,accel=kvm -cpu host -smp 4 -m 6144 "${uefi[@]}" \
    -netdev user,id=net,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp:127.0.0.1:5432-:5432 -device virtio-net-pci,netdev=net \
    -device virtio-rng-pci -display none -serial "file:$WORK/$name.log" \
    -monitor "unix:$WORK/monitor,server,nowait" -pidfile "$WORK/pid" -daemonize "$@"
}
# disk FILE [SERIAL]: options for a disk that a machine sees as /dev/disk/by-id/virtio-SERIAL.
disk() { printf -- '-drive if=none,id=%s,format=raw,cache=writeback,file=%s -device virtio-blk-pci,drive=%s,serial=%s' "$2" "$1" "$2" "$2"; }

on() { ssh -i "$WORK/key" -p 2222 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=3 -o ServerAliveInterval=5 "${VM_USER:-root}@127.0.0.1" "$@"; }
boot_id() { on cat /proc/sys/kernel/random/boot_id 2>/dev/null || true; }
vm_wait() {
  local limit=$((SECONDS + ${1:-240}))
  until on true 2>/dev/null; do
    [ "$SECONDS" -lt "$limit" ] || { sudo tail -n 60 "$WORK"/*.log; fail "The machine does not answer"; }
    sleep 1
  done
}
# vm_reboot [SECONDS]: restarts and waits for SSH. Prints how long it took.
vm_reboot() {
  local before start=$SECONDS; before="$(boot_id)"
  on systemctl reboot || true
  vm_wait_new_boot "$before" "${1:-300}"
  if [ $((SECONDS - start)) -gt 60 ]; then
    echo "A slow restart. The end of the last run and the start of this one:" >&2
    on 'journalctl -b -1 -o short-precise --no-pager | tail -60; systemd-analyze; systemd-analyze blame --no-pager | head' >&2 || true
  fi
  echo "back after $((SECONDS - start)) seconds"
}
# A new version may be reachable for a moment and then go back. This waits until
# greenboot is content with whatever runs.
vm_settled() {
  local limit=$((SECONDS + 240))
  until on systemctl is-active --quiet greenboot-healthcheck.service 2>/dev/null; do
    [ "$SECONDS" -lt "$limit" ] || { on journalctl -b -u greenboot-healthcheck --no-pager; fail "greenboot is not content"; }
    sleep 1
  done
}
vm_wait_new_boot() {
  local limit=$((SECONDS + $2)) now
  while :; do
    now="$(boot_id)"
    if [ -n "$now" ] && [ "$now" != "$1" ]; then return; fi
    [ "$SECONDS" -lt "$limit" ] || { sudo tail -n 60 "$WORK"/*.log; fail "The machine does not come back"; }
    sleep 1
  done
}
vm_stop() {
  on systemctl poweroff 2>/dev/null || true
  local pid; pid="$(sudo cat "$WORK/pid" 2>/dev/null || true)"
  for _ in $(seq 90); do [ -n "$pid" ] && sudo kill -0 "$pid" 2>/dev/null || return 0; sleep 1; done
  sudo kill "$pid"
}
