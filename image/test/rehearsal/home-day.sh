# The day itself: SnakeDen in the place of TrueNAS on the server at home, joined to a den on another machine.
# Source this after world.sh, den.sh and home-before.sh.

# The machine with the den. It runs next to the server at home, with a tap and files of its own.
at_cloud() {
  export VM_HOST=10.0.2.10 VM_SLOT=-cloud VM_MEMORY=3072 VM_VARS=cloud
  lan=(-nodefaults -vga std -netdev "tap,id=net,ifname=den0,script=$WORK/plug,downscript=no" -device "virtio-net-pci,netdev=net,mac=$den_mac")
}

make_images() {
  say "Build the den and a pretended app, and fetch the images of the others"
  local files
  make_den
  publish_films v1.0.0 1
  files="$(sed -n 's|.*image: ghcr.io/\(.*\)|\1|p' "$here/repo-home/home/files/compose.yaml")"
  skopeo copy --quiet --all --preserve-digests --retry-times 3 --dest-tls-verify=false "docker://ghcr.io/${files%%:*}@${files##*@}" "docker://localhost:5000/${files%%@*}"
  published first
}

make_cloud() {
  say "The machine with the den"
  at_cloud
  export VM_MEMORY=4096
  tag first
  truncate -s 0 "$WORK/cloud.raw"; truncate -s 40G "$WORK/cloud.raw"
  install_disk first "$WORK/cloud.raw" --key /key.pub --name cloud --erase
  # shellcheck disable=SC2046
  vm_start cloud -smp 2 $(disk "$WORK/cloud.raw" system)
  vm_wait; trust_world
  way=cloud round=0; setup no first
  for _ in $(seq 30); do den_login && break; sleep 2; done
  den_shows '.machines[0].online'
  # A copy without the server at home, so that each round adds it for the first time.
  vm_stop
  cp --reflink=auto --sparse=always "$WORK/cloud.raw" "$WORK/cloud-new.raw"
}
start_cloud() {
  at_cloud
  cp --reflink=auto --sparse=always "$WORK/cloud-new.raw" "$WORK/cloud.raw"
  # shellcheck disable=SC2046
  vm_start cloud -smp 2 $(disk "$WORK/cloud.raw" system)
  vm_wait
  for _ in $(seq 60); do den_login 2> /dev/null && break; sleep 2; done
  den_shows '(.machines | length) == 1 and .machines[0].online' 120
}

# The stick with the installer comes first in the order of starting, and a second one has the answers.
install_snakeden() {
  say "Install SnakeDen from the stick, on the disk of the system only"
  local before start=$SECONDS pid
  before="$(sudo sha256sum "$WORK/ignis.raw" "$WORK/terra1.raw" "$WORK/terra2.raw")"
  sed -e "s|^disk=.*|disk=/dev/disk/by-id/virtio-system|; s/^data=.*/data=erase/; s/^name=.*/name=home/" -e "s|SSH_KEY|$(cat "$WORK/key.pub")|" "$top/image/install/answers.txt" > "$WORK/answers.txt"
  echo 'kernel=console=tty0 console=ttyS0,115200n8' >> "$WORK/answers.txt"
  truncate -s 0 "$WORK/answers.img"; truncate -s 8M "$WORK/answers.img"; mkfs.vfat -n ANSWERS "$WORK/answers.img" > /dev/null
  mcopy -i "$WORK/answers.img" "$WORK/answers.txt" ::answers.txt
  # shellcheck disable=SC2086
  vm_start installer $boot $pools -device qemu-xhci \
    -drive "if=none,id=iso,format=raw,readonly=on,file=$iso" -device usb-storage,drive=iso,removable=on,bootindex=0 \
    -drive "if=none,id=answers,format=raw,file=$WORK/answers.img" -device usb-storage,drive=answers
  pid="$(sudo cat "$WORK/pid$VM_SLOT")"
  for _ in $(seq 300); do sudo kill -0 "$pid" 2> /dev/null || break; sleep 2; done
  if sudo kill -0 "$pid" 2> /dev/null; then
    sudo head -c 6000 "$WORK/installer.log"; sudo tail -c 3000 "$WORK/installer.log"
    sudo grep -qa 'Install SnakeDen' "$WORK/installer.log" || fail "The firmware has not started the stick"
    fail "The installer does not finish"
  fi
  result "SnakeDen installed from the stick" "$((SECONDS - start)) seconds"
  [ "$(sudo sha256sum "$WORK/ignis.raw" "$WORK/terra1.raw" "$WORK/terra2.raw")" = "$before" ] || fail "The installer has changed a disk with a pool"
  result "The disks with the pools after the installation" "the same, bit for bit"
  # shellcheck disable=SC2086
  vm_start home $boot $pools; vm_wait; vm_settled
  check_installed_image first
  on '. /etc/os-release; echo "$PRETTY_NAME"; getenforce; hostname; ip -br address; lsblk -o NAME,SIZE,FSTYPE,LABEL,SERIAL; systemctl --failed --no-pager; zpool import' | tee "$answers/home-new.txt"
  trust_world
}

