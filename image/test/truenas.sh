# The real TrueNAS in a virtual machine. Source this file after lib.sh.
# It is installed from its own CD, through the interface that its installer has
# for programs, so everything in it is as TrueNAS ships it.
TN_ISO=https://download.truenas.com/TrueNAS-SCALE-Goldeye/25.10.10/TrueNAS-SCALE-25.10.10.iso
TN_SHA256=d168882edf1ff3485036c769bb28da4f6c21cfbd56e27fb8bf8d19dac580eb68
HERE="$PWD"

# tn_start NAME [QEMU OPTIONS...]: like vm_start, with a BIOS and the web interface on port 8080.
tn_start() {
  local name="$1"; shift
  machine="$name"
  sudo qemu-system-x86_64 -name "$name" -machine q35,accel=kvm -cpu host -smp 4 -m 8192 \
    -netdev user,id=net,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp:127.0.0.1:8080-:80 \
    -device virtio-net-pci,netdev=net -device virtio-rng-pci -display none \
    -serial "file:$WORK/$name.log" -monitor "unix:$WORK/monitor,server,nowait" \
    -pidfile "$WORK/pid" -daemonize "$@"
}

# tn SCRIPT: runs a script as root in TrueNAS. "api METHOD ..." calls its middleware.
tn() {
  { printf '%s\n' 'set -euo pipefail' \
      'api() { midclt call "$@" < /dev/null; }' \
      'job() { midclt call --job --job-print description "$@" < /dev/null; }' "$1"
  } | VM_USER=truenas_admin on sudo bash -s
}

tn_wait() {
  VM_USER=truenas_admin vm_wait 420
  tn 'until [ "$(api system.ready 2>/dev/null)" = True ]; do sleep 1; done'
}

tn_stop() {
  local pid; pid="$(sudo cat "$WORK/pid")"
  VM_USER=truenas_admin on sudo systemctl poweroff || true
  for _ in $(seq 180); do sudo kill -0 "$pid" 2>/dev/null || return 0; sleep 1; done
  echo "TrueNAS does not stop by itself"; sudo kill "$pid"; sleep 2
}

# tn_install FILE: makes a disk with an installed TrueNAS that the key of lib.sh opens.
tn_install() {
  local password; password="$(openssl rand -hex 16)"
  curl -fsS --retry 5 -o "$WORK/truenas.iso" "$TN_ISO"
  echo "$TN_SHA256  $WORK/truenas.iso" | sha256sum --check
  # Sometimes the installer doesn't find the partitions that it has just made.
  for try in 1 2 3; do
    rm -f "$1"; truncate -s 20G "$1"
    tn_start truenas-installer $(disk "$1" system) \
      -drive "if=none,id=cd,media=cdrom,readonly=on,file=$WORK/truenas.iso" -device ide-cd,drive=cd,bootindex=1
    if python3 "$HERE/truenas-call.py" install "$password"; then break; fi
    [ "$try" -lt 3 ] || fail "TrueNAS cannot be installed"
    sudo kill "$(sudo cat "$WORK/pid")"; sleep 3
  done
  # The installer has closed its pool, so nothing is lost by switching it off.
  sudo kill "$(sudo cat "$WORK/pid")"; sleep 3
  rm "$WORK/truenas.iso"
  tn_start truenas-first $(disk "$1" system)
  python3 "$HERE/truenas-call.py" open "$password" "$WORK/key.pub"
  tn_wait
  tn_stop
}
