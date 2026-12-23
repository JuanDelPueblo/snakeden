#!/bin/bash
# A rehearsal of the day on which the server at home changes from TrueNAS to SnakeDen, and of the way back.
#
#   rehearse-home.sh back   only TrueNAS, and the way back to it after its disk was wiped
cd "$(dirname "$0")"; . ./lib.sh; . ./lan.sh; . ./guest.sh
TN_ISO=https://download.truenas.com/TrueNAS-SCALE-Goldeye/25.10.8/TrueNAS-SCALE-25.10.8.iso
TN_SHA256=af5c8cea73d6258429aa0cad4b1a30732bd85db36b1ce9ce14a55be8f419d7bc
. ./truenas.sh; . ./rehearsal/home-before.sh
part="$1"
answers="$WORK/answers"; mkdir -p "$answers"
say() { printf '\n=== [%s s] %s\n' "$SECONDS" "$*"; }
timed() { local name="$1" start=$SECONDS; shift; "$@"; result "$name" "$((SECONDS - start)) seconds"; }
sudo apt-get install -q -y --no-install-recommends smbclient python3-websocket > /dev/null

make_guest prepare_vm
more_hosts=("$home_mac,$home")
if [ "$part" = back ]; then
  lan_start; at_home
  make_home
  leave_truenas
  # Something else was on the disk of the system in the meantime.
  truncate -s 0 "$WORK/boot.raw"; truncate -s 20G "$WORK/boot.raw"
  back_to_truenas
  truenas_works "After the way back"
  tn "$inventory" > "$answers/inventory-back.txt"
  diff "$answers/inventory-before.txt" "$answers/inventory-back.txt" | head -20 || true
  tn_stop
fi
