#!/bin/bash
# For now only: what makes the firmware wait for the stick?
cd "$(dirname "$0")"; . ./lib.sh
trap 'echo "stopped in line $LINENO: $BASH_COMMAND"' ERR; set -E
iso="$(realpath ../../artifacts/iso/snakeden-os.iso)"
truncate -s 8M "$WORK/answers.img"; mkfs.vfat -n ANSWERS "$WORK/answers.img" > /dev/null
truncate -s 20G "$WORK/boot.raw"
lan=(-nic none); export VM_MEMORY=4096
answers=(-drive "if=none,id=answers,format=raw,file=$WORK/answers.img")
stick=(-drive "if=none,id=iso,format=raw,readonly=on,cache=none,file=$iso")
declare -A n
one() {
  local name="$1" pid i verdict=stalls; shift
  cp /usr/share/OVMF/OVMF_VARS_4M.fd "$WORK/t.vars"
  VM_VARS=t vm_start t -nodefaults -vga std $(disk "$WORK/boot.raw" system) "${stick[@]}" "$@" -msg timestamp=on -trace "enable=usb_msd*" -trace "enable=scsi_disk*" -trace "enable=scsi_req*" -D "$WORK/t.trace"
  for i in $(seq 45); do
    if sudo grep -qa 'Install SnakeDen' "$WORK/t.log"; then verdict=starts; break; fi
    if sudo grep -qaE 'returned|failed to|Shell' "$WORK/t.log"; then verdict=fails; break; fi
    sleep 0.2
  done
  if [ "$verdict" != starts ] && [ -z "${n["$name first"]:-}" ]; then n["$name first"]=1; echo "TRACE of $name"; sudo grep -an -m1 -A1 -B14 'usb_msd_cmd_cancel' "$WORK/t.trace" | cut -c1-200 || sudo tail -n 20 "$WORK/t.trace"; fi
  pid="$(sudo cat "$WORK/pid")"; sudo kill -9 "$pid"; while sudo kill -0 "$pid" 2> /dev/null; do sleep 0.1; done
  sudo truncate -s 0 "$WORK/t.trace"; n["$name $verdict"]=$((${n["$name $verdict"]:-0} + 1))
}
usb() { printf -- '-device usb-storage,bus=%s.0,drive=%s,removable=on%s' "$1" "$2" "${3:-}"; }
for round in $(seq 40); do
  one "two sticks, one controller" -device qemu-xhci,id=a $(usb a iso ,bootindex=0) "${answers[@]}" $(usb a answers)
  one "two sticks, two controllers" -device qemu-xhci,id=a -device qemu-xhci,id=b $(usb a iso ,bootindex=0) "${answers[@]}" $(usb b answers)
  one "answers on a virtio disk" -device qemu-xhci,id=a $(usb a iso ,bootindex=0) "${answers[@]}" -device virtio-blk-pci,drive=answers
  one "one stick" -device qemu-xhci,id=a $(usb a iso ,bootindex=0)
  one "two sticks, one controller, usb 2" -device usb-ehci,id=a $(usb a iso ,bootindex=0) "${answers[@]}" $(usb a answers)
  one "two sticks, one processor" -device qemu-xhci,id=a $(usb a iso ,bootindex=0) "${answers[@]}" $(usb a answers) -smp 1
done
for key in "${!n[@]}"; do echo "COUNT $key: ${n[$key]}"; done | sort
