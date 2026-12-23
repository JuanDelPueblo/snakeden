#!/bin/bash
# For now only: how often does the firmware start the stick, and what makes it fail?
cd "$(dirname "$0")"; . ./lib.sh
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
  local name="$1" file="$2" pid i verdict='?'
  cp /usr/share/OVMF/OVMF_VARS_4M.fd "$WORK/$name.vars"
  mkdir "$WORK/$name"; python3 "$WORK/slowest.py" "$iso" "$WORK/$name/stop" > "$WORK/$name/slowest" & local reader=$!
  vm_start "$name" -nodefaults -vga std $(disk "$WORK/boot.raw" system) -device qemu-xhci -drive "if=none,id=iso,format=raw,readonly=on,file=$file" \
    -device usb-storage,drive=iso,removable=on,bootindex=0
  for i in $(seq 180); do
    if sudo grep -qa 'Install SnakeDen' "$WORK/$name.log"; then verdict=fine; break; fi
    if sudo grep -qaE 'returned|failed to|Shell' "$WORK/$name.log"; then verdict=BAD; break; fi
    sleep 0.5
  done
  touch "$WORK/$name/stop"; pid="$(sudo cat "$WORK/pid")"; sudo kill -9 "$pid"; wait "$reader"
  echo "STICK $name $verdict after $((i / 2)) s, $(cat "$WORK/$name/slowest")"
  [ "$verdict" = fine ] || sudo cat "$WORK/$name.log" | sed 's/\x1b\[[0-9;=?]*[A-Za-z]//g' | tr -d '\r' | cut -c1-200 | head -30
}
export VM_MEMORY=2048
truncate -s 1G "$WORK/boot.raw"
for i in $(seq 25); do one "cached-$i" "$iso"; done
for i in $(seq 25); do echo 3 | sudo tee /proc/sys/vm/drop_caches > /dev/null; one "cold-$i" "$iso"; done
for i in $(seq 40); do
  echo 3 | sudo tee /proc/sys/vm/drop_caches > /dev/null
  # As in the rehearsal: large files were written just before, and others are read.
  dd if=/dev/urandom of="$WORK/a.raw" bs=1M count=6000 conv=notrunc status=none & writer=$!
  sleep 3; one "busy-$i" "$iso"; kill "$writer" 2> /dev/null || true; wait "$writer" 2> /dev/null || true
done
[ "$(sha256sum < "$iso")" = "$sha" ] || echo "STICK the file itself has changed"
