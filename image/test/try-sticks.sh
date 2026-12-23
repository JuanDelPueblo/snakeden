#!/bin/bash
# For now only: how often does the firmware start the stick, and what makes it fail?
cd "$(dirname "$0")"; . ./lib.sh
trap 'echo "stopped in line $LINENO: $BASH_COMMAND"' ERR; set -E
iso="$(realpath ../../artifacts/iso/snakeden-os.iso)"
truncate -s 20G "$WORK/a.raw" "$WORK/b.raw"
sha="$(sha256sum < "$iso")"
cat > "$WORK/slowest.py" <<'P'
import mmap, os, random, sys, time
# The longest time that one read of the stick takes, past the cache.
file = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECT); size = os.fstat(file).st_size // 4096
room = mmap.mmap(-1, 65536); worst = 0
while not os.path.exists(sys.argv[2]):
    start = time.monotonic(); os.preadv(file, [room], random.randrange(size - 16) * 4096)
    worst = max(worst, time.monotonic() - start); time.sleep(0.02)
print(f"slowest read {worst:.2f} s")
P
one() {
  local name="$1" file="$2" pid i verdict='?'; shift 2
  cp /usr/share/OVMF/OVMF_VARS_4M.fd "$WORK/$name.vars"
  mkdir "$WORK/$name"; python3 "$WORK/slowest.py" "$iso" "$WORK/$name/stop" > "$WORK/$name/slowest" & local reader=$!
  vm_start "$name" -nodefaults -vga std $(disk "$WORK/boot.raw" system) -device qemu-xhci -drive "if=none,id=iso,format=raw,readonly=on,${cache}file=$file" \
    -device usb-storage,drive=iso,removable=on,bootindex=0 "$@" || { sudo cat "$WORK/$name.trace"; fail "QEMU does not start"; }
  for i in $(seq 180); do
    if sudo grep -qa 'Install SnakeDen' "$WORK/$name.log"; then verdict=fine; break; fi
    if sudo grep -qaE 'returned|failed to|Shell' "$WORK/$name.log"; then verdict=BAD; break; fi
    if [ "$i" = 16 ]; then
      echo "STALL $name: $(grep -E 'Dirty|Writeback:|MemFree' /proc/meminfo | xargs)"
      pid="$(sudo cat "$WORK/pid")"; for task in /proc/$pid/task/*; do stack="$(sudo cat "$task/stack" 2> /dev/null || true)"; case "$stack" in *folio*|*io_schedule*|*balance*|*reclaim*|*blk*) echo "$stack" | head -14 ;; esac; done
    fi
    sleep 0.5
  done
  touch "$WORK/$name/stop"; pid="$(sudo cat "$WORK/pid")"; sudo kill -9 "$pid"; wait "$reader"
  echo "STICK $name $verdict after $((i / 2)) s, $(cat "$WORK/$name/slowest")"
  [ "$verdict" = fine ] && [ -f "$WORK/$name.trace" ] && sudo truncate -s 0 "$WORK/$name.trace"
  [ "$verdict" = fine ] || sudo cat "$WORK/$name.log" | sed 's/\x1b\[[0-9;=?]*[A-Za-z]//g' | tr -d '\r' | cut -c1-200 | head -30
}
# Now as on the day: two sticks, the disks of the server, much memory, and another machine that is busy.
truncate -s 8M "$WORK/answers.img"; mkfs.vfat -n ANSWERS "$WORK/answers.img" > /dev/null
for file in boot:20 ignis:24 terra1:12 terra2:12; do truncate -s "${file#*:}G" "$WORK/${file%:*}.raw"; done
export VM_MEMORY=6144
lan=(-nic none)
VM_SLOT=-other VM_MEMORY=3072 vm_start other -nodefaults -vga std -device qemu-xhci -drive "if=none,id=iso,format=raw,readonly=on,file=$iso" -device usb-storage,drive=iso,removable=on,bootindex=0
for i in $(seq 60); do
  for cache in '' 'cache=none,'; do
    # Memory runs short, and what the last machine wrote is still on its way to the disk.
    dd if=/dev/zero of="$WORK/a.raw" bs=1M count=4000 conv=notrunc status=none & writer=$!
    one "${cache:+direct-}$i" "$iso" $(disk "$WORK/ignis.raw" ignis) $(disk "$WORK/terra1.raw" terra1) $(disk "$WORK/terra2.raw" terra2) \
      -drive "if=none,id=answers,format=raw,file=$WORK/answers.img" -device usb-storage,drive=answers
    wait "$writer" 2> /dev/null || true
  done
done
sudo kill "$(sudo cat "$WORK/pid-other")"
[ "$(sha256sum < "$iso")" = "$sha" ] || echo "STICK the file itself has changed"
