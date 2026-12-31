# The day itself: Debian with SnakeDen in the place of TrueNAS on the server at home, joined to a den on
# another machine. The commands on the server are those that a person types. Source this after debian-before.sh.

# try COMMAND...: goes on with the next thing when this one fails, so that one run shows everything that is wrong.
broken=()
try() {
  local code
  set +e; (set -e; "$@"); code=$?; set -e
  if [ "$code" != 0 ]; then broken+=("$*"); result "BROKEN" "$*"; say "BROKEN: $*"; fi
}
all_fine() { [ "${#broken[@]}" = 0 ] || fail "$1: ${broken[*]}"; }
vm_settled() { on 'timeout 180 systemctl is-system-running --wait' > /dev/null || true; }
logs() { on 'systemctl --failed --no-pager; journalctl -b -u snakeden-agent --no-pager | tail -40; snakeden machine' || true; }

# The stick with the installer. The disks with the pools are there too, and only the one of the system may change.
install_debian() {
  say "Install Debian on the disk of the system only"
  local before start=$SECONDS
  # The snapshots of the disks keep their numbers only while nobody writes to them.
  before="$(sums_of_pools)"
  dhcp_gives
  rm -f "${WORK:?}/home.vars"
  # shellcheck disable=SC2086
  DEBIAN_HOSTNAME="$server" DEBIAN_USERNAME="$owner" DEBIAN_VARS="$WORK/home.vars" DEBIAN_LOG="$WORK/installer.log" \
    "$HERE/debian/install.sh" "$boot_file" "$WORK/key.pub" $pools
  result "Debian installed" "$((SECONDS - start)) seconds"
  [ "$(sums_of_pools)" = "$before" ] || fail "The installer has changed a disk with a pool"
  result "The disks with the pools after the installation" "the same, bit for bit"
}
sums_of_pools() {
  local file
  for file in ignis terra1 terra2; do qemu-img map --output=json "$WORK/$file.qcow2" | sha256sum; sha256sum < "$WORK/$file.qcow2"; done
}

# The router gives the server another address until SnakeDen has made the network of machine.toml.
wait_for_new_address() {
  local limit=$((SECONDS + 240)) lease=
  until [ -n "$lease" ] && VM_HOST="$lease" on true 2> /dev/null; do
    [ "$SECONDS" -lt "$limit" ] || { sudo tail -n 40 "$WORK/home.log"; fail "The new Debian does not answer"; }
    lease="$(sudo cat "$WORK/dhcp.leases" | awk -v mac="$home_mac" '$2 == mac { print $1, $3 }' | sort -n | tail -1 | cut -d' ' -f2)"
    sleep 2
  done
  export VM_HOST="$lease"
  echo "The server has the address $lease now"
}
prepare_debian() {
  say "The new Debian: Docker and Tailscale"
  # shellcheck disable=SC2086
  vm_start home $boot $pools
  wait_for_new_address; vm_settled
  on '. /etc/os-release; echo "$PRETTY_NAME"; hostname; uname -r; ip -br address; findmnt -o SOURCE,FSTYPE,OPTIONS /; lsblk -o NAME,SIZE,FSTYPE,LABEL,SERIAL; systemctl --failed --no-pager; id 1000' | tee "$answers/home-new.txt"
  trust_debian
  timed "Docker installed" install_docker
  install_tailscale
  on 'apt-get install -q -y rsync sqlite3 > /dev/null'
  # Debian's installer puts the first account in a group of its own.
  on "usermod --gid users $owner; id $owner"
}

join_den() {
  say "Tailscale, and the command from \"Set up again\""
  local shown="$answers/tailscale-up.txt" command
  : > "$shown"
  on "tailscale up --advertise-routes=$home/32 --accept-dns=false 2>&1" > "$shown" &
  sign_in "$shown"
  for _ in $(seq 60); do on tailscale ip -4 > /dev/null 2>&1 && break; sleep 1; done
  command="$(invite_again "$server")"
  join root "$command --key" || { logs; fail "The server does not join"; }
  den_shows "any(.machines[]; .id == \"$server\" and .online and .system.host == \"debian\")" 90
  on 'findmnt --noheadings --output TARGET,FSROOT /var/lib/snakeden /var/lib/docker /home; docker info --format "{{.Driver}}"' || on 'findmnt -t btrfs' | tee "$answers/separate.txt"
  result "The server is in the den" yes
}