open_pools() {
  say "Open the pools, and compare everything in them with the list from TrueNAS"
  on 'for pool in ignis terra; do zpool import -f -R /mnt -o cachefile=/etc/zfs/zpool.cache "$pool"; done; zpool status; zfs list' | tee "$answers/pools-open.txt"
  on "$inventory" > "$answers/inventory-after.txt"
  diff "$answers/inventory-before.txt" "$answers/inventory-after.txt" > "$answers/inventory-diff.txt" || { head -20 "$answers/inventory-diff.txt"; fail "Something in the pools is another one"; }
  on 'test "$(cat /mnt/terra/home/sam/.zfs/snapshot/move/letter.txt)" = "a letter"' || fail "The home folder snapshot does not contain the original letter"
  result "Datasets, snapshots, files, their sums and owners" "the same as in TrueNAS"
  on 'zpool scrub -w ignis; zpool scrub -w terra; zpool status ignis terra' | tee "$answers/scrub-after.txt"
  [ "$(grep -c 'errors: No known data errors' "$answers/scrub-after.txt")" = 2 ] || fail "A pool has errors after the move"
}

key_is_hidden() { if grep -qF "$home_key" "$answers/join.txt"; then fail "Joining shows the key"; fi; }
join_den() {
  say "Tailscale, and the command from \"Add machine\""
  local shown="$answers/tailscale-up.txt" command
  : > "$shown"
  on 'tailscale up --accept-dns=false 2>&1' > "$shown" &
  sign_in "$shown"
  for _ in $(seq 60); do on tailscale ip -4 > /dev/null 2>&1 && break; sleep 1; done
  command="$(den /api/machines/invite --data '{"name":"home"}' | jq -r .command)"
  # The key for secrets is typed in, so it needs a terminal.
  SSH="ssh -i $WORK/key -p $VM_PORT -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR root@$VM_HOST" \
    COMMAND="$command --key" KEY="$home_key" expect <<'EXPECT' | tee "$answers/join.txt" || { on 'snakeden status; journalctl -b -u snakeden-agent --no-pager | tail -30' || true; fail "The server does not join"; }
set timeout 180
spawn -noecho {*}$env(SSH) -tt $env(COMMAND)
expect {
  "stays invisible*:" { send "$env(KEY)\r"; exp_continue }
  timeout { puts "Nothing happens any more"; exit 3 }
  eof
}
exit [lindex [wait] 3]
EXPECT
  try key_is_hidden
  den_shows '[.machines[] | select(.online)] | length == 2' 90
  result "The server is in the den" yes
}

