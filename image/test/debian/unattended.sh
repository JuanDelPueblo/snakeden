#!/bin/bash
# Installs Debian with the stick from installer/make-stick.sh, in a virtual machine with a second disk:
#
#   unattended.sh FOLDER     an empty folder with 12 GB of space
#
#   DEBIAN_ISO   the installer, when it's here already
#   FIRST_START  how long the packages and SnakeDen may take, in seconds
set -euo pipefail

top="$(cd "$(dirname "$0")/../../.." && pwd)"
maker=installer/make-stick.sh
work="$(realpath "$1")"; cd "$work"
machine='' port="${SSH_PORT:-2298}"
trap '[ -z "$machine" ] || kill "$machine" 2> /dev/null || true' EXIT
fail() { echo "FAILED: $*" >&2; tail -c 3000 log | tr -d '\033' >&2; exit 1; }
passed() { echo "ok: $*"; }

make_stick() {
  "$top/$maker" --name box --user sam --ssh-key key.pub --password-file password \
    --kernel 'console=tty0 console=ttyS0,115200n8' --include extra ${DEBIAN_ISO:+--debian "$DEBIAN_ISO"} "$@" stick.img
}
# The machine with a wrong stick never has an address. Later, it has the one that the stick says.
guest=10.0.2.77
start() {
  : > log
  qemu-system-x86_64 -name unattended -machine q35,smm=on,accel=kvm -cpu host -smp 4 -m 3072 \
    -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd -drive if=pflash,format=raw,file=vars.fd \
    -drive if=none,id=data,format=raw,file=data.raw -device virtio-blk-pci,drive=data,serial=DATA1 \
    -drive if=none,id=system,format=qcow2,cache=unsafe,discard=unmap,file=system.qcow2 -device virtio-blk-pci,drive=system,serial=SYSTEM1 \
    -device qemu-xhci -drive if=none,id=stick,format=raw,file=stick.img -device usb-storage,drive=stick,removable=on \
    -netdev "user,id=net,hostfwd=tcp:127.0.0.1:$port-$guest:22" -device virtio-net-pci,netdev=net -device virtio-rng-pci \
    -display none -serial file:log &
  machine=$!
}
stop() { kill "$machine"; wait "$machine" 2> /dev/null || true; machine=''; }
# within SECONDS WHAT COMMAND...
within() {
  local end=$((SECONDS + $1)) what="$2"; shift 2
  until "$@" > /dev/null 2>&1; do
    kill -0 "$machine" 2> /dev/null || fail "the machine has ended before: $what"
    [ "$SECONDS" -lt "$end" ] || fail "$what"
    sleep 3
  done
  passed "$what"
}
there() { ssh -i key -p "$port" -o BatchMode=yes -o ConnectTimeout=5 -o LogLevel=ERROR -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null sam@127.0.0.1 "$@"; }
root() { there "echo test-password | sudo -S -p '' bash -c $(printf %q "$1")"; }
check() { local what="$1"; shift; "$@" > /dev/null || fail "$what"; passed "$what"; }

ssh-keygen -q -t ed25519 -N '' -C test -f key
echo test-password > password
mkdir -p extra
printf '#!/bin/bash\n[ -e /root/tried ] || { touch /root/tried; exit 1; }\ndocker info > /dev/null && touch /root/extra-ran\n' > extra/first-start.sh
cp /usr/share/OVMF/OVMF_VARS_4M.fd vars.fd
head -c 64M /dev/urandom > data.raw
qemu-img create -q -f qcow2 system.qcow2 24G
sha256sum data.raw > before

make_stick --disk ANOTHER1
start
within 180 "a wrong serial number ends the installation" grep -aq "exactly one disk with the serial number ANOTHER1" log
stop
make_stick
start
within 180 "two disks without a serial number end the installation" grep -aq "doesn't have exactly one disk" log
stop
check "nothing was erased" sha256sum --check --quiet before
[ "$(qemu-img map --output=json system.qcow2 | grep -c '"data": true')" = 0 ] || fail "the system disk was written to"

make_stick --disk SYSTEM1 --address 10.0.2.77/24 --gateway 10.0.2.2 --dns "10.0.2.3 1.1.1.1"
start
within 1200 "Debian is installed, and lets sam in with the key" there true
within "${FIRST_START:-900}" "the first start is complete" root '[ "$(systemctl is-enabled first-start)" = disabled ]'
check "the system is on Btrfs" root '[ "$(stat -f -c %T /)" = btrfs ]'
check "the data of apps is separate" root 'btrfs subvolume show /var/lib/docker'
check "Docker, Tailscale and SnakeDen are here" root 'docker info && docker compose version && tailscale version && snakeden version'
check "the program of the owner ran until it worked" root '[ -e /root/extra-ran ]'
check "the address is the one from the stick" root 'ip -4 -o address | grep -q " 10.0.2.77/24 " && grep -q "address 10.0.2.77/24" /etc/network/interfaces'
check "the name is right" root '[ "$(hostname)" = box ]'
root 'systemctl poweroff' || true
for _ in $(seq 60); do kill -0 "$machine" 2> /dev/null || break; sleep 1; done
start
within 180 "it starts from its disk with the stick still in it" root '[ -e /root/extra-ran ]'
# The firmware of QEMU opens its settings when a stick that it was told to start gives up.
entry="$(root 'efibootmgr' | sed -n 's/^Boot\([0-9A-F]*\)\* UEFI .*USB.*/\1/p' | head -n 1)"
root "efibootmgr --bootnext $entry && systemctl reboot" || true
within 180 "it starts from its disk when the firmware chooses the stick" root "efibootmgr | grep -x 'BootCurrent: $entry'"
stop
check "the other disk is as it was" sha256sum --check --quiet before