# A UPS that reads what it says from a file, in the place of the driver for a real one, also after a restart.
pretend_ups() {
  on 'cat > /etc/systemd/system/pretend-ups.service; systemctl daemon-reload; systemctl enable pretend-ups.service
    mkdir -p /etc/nut; printf "device.mfr: Test\nups.status: OL\nbattery.charge: 100\nTIMER 5\n" > /etc/nut/auto; chmod 644 /etc/nut/auto' 2> /dev/null <<'UNIT'
[Unit]
Description=A pretended UPS on the USB cable
Before=nut-driver.target nut-driver-enumerator.service snakeden-agent.service
ConditionPathExists=/lib/nut/dummy-ups
[Service]
Type=oneshot
RemainAfterExit=yes
# The machine only starts when there is power again.
ExecStartPre=-/usr/bin/sed -i "s/ups.status: .*/ups.status: OL/" /etc/nut/auto
ExecStart=/usr/bin/mount --bind /lib/nut/dummy-ups /lib/nut/usbhid-ups
[Install]
WantedBy=multi-user.target
UNIT
}

# machine_waits_for: what "snakeden machine" still lists.
machine() { on 'snakeden machine'; }
# apply NAME: "snakeden apply" over a line that can break. The work goes on, and this looks at its end.
apply() {
  on snakeden apply 2>&1 | tee "$answers/apply-$1.txt" || true
}
settings_from_git() {
  say "Packages, SSH, the firewall, users and the network, as Git says"
  pretend_ups
  on 'for _ in $(seq 60); do snakeden machine > /dev/null 2>&1 && break; sleep 2; done'
  machine | tee "$answers/machine-1.txt"
  timed "The first part of machine.toml made" apply first
  # The server has its own address now, and nobody can reach the old one.
  export VM_HOST="$home"
  local limit=$((SECONDS + 300))
  until on true 2> /dev/null; do [ "$SECONDS" -lt "$limit" ] || { sudo tail -n 40 "$WORK/home.log"; fail "The server does not come to its own address"; }; sleep 2; done
  machine | tee "$answers/machine-2.txt"
  on snakeden keep | tee "$answers/keep.txt"
  on systemctl restart pretend-ups.service nut-driver.target || true
  result "The server has its own address, and it stays" yes
}

open_pools() {
  say "Open the pools, and compare everything in them with the list from TrueNAS"
  export VM_HOST="$home"
  on 'set -e; for pool in ignis terra; do zpool import -f -R /mnt -o cachefile=/etc/zfs/zpool.cache "$pool"; zpool set compatibility=openzfs-2.3-linux "$pool"; done; zpool status; zfs list' | tee "$answers/pools-open.txt"
  on "$inventory" > "$answers/inventory-after.txt"
  diff "$answers/inventory-before.txt" "$answers/inventory-after.txt" > "$answers/inventory-diff.txt" || { head -20 "$answers/inventory-diff.txt"; fail "Something in the pools is another one"; }
  on "test \"\$(cat '/mnt/terra/home/$owner/.zfs/snapshot/move/letter.txt')\" = 'a letter'" || fail "The home folder snapshot does not contain the original letter"
  result "Datasets, snapshots, files, their sums, owners and permissions" "the same as in TrueNAS ($(wc -l < "$answers/inventory-after.txt") lines)"
  on 'zpool scrub -w ignis; zpool scrub -w terra; zpool status ignis terra' | tee "$answers/scrub-after.txt"
  [ "$(grep -c 'errors: No known data errors' "$answers/scrub-after.txt")" = 2 ] || fail "A pool has errors after the move"
}
shares_and_vm_from_git() {
  say "Snapshots, shares, the export and the virtual machine"
  machine | tee "$answers/machine-3.txt"
  timed "The second part of machine.toml made" apply second
  local limit=$((SECONDS + 900))
  until machine 2> /dev/null | tee "$answers/machine-4.txt" | grep -q 'This machine is as Git has it'; do
    [ "$SECONDS" -lt "$limit" ] || { cat "$answers/machine-4.txt"; logs; fail "The settings are not made"; }
    # Something from the first part can still have been in the way.
    sleep 20; apply again
  done
  cat "$answers/machine-4.txt"
  if grep -iE "off because|missing|failed|is off|isn't open|can't start" "$answers/machine-4.txt"; then fail "Something in machine.toml does not work"; fi
}