# A UPS that reads what it says from a file, in the place of the driver for a real one, also after a restart.
pretend_ups() {
  on 'cat > /etc/systemd/system/pretend-ups.service && systemctl daemon-reload && systemctl enable --now pretend-ups.service
    printf "device.mfr: Test\nups.status: OL\nbattery.charge: 100\nTIMER 5\n" > /etc/ups/auto; chgrp nut /etc/ups/auto; chmod 640 /etc/ups/auto' <<'UNIT'
[Unit]
Description=A pretended UPS on the USB cable
Before=nut-driver.target nut-driver-enumerator.service snakeden-agent.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/mount --bind /usr/sbin/dummy-ups /usr/sbin/usbhid-ups
[Install]
WantedBy=multi-user.target
UNIT
}

settings_from_git() {
  say "Users, network, shares, UPS and the virtual machine, as Git says"
  pretend_ups
  on 'for _ in $(seq 60); do snakeden machine > /dev/null 2>&1 && break; sleep 2; done; snakeden machine' | tee "$answers/machine-before.txt"
  timed "Everything in machine.toml made" apply_settings
  on snakeden machine | tee "$answers/machine-after.txt"
  grep -q 'This machine is as Git has it' "$answers/machine-after.txt" || { denials; fail "Something still differs from Git"; }
  if grep -iE 'off because|missing|failed' "$answers/machine-after.txt"; then fail "Something in machine.toml does not work"; fi
}
apply_settings() {
  # The line can break while the network changes. The work goes on, and this looks at the end of it.
  on snakeden apply 2>&1 | tee "$answers/apply.txt" || true
  local limit=$((SECONDS + 400))
  until on snakeden machine 2> /dev/null | grep -q 'This machine is as Git has it'; do
    [ "$SECONDS" -lt "$limit" ] || { on 'snakeden status; snakeden machine; journalctl -b -u snakeden-agent --no-pager | tail -40'; denials; fail "The settings are not made"; }
    sleep 5
  done
}

# move_app NAME [RSYNC OPTIONS...]: the data of one app, from the pool to a subvolume of its own. The files
# come without a label of SELinux, and rsync would try to take away the new ones.
move_app() {
  local app="$1"; shift
  on "set -e; mkdir -p -m 700 /var/lib/snakeden/apps; btrfs subvolume create /var/lib/snakeden/apps/$app > /dev/null
    rsync -aHAX --filter='-x security.selinux' $* /mnt/ignis/apps/$app/ /var/lib/snakeden/apps/$app/
    stat -c '%u:%g %n' /var/lib/snakeden/apps/$app"
}
install_names() {
  move_app dns; timed "The app for names runs" on snakeden update dns
  for _ in $(seq 60); do [ "$(dig +short +time=2 +tries=1 anything.home.example.org @"$home")" = "$home" ] && break; sleep 2; done
  [ "$(dig +short +time=2 anything.home.example.org @"$home")" = "$home" ] || { on 'snakeden logs dns | tail -20'; fail "Nobody at home gets names"; }
  [ -n "$(dig +short +time=5 debian.org @"$home")" ] || fail "The names of others are missing"
}
install_apps() {
  say "The apps: names first, then the others"
  try install_names
  try timed "Traefik runs, with a certificate" on snakeden update traefik
  try move_app films --exclude=/logs; try timed "An app with its old data runs" on snakeden update films
  try move_app files; try timed "The app for files runs" on snakeden update files
  on 'snakeden apps; ls -lan /var/lib/snakeden/apps /var/lib/snakeden/apps/films' | tee "$answers/home-apps.txt"
}
# page NAME PATH [CURL OPTIONS...]: what a browser at home gets.
page() {
  local host="$1.home.example.org" path="$2"; shift 2
  curl -sS --max-time 15 --cacert "$world/trust.pem" --resolve "$host:443:$home" "https://$host$path" "$@"
}

