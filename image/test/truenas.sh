# The real TrueNAS in a virtual machine. Source this file after lib.sh.
# It is installed from its own CD, through the interface that its installer has
# for programs, so everything in it is as TrueNAS ships it.
TN_ISO="${TN_ISO:-https://download.truenas.com/TrueNAS-SCALE-Goldeye/25.10.10/TrueNAS-SCALE-25.10.10.iso}"
TN_SHA256="${TN_SHA256:-d168882edf1ff3485036c769bb28da4f6c21cfbd56e27fb8bf8d19dac580eb68}"
HERE="$PWD"

# tn_start NAME [QEMU OPTIONS...]: like vm_start, with a BIOS and the web interface on port 8080.
# In the network of lan.sh, it is vm_start.
tn_start() {
  if [ -n "${lan:-}" ]; then vm_start "$@"; return; fi
  local name="$1"; shift
  sudo qemu-system-x86_64 -name "$name" -machine q35,accel=kvm -cpu host -smp 4 -m 8192 \
    -netdev user,id=net,hostfwd=tcp:127.0.0.1:2222-:22,hostfwd=tcp:127.0.0.1:8080-:80 \
    -device virtio-net-pci,netdev=net -device virtio-rng-pci -nodefaults -vga std -display none \
    -serial "file:$WORK/$name.log" -monitor "unix:$WORK/monitor,server,nowait" \
    -pidfile "$WORK/pid" -daemonize "$@"
}

# midclt gives up when TrueNAS is too busy to greet it within ten seconds, which happens after a start. It
# has asked for nothing by then, so asking again is safe. Any other mistake counts.
tn_calls='
  api() { patient call "$@"; }
  job() { patient call --job --job-print description "$@"; }
  patient() {
    local try code says; says="$(mktemp)"
    for try in 1 2 3 4 5 6; do
      code=0; midclt "$@" < /dev/null 2> "$says" || code=$?
      if [ "$code" = 0 ] || ! grep -q "Failed connection handshake" "$says"; then break; fi
      echo "RETRIED: TrueNAS did not greet midclt, try $try: $*" >&2
      if [ "$try" = 1 ]; then { grep some /proc/pressure/{cpu,io,memory}; top -b -n 1 | head -14; } >&2; fi
      sleep 5
    done
    cat "$says" >&2; return "$code"
  }
'
# tn SCRIPT: runs a script as root in TrueNAS. "api METHOD ..." calls its middleware.
tn() {
  { printf '%s\n' 'set -euo pipefail' \
      "$tn_calls" "$1"
  } | VM_USER=truenas_admin on sudo bash -s
}

tn_wait() {
  VM_USER=truenas_admin vm_wait 420
  tn 'until [ "$(api system.ready 2>/dev/null)" = True ]; do sleep 1; done'
}

tn_stop() {
  local pid; pid="$(sudo cat "$WORK/pid${VM_SLOT:-}")"
  VM_USER=truenas_admin on sudo systemctl poweroff || true
  for _ in $(seq 180); do sudo kill -0 "$pid" 2>/dev/null || return 0; sleep 1; done
  echo "TrueNAS does not stop by itself"; sudo kill "$pid"; sleep 2
}

# tn_install FILE [QEMU OPTIONS...]: makes a disk with an installed TrueNAS that the key of lib.sh opens.
# With options, for example for more disks, the file is used as it is and only what is on it goes. The
# password of the owner is in $tn_password.
tn_install() {
  local password try file="$1"; shift
  password="$(openssl rand -hex 16)"; tn_password="$password"
  # One connection can be so slow that this takes half an hour.
  if [ ! -f "$WORK/truenas.iso" ]; then
    [ -x /usr/bin/aria2c ] || sudo apt-get install -q -y --no-install-recommends aria2 > /dev/null
    aria2c --quiet --max-connection-per-server=8 --split=8 --max-tries=5 --dir="$WORK" --out=truenas.iso "$TN_ISO"
  fi
  echo "$TN_SHA256  $WORK/truenas.iso" | sha256sum --check
  # Sometimes the installer doesn't find the partitions that it has just made. Its CD isn't on the AHCI
  # controller: QEMU 10.2 can crash there while the system looks at the drives (ahci_pio_transfer reads a
  # command that a reset of the port has taken away).
  for try in 1 2 3; do
    if [ $# = 0 ]; then truncate -s 0 "$file"; truncate -s 20G "$file"; fi
    tn_start truenas-installer $(disk "$file" system) "$@" \
      -drive "if=none,id=cd,media=cdrom,readonly=on,file=$WORK/truenas.iso" -device virtio-scsi-pci -device scsi-cd,drive=cd,bootindex=1
    if MACHINE="$(sudo cat "$WORK/pid${VM_SLOT:-}")" python3 "$HERE/truenas-call.py" install "$password"; then break; fi
    echo "RETRIED: installing TrueNAS, try $try has failed"; free -m; sudo dmesg | tail -15; sudo tail -c 1500 "$WORK/truenas-installer.log"
    [ "$try" -lt 3 ] || fail "TrueNAS cannot be installed"
    # The machine itself can be gone too.
    sudo kill "$(sudo cat "$WORK/pid${VM_SLOT:-}")" || true; sleep 3
  done
  # The installer has closed its pool, so nothing is lost by switching it off.
  sudo kill "$(sudo cat "$WORK/pid${VM_SLOT:-}")"; sleep 3
  tn_start truenas-first $(disk "$file" system) "$@"
  python3 "$HERE/truenas-call.py" open "$password" "$WORK/key.pub"
  tn_wait
  tn_stop
}
