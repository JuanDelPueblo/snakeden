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

. "$(dirname "${BASH_SOURCE[0]}")/patience.sh"

# tag VERSION: what the machines get when they ask for "stable".
tag() { skopeo copy --quiet --src-tls-verify=false --dest-tls-verify=false "docker://$REGISTRY/$NAME:$1" "docker://$REGISTRY/$NAME:stable"; }

# install_disk VERSION FILE [OPTIONS...]: puts the image on a disk. Without
# options the disk is new and empty.
install_disk() {
  local version="$1" file="$2" loop done=0; shift 2
  if [ $# = 0 ]; then
    rm -f "$file"; truncate -s 24G "$file"
    set -- --key /key.pub --name den
  fi
  sudo podman pull --quiet --tls-verify=false "$REGISTRY/$NAME:$version"
  loop="$(sudo losetup --find --show --partscan "$file")"
  sudo podman run --rm --privileged --pid=host --security-opt label=type:unconfined_t \
    --volume /dev:/dev --volume /var/lib/containers:/var/lib/containers --volume "$WORK/key.pub:/key.pub:ro" \
    "$REGISTRY/$NAME:$version" /usr/libexec/snakeden/install --disk "$loop" "$@" --from "10.0.2.2:5000/$NAME:stable" \
    --karg console=tty0 --karg console=ttyS0,115200n8 || done=$?
  sudo losetup --detach "$loop"
  return "$done"
}

# vm_start NAME [QEMU OPTIONS...]: one machine at a time, with SSH on port 2222,
# or in the network of lan.sh. Its console goes to $WORK/NAME.log. It has UEFI, or BIOS with FIRMWARE=bios.
vm_start() {
  local name="$1" uefi net; shift
  machine="$name"
  net=("${lan[@]:-}")
  if [ -z "${net[0]}" ]; then
    net=(-netdev user,id=net,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp:127.0.0.1:5432-:5432 -device virtio-net-pci,netdev=net)
  fi
  uefi=(-drive "if=pflash,format=raw,readonly=on,file=${OVMF_CODE:-/usr/share/OVMF/OVMF_CODE_4M.fd}"
    -drive "if=pflash,format=raw,file=$WORK/$name.vars")
  if [ "${FIRMWARE:-uefi}" = bios ]; then uefi=(); fi
  [ -f "$WORK/$name.vars" ] || cp "${OVMF_VARS:-/usr/share/OVMF/OVMF_VARS_4M.fd}" "$WORK/$name.vars"
  sudo qemu-system-x86_64 -name "$name" -machine q35,smm=on,accel=kvm -cpu host -smp 4 -m "${VM_MEMORY:-6144}" "${uefi[@]}" "${net[@]}" \
    -device virtio-rng-pci -display none -serial "file:$WORK/$name.log" \
    -monitor "unix:$WORK/monitor,server,nowait" -pidfile "$WORK/pid" -daemonize "$@"
}
# disk FILE [SERIAL]: options for a disk that a machine sees as /dev/disk/by-id/virtio-SERIAL. What it saves
# stays in the memory of this computer for a while, which makes ZFS faster. Killing QEMU doesn't lose that.
disk() { printf -- '-drive if=none,id=%s,format=raw,cache=unsafe,file=%s -device virtio-blk-pci,drive=%s,serial=%s' "$2" "$1" "$2" "$2"; }

on() { ssh -i "$WORK/key" -p "${VM_PORT:-2222}" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=3 -o ServerAliveInterval=5 "${VM_USER:-root}@${VM_HOST:-127.0.0.1}" "$@"; }
# denials: what SELinux has refused since the start. It goes into the answers.
denials() {
  on '{ journalctl -b --no-pager -o cat; cat /var/log/audit/audit.log 2> /dev/null; } | grep -aE "avc: +denied" | sed -E "s/.*avc: +denied/denied/; s/(pid|ino|dev|name|comm|path)=[^ ]*/\1/g" | sort | uniq -c | sort -rn | head -40
    { journalctl -b --no-pager -o cat; cat /var/log/audit/audit.log 2> /dev/null; } | grep -aE "avc: +denied" | head -20' | tee -a "$answers/denials.txt" || true
}
# booted: the version that runs. Two versions can have the same kernel.
booted() { on bootc status --json | jq -r .status.booted.image.imageDigest; }
boot_id() { on cat /proc/sys/kernel/random/boot_id 2>/dev/null || true; }
# vm_wait [SECONDS]: waits until SSH answers, and gives up when the console says nothing new for so long.
vm_wait() {
  wait_for "The machine" "${1:-240}" console_signs on true || { sudo tail -n 60 "$WORK"/*.log; fail "The machine does not answer"; }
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
has_new_boot() { local now; now="$(boot_id)"; [ -n "$now" ] && [ "$now" != "$1" ]; }
# vm_wait_new_boot BOOT_ID SECONDS: the same after a restart.
vm_wait_new_boot() {
  wait_for "The restart" "$2" console_signs has_new_boot "$1" || { sudo tail -n 60 "$WORK"/*.log; fail "The machine does not come back"; }
}
vm_stop() {
  on systemctl poweroff 2>/dev/null || true
  local pid; pid="$(sudo cat "$WORK/pid" 2>/dev/null || true)"
  for _ in $(seq 90); do [ -n "$pid" ] && sudo kill -0 "$pid" 2>/dev/null || return 0; sleep 1; done
  sudo kill "$pid"
}