# try COMMAND...: goes on with the next thing when this one fails, so that one run shows everything that is wrong.
broken=()
try() {
  local code
  set +e; (set -e; "$@"); code=$?; set -e
  if [ "$code" != 0 ]; then broken+=("$*"); result "BROKEN" "$*"; say "BROKEN: $*"; fi
}
all_fine() { [ "${#broken[@]}" = 0 ] || fail "$1: ${broken[*]}"; }

apps_at_home() {
  local limit=$((SECONDS + 300))
  until [ "$(on snakeden apps 2> /dev/null | grep -cE '^(dns|traefik|films|files) +Running')" = 4 ]; do
    [ "$SECONDS" -lt "$limit" ] || { on 'snakeden apps; docker ps -a; zpool status -x; journalctl -b -u snakeden-agent --no-pager | tail -30'; fail "$1: not all apps run"; }
    sleep 3
  done
  [ "$(on getenforce)" = Enforcing ] || fail "SELinux is not on"
}
names_at_home() { [ "$(dig +short +time=5 anything.home.example.org @"$home")" = "$home" ] || { on 'docker logs --tail 20 dns-dns-1; ss -ulpn | grep :53; nft list table inet snakeden'; fail "$1: nobody gets names"; }; }
# The database that was written in TrueNAS, and what came since.
films_at_home() {
  page films /api/notes -H "Authorization: Bearer $films_secret" > "$answers/films.json" || { on 'docker logs --tail 20 traefik-traefik-1; docker logs --tail 20 films-films-1'; fail "$1: the web address of the app does not work"; }
  jq -e '.[0:2] == ["first film", "a film with ünïcödé"]' "$answers/films.json" > /dev/null || { cat "$answers/films.json"; fail "$1: the app has lost its database"; }
  page films /api/notes -H "Authorization: Bearer $films_secret" --data "$1" > /dev/null
  page films /api/notes -H "Authorization: Bearer $films_secret" | jq -e --arg last "$1" '.[-1] == $last' > /dev/null || fail "$1: the app cannot write"
}
# Each writes a file into the same folder, and all others see it with the right owner.
shares_at_home() {
  for dialect in SMB3_00 SMB3_11; do
    DIALECT="$dialect" pc Media 'ls films/*' 2> /dev/null | grep -q film.mkv || { DIALECT="$dialect" pc Media 'ls films/*' || true; on 'systemctl status smb --no-pager; tail -20 /var/log/samba/log.smbd; ls -laZ /mnt/terra/media'; denials; fail "$1: a PC does not see the films with $dialect"; }
  done
  echo "$1" > "$WORK/pc/now.txt"
  pc Media "cd films; get film.mkv $WORK/pc/again.mkv; put $WORK/pc/now.txt from-pc.txt" || fail "$1: a PC cannot read or write films"
  cmp "$WORK/pc/film.mkv" "$WORK/pc/again.mkv" || fail "$1: the film is another one"
  on 'docker exec films-films-1 sh -c "echo by the app > /media/films/from-app.txt; cat /media/films/from-pc.txt"' | grep -qx "$1" || fail "$1: the app does not see what the PC has written"
  pc Media 'cd films; get from-app.txt -' 2> /dev/null | grep -q 'by the app' || fail "$1: the PC does not see what the app has written"
  pc Media 'cd films; del from-app.txt' || fail "$1: the PC cannot delete a file of the app"
  if on test -e /mnt/terra/media/films/from-app.txt; then fail "$1: the PC cannot delete a file of the app"; fi
  pc Home 'get letter.txt -' 2> /dev/null | grep -q 'a letter' || fail "$1: the share Home does not work"
  pc Projects "cd den; put $WORK/pc/now.txt now.txt" || fail "$1: nobody can write into the share Projects"
}
files_at_home() {
  page files '/api/resources/items?path=%2F&source=Home' -H 'Remote-User: sam' > "$answers/home-files.json" || true
  grep -q letter.txt "$answers/home-files.json" || fail "$1: the file browser does not see the letter on the child dataset"
  page files '/api/resources/items?path=%2Ffilms&source=Media' -H 'Remote-User: sam' > "$answers/files.json" || true
  grep -q film.mkv "$answers/files.json" || { head -c 600 "$answers/files.json"; on docker logs --tail 20 files-files-1; fail "$1: the app for files does not show the films"; }
}
# look_into_vm: how far its system came, from a copy of its disk.
look_into_vm() {
  on 'set +e; zfs snapshot ignis/vms/devbox@look; zfs clone -o volmode=full ignis/vms/devbox@look ignis/look; udevadm settle; mkdir -p /run/look
    mount -o ro,noload /dev/zvol/ignis/look-part1 /run/look && { journalctl --directory /run/look/var/log/journal --list-boots --no-pager | tail -4
      journalctl --directory /run/look/var/log/journal -b -0 --no-pager | tail -40; umount /run/look; }
    cat /proc/loadavg; ps -eo pid,pcpu,etimes,comm | grep qemu' || true
}
vm_at_home() {
  vm_answers || { look_into_vm; on 'snakeden vms; incus list; incus console devbox --show-log | tail -30; bridge link; journalctl -b -u incus --no-pager | tail -20'; fail "$1: the virtual machine does not answer"; }
  in_vm 'ip -br link; ip -br address' | tee "$answers/vm-at-home.txt"
  [ "$(in_vm cat /root/file)" = 'before the move' ] || fail "$1: the virtual machine has another file"
  [ "$(in_vm cat /home/sam/Projects/den/now.txt)" = "$1" ] || { in_vm 'mount; journalctl -b --no-pager | grep -iE "nfs|mount" | tail'; on 'exportfs -v; systemctl status nfs-server --no-pager'; denials; fail "$1: the virtual machine does not see its folder"; }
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
  for part in apps names films shares files vm folder owners den; do try "${part}_at_home" "$1"; done
  denials > /dev/null
  [ "${#broken[@]}" != "$before" ] || result "$1: names, web addresses, apps, shares, the export and the virtual machine work" yes
  say "$1: ${#broken[@]} things are broken so far"
}

