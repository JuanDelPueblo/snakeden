#!/bin/bash
# A rehearsal of the day on which the server at home changes from TrueNAS to SnakeDen, and of the way back:
# in virtual machines, with the real TrueNAS and the real programs. The internet around it is played by
# programs on this computer (rehearsal/world.sh).
#
#   rehearse-home.sh back      only TrueNAS, and the way back to it after its disk was wiped
#   rehearse-home.sh day [N]   everything, N times with the same image and the same config repo
#   rehearse-home.sh disk      the same once, and a disk of the mirror dies and gets replaced after the move
cd "$(dirname "$0")"; . ./lib.sh; . ./lan.sh; . ./guest.sh; . ./app.sh; . ./rehearsal/world.sh; . ./rehearsal/den.sh
TN_ISO=https://download.truenas.com/TrueNAS-SCALE-Goldeye/25.10.8/TrueNAS-SCALE-25.10.8.iso
TN_SHA256=af5c8cea73d6258429aa0cad4b1a30732bd85db36b1ce9ce14a55be8f419d7bc
. ./truenas.sh; . ./rehearsal/home-before.sh; . ./rehearsal/home-day.sh
part="$1"
answers="$WORK/answers"; mkdir -p "$answers"
# How long this computer lets its programs wait, for whoever wonders why something was slow.
(while sleep 10; do echo "$(date +%T) $SECONDS s $(awk '{ printf "%s", FILENAME " " $1 " " $2 " " $3 " " }' /proc/pressure/{cpu,io,memory}) load $(cat /proc/loadavg)"; done | sed 's|/proc/pressure/||g' > "$WORK/answers/pressure.txt") &
trap 'kill %1 2> /dev/null || true' EXIT
# Whoever waits for this sees in the statuses of the commit how far it is.
say() {
  printf '\n=== [%s s] %s\n' "$SECONDS" "$*"
  if [ -n "${GH_TOKEN:-}" ]; then
    gh api --silent "repos/$GITHUB_REPOSITORY/statuses/$GITHUB_SHA" -f state=pending -f "context=rehearsal-home/$part${NUMBER:-}" -f "description=$(printf "%s s: %.110s" "$SECONDS" "$*")" || true
  fi
}
timed() { local name="$1" start=$SECONDS; shift; "$@"; result "$name" "$((SECONDS - start)) seconds"; }
sudo apt-get install -q -y --no-install-recommends smbclient python3-websocket bind9-dnsutils mtools dosfstools aria2 > /dev/null
more_hosts=("$home_mac,$home")

if [ "$part" = back ]; then
  make_guest prepare_vm
  lan_start; at_home
  make_home
  leave_truenas
  # Something else was on the disk of the system in the meantime.
  truncate -s 0 "$WORK/boot.raw"; truncate -s 20G "$WORK/boot.raw"
  back_to_truenas
  truenas_works "After the way back"
  tn_stop
  exit
fi

iso="$(realpath ../../artifacts/iso/snakeden-os.iso)"
fetch_programs
make_images
make_guest prepare_vm
at_cloud
say "Start the networks"; network
say "Start the pretended internet and the phone"; start_world
write_repo; add_home_to_repo
# Both at once saves ten minutes.
(at_home; make_home; tn_stop) > "$WORK/make-home.txt" 2>&1 & preparing=$!
make_cloud
say "Wait for TrueNAS"
wait "$preparing" || { cat "$WORK/make-home.txt"; fail "The server at home cannot be prepared"; }
cat "$WORK/make-home.txt"
for file in boot ignis terra1 terra2; do cp --reflink=auto --sparse=always "$WORK/$file.raw" "$WORK/$file-before.raw"; done
cp "$WORK/home.vars" "$WORK/home-before.vars"
df -h /

for round in $(seq "${2:-1}"); do
  say "ROUND $round"
  answers="$WORK/answers/round-$round"; mkdir -p "$answers"
  for file in boot ignis terra1 terra2; do cp --reflink=auto --sparse=always "$WORK/$file-before.raw" "$WORK/$file.raw"; done
  cp "$WORK/home-before.vars" "$WORK/home.vars"
  start_cloud
  at_home
  # shellcheck disable=SC2086
  tn_start home $boot $pools; tn_wait
  leave_truenas
  install_snakeden
  open_pools
  join_den
  try settings_from_git
  install_apps
  everything_at_home_works "After the move"
  if [ "$part" = disk ]; then
    replace_disk
  else
    result "Restart of the server at home" "$(vm_reboot 400)"
    everything_at_home_works "After a restart"
    try power_cut
    everything_at_home_works "After a power cut"
    try ups_shutdown
    everything_at_home_works "After the UPS"
  fi
  at_cloud; vm_stop
  at_home; vm_stop
  back_to_truenas
  truenas_works "After the way back"
  tn_stop
  all_fine "Round $round"
  result "Round $round" passed
done
