#!/bin/bash
# A rehearsal of the day on which the server at home changes from TrueNAS to Debian with SnakeDen, and of the
# way back: in virtual machines, with the real TrueNAS, the real installer of Debian and the real programs.
# The internet around it is played by programs on this computer (rehearsal/world.sh). The den runs on a
# second machine with Debian, like a rented server.
#
#   rehearse-debian.sh [N]   everything, N times in a row from the same TrueNAS and the same config repo
#
# The server is the one in rehearsal/repo-home, with invented names. HOME_CONFIG is the folder of another one
# in a config repo. Its secrets are replaced before anything reads them, and its names stay on this computer.
#
#   HOME_CONFIG=~/config/server image/test/in-own-network.sh image/test/rehearse-debian.sh 2
#
# in-own-network.sh is for a computer that you use for other things too. There, the images of the den and of
# the pretended app have to be in artifacts/fixture already, because nothing in there builds with Docker
# (rehearsal/images.sh makes them). About 10 GB of memory and 40 GB of disk have to be free.
cd "$(dirname "$0")"
config="$(realpath "${HOME_CONFIG:-rehearsal/repo-home/home}")"
facts="$(bun rehearsal/home-config.ts facts "$config")"; eval "$facts"
. ./lib.sh; . ./lan.sh; . ./guest.sh; . ./rehearsal/world.sh; . ./rehearsal/den.sh
TN_ISO=https://download.truenas.com/TrueNAS-SCALE-Goldeye/25.10.8/TrueNAS-SCALE-25.10.8.iso
TN_SHA256=af5c8cea73d6258429aa0cad4b1a30732bd85db36b1ce9ce14a55be8f419d7bc
. ./truenas.sh; . ./rehearsal/home-before.sh; . ./rehearsal/debian-before.sh; . ./rehearsal/debian-day.sh
# What an earlier run has left. Its downloads stay.
rm -rf "${WORK:?}"/{world,headscale,phone,config,notes-code,registry,answers,cookies,dhcp.leases,cloud.key,home.key}
is_real=; [ -z "${HOME_CONFIG:-}" ] || is_real=yes
answers="$WORK/answers"; mkdir -p "$answers" "$world"
say() { printf '\n=== [%s s] %s\n' "$SECONDS" "$*"; }
timed() { local name="$1" start=$SECONDS; shift; "$@"; result "$name" "$((SECONDS - start)) seconds"; }
sudo apt-get install -q -y --no-install-recommends smbclient python3-websocket bind9-dnsutils aria2 socat cpio xorriso > /dev/null

result "Revision" "$(git -C "$top" rev-parse HEAD)$([ -z "$(git -C "$top" status --porcelain)" ] || echo ' with changes')"
fetch_programs
say "Start the networks"; network
# A server can have 1.1.1.1 as its name server. The pretended one only knows pretended names, and the router all.
for name_server in 1.1.1.1 1.0.0.1; do
  for protocol in udp tcp; do
    sudo iptables -t nat -A PREROUTING -i lan0 -d "$name_server" -p "$protocol" --dport 53 -j DNAT --to-destination "$router:53"
  done
done
say "Start the registry, the pretended internet and the phone"
start_registry; get_images; get_sops; start_world
write_repo; add_server
only_first_release
result "Den image" "$(skopeo inspect --tls-verify=false --format '{{.Digest}}' "docker://$registry/snakeden:0.1.1")"
result "Starting config commit" "$(git -C "$pc" rev-parse HEAD)"
make_guest
make_cloud
at_home; make_home; tn_stop
at_cloud; vm_stop
for file in cloud boot ignis terra1 terra2; do chmod a-w "$WORK/$file.raw"; done
cp "$WORK/home.vars" "$WORK/home-before.vars"
df -h "$WORK"

for round in $(seq "${1:-1}"); do
  say "ROUND $round"
  start=$SECONDS
  answers="$WORK/answers/round-$round"; mkdir -p "$answers"
  new_round
  start_cloud qcow2
  at_home
  # shellcheck disable=SC2086
  tn_start home $boot $pools; tn_wait
  containers_in_truenas "On the day, before anything"
  stop_truenas
  leave_truenas
  install_debian
  prepare_debian
  join_den
  try settings_from_git
  open_pools
  try shares_and_vm_from_git
  install_apps
  everything_at_home_works "After the move"
  result "Restart of the server at home" "$(vm_reboot 400)"
  everything_at_home_works "After a restart"
  try power_cut
  everything_at_home_works "After a power cut"
  try ups_shutdown
  everything_at_home_works "After the UPS"
  everything_is_still_there "After the move"
  # The installer of TrueNAS needs the memory of the den.
  at_cloud; vm_stop
  leave_debian
  dhcp_gives "$home"
  back_to_truenas
  truenas_works "After the way back"
  everything_is_still_there "After the way back"
  start_cloud qcow2; at_home
  containers_in_truenas "After the way back"
  tn_stop
  # The next round gives the den a new disk too.
  at_cloud; vm_stop
  all_fine "Round $round"
  result "Round $round" "passed after $(((SECONDS - start) / 60)) minutes"
done