# The system image of the server at home, updated through the den and back, with everything working after each start.
home_system_update() {
  local original
  original="$(booted)"
  [[ "$original" =~ ^sha256:[a-f0-9]{64}$ ]] || fail "Cannot identify the installed system"
  system_image_update home second
  everything_at_home_works "After the system update"
  system_image_back home first "$original"
  everything_at_home_works "After going back"
}

power_cut() {
  say "The power goes, without any warning"
  page films /api/notes -H "Authorization: Bearer $films_secret" --data 'just before the cut' > /dev/null || true
  sleep 6
  sudo kill -9 "$(sudo cat "$WORK/pid$VM_SLOT")"; sleep 3
  # shellcheck disable=SC2086
  vm_start home $boot $pools; vm_wait
  apps_at_home "After a power cut"
  for _ in $(seq 30); do page films /api/notes -H "Authorization: Bearer $films_secret" > "$answers/films.json" 2> /dev/null && break; sleep 2; done
  jq -e 'index("just before the cut") != null' "$answers/films.json" > /dev/null || fail "The app has lost what it had saved"
  on 'zpool status -x; btrfs device stats /var/lib/snakeden; journalctl -b -k --no-pager | grep -iE "btrfs|zfs" | tail' | tee "$answers/after-power-cut.txt"
}
ups_shutdown() {
  say "The power goes, and the UPS tells the server"
  local start=$SECONDS pid; pid="$(sudo cat "$WORK/pid$VM_SLOT")"
  on 'upsc ups@localhost; sed -i "s/ups.status: OL/ups.status: OB/" /etc/ups/auto'
  while sudo kill -0 "$pid" 2> /dev/null; do [ $((SECONDS - start)) -lt 420 ] || { on 'journalctl -b --no-pager | grep -iE "nut|ups" | tail -30'; fail "The server stays on without power"; }; sleep 1; done
  result "Shut down by the UPS" "$((SECONDS - start)) seconds after the power went"
  # shellcheck disable=SC2086
  vm_start home $boot $pools; vm_wait
  on 'sed -i "s/ups.status: OB/ups.status: OL/" /etc/ups/auto; systemctl restart nut.target; journalctl -b -1 --no-pager -o cat | grep -E "on battery|power-fail|Journal stopped" | tail -3'
}

