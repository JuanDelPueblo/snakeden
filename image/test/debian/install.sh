#!/bin/bash
# Installs Debian with its own installer, in a virtual machine:
#
#   install.sh DISK KEY.pub [QEMU OPTIONS...]
#
# DISK is a file with the disk of the system, which loses its content. It gets Btrfs, one account and an SSH
# server that lets root in with the key. More disks in the options are only there, and stay as they are.
# The network card has to be in the same place later (addr=0x10), because the name of a card comes from that.
#
#   DEBIAN_ISO       the installer, when it's here already
#   DEBIAN_HOSTNAME  the name of the machine
#   DEBIAN_USERNAME  the first account, which gets the number 1000
#   DEBIAN_PROXY     a proxy for the packages
#   DEBIAN_OPTIONS   more for the kernel of the installer, such as log_host=10.0.2.2 log_port=5514
#   DEBIAN_VARS      the file that keeps the settings of the firmware
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
disk="$(realpath "$1")" key="$(cat "$2")"; shift 2
name="${DEBIAN_HOSTNAME:-debian}" user="${DEBIAN_USERNAME:-sam}"
work="$(mktemp -d "$(dirname "$disk")/install-XXXXXX")"
format=raw; [ "${disk##*.}" != qcow2 ] || format=qcow2
server=
finish() { [ -z "$server" ] || kill "$server" 2> /dev/null || true; rm -rf "$work"; }
trap finish EXIT

iso="${DEBIAN_ISO:-}"
if [ -z "$iso" ]; then
  iso="$(dirname "$disk")/debian.iso"
  folder=https://cdimage.debian.org/debian-cd/current/amd64/iso-cd
  sums="$(curl -fsSL --retry 5 "$folder/SHA512SUMS")"
  read -r sum file < <(grep -E ' debian-[0-9.]+-amd64-netinst\.iso$' <<< "$sums")
  [ -f "$iso" ] || curl -fsSL --retry 5 -o "$iso" "$folder/$file"
  echo "$sum  $iso" | sha512sum --check --quiet
fi
xorriso -osirrox on -indev "$iso" -extract /install.amd/vmlinuz "$work/vmlinuz" -extract /install.amd/initrd.gz "$work/initrd.gz" 2> /dev/null
chmod u+w "$work/initrd.gz"

password="$(openssl passwd -6 "$(openssl rand -hex 12)")"
sed -e "s|SSH_KEY|$key|; s|HOSTNAME|$name|; s|USERNAME|$user|; s|PROXY|${DEBIAN_PROXY:-}|; s|PASSWORD|$password|" "$here/preseed.cfg" > "$work/preseed.cfg"
# The installer takes over whatever is in its initrd, so no server has to hand out the answers.
(cd "$work" && echo preseed.cfg | cpio --quiet --create --format=newc | gzip -1 >> initrd.gz)

vars="${DEBIAN_VARS:-$work/vars.fd}"
[ -f "$vars" ] || cp /usr/share/OVMF/OVMF_VARS_4M.fd "$vars"
start=$SECONDS
timeout --foreground 1500 qemu-system-x86_64 -name install -machine q35,smm=on,accel=kvm -cpu host -smp 4 -m 2048 \
  -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd -drive "if=pflash,format=raw,file=$vars" \
  -drive "if=none,id=system,format=$format,cache=unsafe,discard=unmap,file=$disk" -device virtio-blk-pci,drive=system,serial=system \
  -device qemu-xhci -drive "if=none,id=stick,format=raw,readonly=on,file=$iso" -device usb-storage,drive=stick,removable=on \
  -netdev user,id=net -device virtio-net-pci,netdev=net,addr=0x10 -device virtio-rng-pci -display none -no-reboot \
  -serial "file:${DEBIAN_LOG:-$work/log}" -kernel "$work/vmlinuz" -initrd "$work/initrd.gz" \
  -append "auto=true priority=critical console=ttyS0,115200n8 DEBIAN_FRONTEND=text ${DEBIAN_OPTIONS:-} ---" "$@" || {
  tail -c 3000 "${DEBIAN_LOG:-$work/log}"; echo "The installer of Debian doesn't finish" >&2; exit 1; }
echo "Debian installed after $((SECONDS - start)) seconds"