# move_apps: the data of all apps, from the pool to subvolumes on the disk of the system.
move_apps() {
  local one app
  on "set -e
    list() { find . -printf '%y %U:%G %m %p %l\n' | sort; find . -type f -print0 | sort -z | xargs -0 -r sha256sum; }
    mkdir -p -m 700 /var/lib/snakeden/apps
    cd $tn_apps/apps
    for app in *; do
      btrfs subvolume create \"/var/lib/snakeden/apps/\$app\"
      rsync -aHAX \"\$app/\" \"/var/lib/snakeden/apps/\$app/\"
      diff <(cd \"\$app\"; list) <(cd \"/var/lib/snakeden/apps/\$app\"; list)
      echo \"\$app is copied.\"
    done
    echo 'All apps are copied.'" | tee "$answers/apps-copied.txt"
  grep -qx 'All apps are copied.' "$answers/apps-copied.txt" || fail "The data of an app is another one after the copy"
  for one in $APPS_WITH_DATA; do
    app="${one%|*}"
    [ "$(on stat -c '%u:%g' "/var/lib/snakeden/apps/$app")" = "${one#*|}" ] || fail "The data of $app has another owner after the copy"
  done
}
install_apps() {
  say "The apps: names first, then the others"
  local app
  move_apps
  # An app that SnakeDen builds needs its base image, and then someone who signs in at Google.
  for app in $(apps_in_order); do
    [ -n "$is_real" ] && ! runs_in_truenas "$app" && continue
    fetch_images on "$app"
    try timed "The app $app runs" on snakeden update "$app"
  done
  on 'snakeden apps; ls -lan /var/lib/snakeden/apps' | tee "$answers/home-apps.txt"
}
# page SITE PATH [CURL OPTIONS...]: what a browser at home gets.
page() {
  local host="$1" path="$2"; shift 2
  curl -sS --max-time 15 --cacert "$world/trust.pem" --resolve "$host:443:$home" "https://$host$path" "$@"
}

# Apps that wait for a person who signs in at Google can't be healthy here.
apps_that_run() { for app in $APPS; do [ -n "$is_real" ] && ! runs_in_truenas "$app" || echo "$app"; done; }
apps_at_home() {
  local limit=$((SECONDS + 400)) wanted
  wanted="$(apps_that_run | wc -l)"
  until [ "$(on snakeden apps 2> /dev/null | grep -cE "^($(apps_that_run | paste -sd'|')) +Running")" = "$wanted" ]; do
    [ "$SECONDS" -lt "$limit" ] || { on 'snakeden apps; docker ps -a; zpool status -x; journalctl -b -u snakeden-agent --no-pager | tail -30'; fail "$1: not all apps run"; }
    sleep 3
  done
}
names_at_home() {
  [ "$(dig +short +time=5 "anything.$HOME_DOMAIN" @"$home")" = "$home" ] || { on 'ss -ulpn | grep :53; nft list table inet snakeden_host'; fail "$1: nobody gets names"; }
  [ -n "$(dig +short +time=5 debian.org @"$home")" ] || fail "$1: the names of others are missing"
}
# Every web address has a certificate, and an app behind it that answers.
sites_at_home() {
  local one code bad='' shown="$answers/page.html"
  # Pi-hole answers 404 on its first page. When no app has the address, Traefik does, with this text.
  answers_well() {
    case "$code" in 2?? | 3?? | 401 | 403) return 0 ;; 404) [ "$(cat "$shown")" != "404 page not found" ] ;; *) return 1 ;; esac
  }
  for one in $SITES; do
    [ -n "$is_real" ] && ! runs_in_truenas "${one%|*}" && continue
    for _ in $(seq 30); do
      code="$(page "${one#*|}" / -o "$shown" -w '%{http_code}' 2> "$answers/page.txt" || true)"
      ! answers_well || break
      sleep 3
    done
    echo "${one%|*} $code"
    answers_well || { bad="$bad ${one%|*}"; cat "$answers/page.txt"; }
  done
  [ -z "$bad" ] || fail "$1: no web page of$bad"
}
# The database that was written in TrueNAS, and what came since.
films_at_home() {
  [ -z "$is_real" ] || return 0
  local site="films.$HOME_DOMAIN"
  page "$site" /api/notes -H "Authorization: Bearer $films_secret" > "$answers/films.json" || { on 'docker logs --tail 20 traefik-traefik-1; docker logs --tail 20 films-films-1'; fail "$1: the web address of the app does not work"; }
  jq -e '.[0] == "written in TrueNAS"' "$answers/films.json" > /dev/null || { cat "$answers/films.json"; fail "$1: the app has lost its database"; }
  page "$site" /api/notes -H "Authorization: Bearer $films_secret" --data "$1" > /dev/null
  page "$site" /api/notes -H "Authorization: Bearer $films_secret" | jq -e --arg last "$1" '.[-1] == $last' > /dev/null || fail "$1: the app cannot write"
}
# Each writes a file into the same folder, and all others see it with the right owner.
shares_at_home() {
  local dialect
  for dialect in SMB3_00 SMB3_11; do
    DIALECT="$dialect" pc Media 'ls films/*' 2> /dev/null | grep -q film.mkv || { DIALECT="$dialect" pc Media 'ls films/*' || true; on 'systemctl status smbd --no-pager; tail -20 /var/log/samba/log.smbd; ls -la /mnt/terra/media'; fail "$1: a PC does not see the films with $dialect"; }
  done
  echo "$1" > "$WORK/pc/now.txt"
  pc Media "cd films; get film.mkv $WORK/pc/again.mkv; put $WORK/pc/now.txt from-pc.txt" || fail "$1: a PC cannot read or write films"
  cmp "$WORK/pc/film.mkv" "$WORK/pc/again.mkv" || fail "$1: the film is another one"
  # An app with the user of the others.
  on 'docker run --rm --user 568:100 --volume /mnt/terra/media:/media busybox:1.37.0 sh -c "umask 002; echo by the app > /media/films/from-app.txt; cat /media/films/from-pc.txt"' | grep -qx "$1" || fail "$1: an app does not see what the PC has written"
  pc Media 'cd films; get from-app.txt -' 2> /dev/null | grep -q 'by the app' || fail "$1: the PC does not see what the app has written"
  pc Media 'cd films; del from-app.txt' || fail "$1: the PC cannot delete a file of the app"
  if on test -e /mnt/terra/media/films/from-app.txt; then fail "$1: the PC cannot delete a file of the app"; fi
  pc Home 'get letter.txt -' 2> /dev/null | grep -q 'a letter' || fail "$1: the share Home does not work"
  pc Projects "cd den; put $WORK/pc/now.txt now.txt" || fail "$1: nobody can write into the share Projects"
}
vm_at_home() {
  vm_answers || { on "snakeden vms; incus list; incus info $vm_name --show-log | tail -30; bridge link; journalctl -b -u incus --no-pager | tail -20"; fail "$1: the virtual machine does not answer"; }
  [ "$(in_vm cat /root/file)" = 'before the move' ] || fail "$1: the virtual machine has another file"
  [ "$(in_vm cat /home/sam/Projects/den/now.txt)" = "$1" ] || { in_vm 'mount; journalctl -b --no-pager | grep -iE "nfs|mount" | tail'; on 'exportfs -v; systemctl status nfs-server --no-pager'; fail "$1: the virtual machine does not see its folder"; }
  in_vm "su sam -s /bin/sh -c 'echo $1 > /home/sam/Projects/den/vm-now.txt'" || fail "$1: the virtual machine cannot write into its folder"
}
# Making the disk of the virtual machine must not hide a folder that has the same name.
folder_at_home() { [ "$(on cat /mnt/ignis/vms/note.txt)" = 'do not hide me' ] || { on 'zfs list -o name,mounted,canmount,mountpoint -r ignis; ls -la /mnt/ignis/vms'; fail "$1: the files in a folder are hidden by a dataset"; }; }
owners_at_home() {
  on 'cd /mnt/terra; stat -c "%u:%g:%a %n" media/films/from-pc.txt projects/den/now.txt projects/den/vm-now.txt' | tee "$answers/owners.txt"
  [ "$(cut -d: -f1,2 "$answers/owners.txt" | sort -u)" = 1000:100 ] || fail "$1: new files have the wrong owner"
}
den_at_home() { den_shows '[.machines[] | select(.online)] | length == 2' 120; }
everything_at_home_works() {
  say "$1: look at everything, from a PC, from the virtual machine and in the apps"
  local part before=${#broken[@]}
  vm_settled
  for part in apps names sites films shares vm folder owners den; do try "${part}_at_home" "$1"; done
  [ "${#broken[@]}" != "$before" ] || result "$1: names, web addresses, apps, shares, the export and the virtual machine work" yes
  say "$1: ${#broken[@]} things are broken so far"
}
# everything_is_still_there WHEN: each file that was in the pools before the move still is, with its owner and
# permissions. The rehearsal writes only into the files that this leaves out.
everything_is_still_there() {
  local runs=on
  [ "$1" != "After the way back" ] || runs=tn
  "$runs" "$inventory" > "$answers/inventory-now.txt"
  # A folder gets another size when something new is in it, and the apps in TrueNAS go on with their data.
  sed -E '/ (terra\/projects\/den\/(now|vm-now|plain-pc|plain-vm)\.txt)$/d; / ignis\/apps\/snakeden\//d; / ignis\/\.ix-/d; s/^[0-9]+ ([0-9]+:[0-9]+ [0-9]+ [^.]*)$/\1/' "$answers/inventory-before.txt" | sort > "$WORK/then.txt"
  sed -E 's/^[0-9]+ ([0-9]+:[0-9]+ [0-9]+ [^.]*)$/\1/' "$answers/inventory-now.txt" | sort > "$WORK/now.txt"
  comm -23 "$WORK/then.txt" "$WORK/now.txt" > "$answers/inventory-missing.txt"
  if [ -s "$answers/inventory-missing.txt" ]; then head -20 "$answers/inventory-missing.txt"; fail "$1: something from before the move is missing or another one"; fi
  result "$1: datasets, snapshots, files, owners and permissions from before the move" "all $(wc -l < "$WORK/then.txt") are there"
}

power_cut() {
  say "The power goes, without any warning"
  [ -n "$is_real" ] || page "films.$HOME_DOMAIN" /api/notes -H "Authorization: Bearer $films_secret" --data 'just before the cut' > /dev/null || true
  sleep 6
  sudo kill -9 "$(sudo cat "$WORK/pid$VM_SLOT")"; sleep 3
  # shellcheck disable=SC2086
  vm_start home $boot $pools; vm_wait; vm_settled
  apps_at_home "After a power cut"
  if [ -z "$is_real" ]; then
    for _ in $(seq 30); do page "films.$HOME_DOMAIN" /api/notes -H "Authorization: Bearer $films_secret" > "$answers/films.json" 2> /dev/null && break; sleep 2; done
    jq -e 'index("just before the cut") != null' "$answers/films.json" > /dev/null || fail "The app has lost what it had saved"
  fi
  on 'zpool status -x; btrfs device stats /; journalctl -b -k --no-pager | grep -iE "btrfs|zfs" | tail' | tee "$answers/after-power-cut.txt"
}
ups_shutdown() {
  say "The power goes, and the UPS tells the server"
  local start=$SECONDS pid; pid="$(sudo cat "$WORK/pid$VM_SLOT")"
  on 'upsc ups@localhost 2> /dev/null; sed -i "s/ups.status: OL/ups.status: OB LB/" /etc/nut/auto'
  while sudo kill -0 "$pid" 2> /dev/null; do [ $((SECONDS - start)) -lt 420 ] || { on 'journalctl -b --no-pager | grep -iE "nut|ups" | tail -30'; fail "The server stays on without power"; }; sleep 1; done
  result "Shut down by the UPS" "$((SECONDS - start)) seconds after the battery was low"
  # shellcheck disable=SC2086
  vm_start home $boot $pools; vm_wait
  on 'journalctl -b -1 --no-pager -o cat | grep -iE "on battery|battery is low|power-fail" | tail -3'
}

# leave_debian: the first steps of the way back.
leave_debian() {
  say "Close the pools in Debian"
  at_home
  on "incus stop $vm_name --timeout 90; systemctl stop snakeden-agent docker docker.socket smbd nfs-server incus incus.socket; zpool export ignis; zpool export terra; zpool list" 2>&1 | tee "$answers/leave-debian.txt"
  grep -q 'no pools available' "$answers/leave-debian.txt" || fail "A pool does not close"
  vm_stop
}