# live_writer_start: a program in the server writes numbered files into Projects and waits for each one to be
# on disk. It notes a file only after the write is acknowledged, so what it noted has to stay after a disk is lost.
live_writer_start() {
  on 'rm -rf /mnt/terra/projects/den/live /root/live-acked /root/live-writer /root/live-writer.log /root/live-writer.out /root/live-writer.pid
    mkdir -p /mnt/terra/projects/den/live; sync' || fail "The folder for the live writes is not ready"
  on 'cat > /root/live-writer' <<'SH'
#!/bin/sh
n=0
while :; do
  n=$((n + 1))
  file="/mnt/terra/projects/den/live/$n"
  if printf '%s\n' "$n" > "$file" && sync "$file" \
    && printf '%s\n' "$n" >> /root/live-acked && sync /root/live-acked; then
    :
  else
    printf 'write %s failed\n' "$n" >> /root/live-writer.log
    sleep 0.2
  fi
  sleep 0.05
done
SH
  on 'chmod 755 /root/live-writer; nohup /root/live-writer > /root/live-writer.out 2>&1 < /dev/null & echo $! > /root/live-writer.pid'
}
live_writer_stop() {
  on 'pid="$(cat /root/live-writer.pid 2> /dev/null || true)"
    if [ -n "$pid" ]; then kill "$pid" 2> /dev/null || true; fi
    sleep 1
    if [ -n "$pid" ] && kill -0 "$pid" 2> /dev/null; then kill -9 "$pid" 2> /dev/null || true; fi
    sync'
  on 'cat /root/live-acked' > "$WORK/live-acked.txt"
}
live_acked_count() {
  local count
  if ! count="$(on 'wc -l < /root/live-acked 2> /dev/null || echo 0' 2> /dev/null)"; then count=0; fi
  count="${count//[^0-9]/}"
  echo "${count:-0}"
}
# live_writes_intact WHEN: every file whose write was acknowledged is still there, with the number written in it.
live_writes_intact() {
  local count
  if ! count="$(on 'set -e
    total=0
    while IFS= read -r n; do
      [ "$(cat "/mnt/terra/projects/den/live/$n")" = "$n" ] || { echo "bad file $n"; exit 1; }
      total=$((total + 1))
    done < /root/live-acked
    echo "$total"' 2>&1)"; then
    echo "$count"
    on 'zpool status terra; tail -20 /root/live-writer.log 2> /dev/null; dmesg | tail -20' || true
    fail "$1: writes that were acknowledged did not survive"
  fi
  [ "$count" -gt 0 ] 2> /dev/null || fail "$1: there is no acknowledged write"
  result "$1: acknowledged writes intact" "$count files"
}

# replace_disk: one disk of the mirror dies while data is being written, the server starts with the other one,
# and the owner puts a new one of the same size in its place.
replace_disk() {
  say "A disk of the mirror dies while data is being written"
  local with="$pools" old before after film
  film="$(sha256sum "$WORK/pc/film.mkv" | awk '{print $1}')"
  live_writer_start
  local limit=$((SECONDS + 60))
  until [ "$(live_acked_count)" -ge 10 ]; do
    [ "$SECONDS" -lt "$limit" ] || { on 'cat /root/live-writer.log 2> /dev/null; ls -lan /mnt/terra/projects/den/live | tail' || true; fail "The writes on the pool do not start"; }
    sleep 1
  done
  before="$(live_acked_count)"
  vm_monitor "drive_del terra2" | tee "$answers/live-disk-loss.txt"
  limit=$((SECONDS + 120))
  until on 'zpool status terra' > "$answers/pool-live-loss.txt" 2>&1 \
    && grep -q 'state: DEGRADED' "$answers/pool-live-loss.txt" \
    && [ "$(live_acked_count)" -gt "$before" ]; do
    [ "$SECONDS" -lt "$limit" ] || { cat "$answers/pool-live-loss.txt"; on 'zpool status terra; dmesg | tail -40; tail -20 /root/live-writer.log 2> /dev/null' || true; fail "The pool does not notice the lost disk while the writes go on"; }
    sleep 2
  done
  after="$(live_acked_count)"
  result "Writes acknowledged after the disk was lost" "$((after - before)) files"
  live_writer_stop
  live_writes_intact "With a disk lost while writing"
  [ "$(on sha256sum /mnt/terra/media/films/film.mkv | awk '{print $1}')" = "$film" ] || fail "The films are not the same after the disk was lost"
  result "Reading the films with a disk lost" yes
  everything_at_home_works "With a disk lost while writing"
  try den_shows '[.pools[] | select(.name == "terra") | .condition] == ["degraded"]' 180
  den_state | jq '.pools[] | select(.name == "terra") | {condition, problem, advice, disks}' | tee "$answers/den-without-disk-live.json"

  say "The server starts with one disk of two"
  vm_stop
  pools="$(disk "$WORK/ignis.raw" ignis) $(disk "$WORK/terra1.raw" terra1)"
  # shellcheck disable=SC2086
  vm_start home $boot $pools; vm_wait
  live_writes_intact "After a start with one disk of two"
  on 'zpool status terra' | tee "$answers/pool-without-disk.txt"
  grep -q 'state: DEGRADED' "$answers/pool-without-disk.txt" || fail "The pool is not degraded without a disk"
  everything_at_home_works "With one disk of two"
  try den_shows '[.pools[] | select(.name == "terra") | .condition] == ["degraded"]' 180
  den_state | jq '.pools[] | select(.name == "terra") | {condition, problem, advice, disks}' | tee "$answers/den-without-disk.json"

  say "A new disk in its place"
  vm_stop
  truncate -s 0 "$WORK/terra3.raw"; truncate -s 12G "$WORK/terra3.raw"
  pools="$pools $(disk "$WORK/terra3.raw" terra3)"
  # shellcheck disable=SC2086
  vm_start home $boot $pools; vm_wait
  on 'zpool status terra' | tee "$answers/pool-before-replace.txt"
  old="$(awk '/UNAVAIL|FAULTED|REMOVED/ && / was / { print $1; exit }' "$answers/pool-before-replace.txt")"
  [ -n "$old" ] || old="$(on 'zpool status -P terra' | awk '/UNAVAIL|FAULTED|REMOVED/ { print $1; exit }')"
  [ -n "$old" ] || fail "The pool does not say which disk is gone"
  on "zpool replace terra $old /dev/disk/by-id/virtio-terra3" || fail "The new disk is not taken"
  on 'zpool wait -t resilver,replace terra; zpool scrub -w terra; zpool status terra; zpool get -H compatibility terra' | tee "$answers/pool-new-disk.txt"
  grep -q 'state: ONLINE' "$answers/pool-new-disk.txt" || fail "The pool is not whole again"
  grep -q 'errors: No known data errors' "$answers/pool-new-disk.txt" || fail "The pool has errors with the new disk"
  try den_shows '[.pools[] | select(.name == "terra") | .condition] == ["healthy"]' 180
  live_writes_intact "After replacing the disk"
  everything_at_home_works "With the new disk"
  [ "$pools" != "$with" ] || fail "The new disk is not in use"
  result "A disk of the mirror replaced" yes
}
