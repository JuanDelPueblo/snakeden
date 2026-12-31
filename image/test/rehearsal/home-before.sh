# The server at home as it is before the move: TrueNAS with two pools, shares, an export, a virtual machine
# and the data of apps. And the way back to that. Source this after lib.sh, lan.sh, truenas.sh and guest.sh.
#
#   10.0.2.30   the server
#   10.0.2.31   the virtual machine on it
#   10.0.2.2    this computer, which is the router and also a PC in the same network
home="${HOME_ADDRESS:-10.0.2.30}" home_mac=52:54:00:12:34:30
vm="${GUEST_ADDRESS:-10.0.2.31}" vm_mac="${GUEST_MAC:-52:54:00:12:34:31}"
# The names in the config of the server: its folder, who owns the files, the virtual machine and its disk.
server="${SERVER:-home}" owner="${OWNER:-sam}" vm_name="${GUEST_NAME:-devbox}" vm_disk="${GUEST_DISK:-ignis/devbox-abc123}"
# at_home: what comes next is about this server, and not about another machine.
at_home() {
  export VM_HOST="$home" VM_SLOT=-home VM_MEMORY=6144 VM_VARS=home STOP_SECONDS=300 TRUENAS="$home"
  # Without the CD drive that QEMU adds by itself: its AHCI controller can crash.
  lan=(-nodefaults -vga std -netdev "tap,id=net,ifname=home0,script=$WORK/plug,downscript=no" -device "virtio-net-pci,netdev=net,addr=0x10,mac=$home_mac")
}
# The disk of the system, and those with the pools: one SSD and two hard disks.
boot_file="$WORK/boot.raw"
boot="$(disk "$boot_file" system)"
pools="$(disk "$WORK/ignis.raw" ignis) $(disk "$WORK/terra1.raw" terra1) $(disk "$WORK/terra2.raw" terra2)"

# prepare_vm FOLDER: a virtual machine with a fixed address that mounts a folder of the server, like a real one.
prepare_vm() {
  local root="$1"
  printf 'network:\n  version: 2\n  ethernets:\n    lan:\n      match: { macaddress: "%s" }\n      addresses: [ %s/24 ]\n      routes: [ { to: default, via: %s } ]\n      nameservers: { addresses: [ 8.8.8.8 ] }\n' "$vm_mac" "$vm" "$router" |
    sudo tee "$root/etc/netplan/60-lan.yaml" > /dev/null
  sudo chmod 600 "$root/etc/netplan/60-lan.yaml"
  echo 'network: { config: disabled }' | sudo tee "$root/etc/cloud/cloud.cfg.d/99-lan.cfg" > /dev/null
  echo "$home:/mnt/terra/projects /home/sam/Projects nfs4 nofail,_netdev,x-systemd.automount 0 0" | sudo tee -a "$root/etc/fstab" > /dev/null
  sudo mv "$root/etc/resolv.conf" "$root/etc/resolv.before"
  sudo cp --dereference /run/systemd/resolve/resolv.conf "$root/etc/resolv.conf"
  sudo mount --bind /dev "$root/dev"; sudo mount -t proc proc "$root/proc"
  sudo chroot "$root" /bin/sh -euc 'apt-get update -q > /dev/null
    DEBIAN_FRONTEND=noninteractive apt-get install -q -y --no-install-recommends nfs-common > /dev/null
    useradd --uid 1000 --gid 100 --create-home sam; mkdir /home/sam/Projects; chown sam:users /home/sam/Projects'
  sudo umount "$root/proc" "$root/dev"
  sudo mv "$root/etc/resolv.before" "$root/etc/resolv.conf"
}
in_vm() { VM_USER=root VM_HOST="$vm" on "$@"; }
vm_answers() {
  local limit=$((SECONDS + 400))
  until in_vm true 2> /dev/null; do [ "$SECONDS" -lt "$limit" ] || return 1; sleep 2; done
}

# pc SHARE COMMANDS: a PC in the network, with the share open.
pc() { smbclient --max-protocol="${DIALECT:-SMB3_11}" --user "$owner%$sam_password" "//$home/$1" --command "$2"; }

# In TrueNAS: "field NAME" takes one value out of what "api" says, "show NAME..." takes several out of each of a list.
tn_words='
  field() { python3 -c "import json, sys; print(json.load(sys.stdin)[sys.argv[1]])" "$1"; }
  show() { python3 -c "
import json, sys
for one in json.load(sys.stdin): print(*[str(one.get(name)) for name in sys.argv[1:]])" "$@"; }
'
tnw() { tn "$tn_words$1"; }

# make_home: installs TrueNAS and sets it up like an owner did years ago.
make_home() {
  say "Install TrueNAS on the first disk"
  local size
  for size in ignis:24 terra1:12 terra2:12; do truncate -s 0 "$WORK/${size%:*}.raw"; truncate -s "${size#*:}G" "$WORK/${size%:*}.raw"; done
  cp /usr/share/OVMF/OVMF_VARS_4M.fd "$WORK/home.vars"
  timed "TrueNAS installed" tn_install "$WORK/boot.raw"
  # shellcheck disable=SC2086
  tn_start home $boot $pools; tn_wait
  tn 'api system.version; zfs version; lsblk -o NAME,SIZE,SERIAL; ip -br address' | tee "$answers/truenas-new.txt"

  say "Pools, users and datasets"
  tnw "
    name() { lsblk -dno NAME,SERIAL | awk -v serial=\"\$1\" '\$2 == serial { print \$1 }'; }
    job pool.create '{\"name\": \"ignis\", \"topology\": {\"data\": [{\"type\": \"STRIPE\", \"disks\": [\"'\$(name ignis)'\"]}]}}' > /dev/null
    job pool.create '{\"name\": \"terra\", \"topology\": {\"data\": [{\"type\": \"MIRROR\", \"disks\": [\"'\$(name terra1)'\", \"'\$(name terra2)'\"]}]}}' > /dev/null
    for name in media home home/$owner projects; do api pool.dataset.create '{\"name\": \"terra/'\$name'\", \"share_type\": \"SMB\"}' > /dev/null; done
    api pool.dataset.create '{\"name\": \"ignis/apps\"}' > /dev/null
    users=\"\$(api group.query '[[\"group\", \"=\", \"users\"]]' '{\"get\": true}' | field id)\"
    api user.create '{\"username\": \"$owner\", \"full_name\": \"$owner\", \"uid\": 1000, \"group\": '\$users', \"smb\": true, \"password\": \"$sam_password\"}' > /dev/null
    zfs create -s -V 12G $vm_disk; udevadm settle
    id $owner; getent group users apps; zfs list
  " 2>&1 | tee "$answers/truenas-pools.txt"

  say "A bridge with the address of the server"
  # TrueNAS takes the new network back unless somebody confirms it over the new one, like its web page does.
  tn "
    card=\"\$(ip -4 route show default | awk '{ print \$5; exit }')\"
    api interface.update \"\$card\" '{\"ipv4_dhcp\": false, \"aliases\": []}' > /dev/null
    api interface.create '{\"type\": \"BRIDGE\", \"name\": \"br0\", \"bridge_members\": [\"'\$card'\"], \"ipv4_dhcp\": false, \"aliases\": [{\"address\": \"$home\", \"netmask\": 24}]}' > /dev/null
    api network.configuration.update '{\"hostname\": \"$server\", \"ipv4gateway\": \"$router\", \"nameserver1\": \"$router\"}' > /dev/null
    systemd-run --quiet --on-active=2 midclt call interface.commit '{\"rollback\": true, \"checkin_timeout\": 90}'
  "
  sleep 12; VM_USER=truenas_admin vm_wait 70
  tn 'api interface.checkin; ip -br address; ip route' | tee "$answers/truenas-network.txt"
  grep -E "^br0 .*$home/24" "$answers/truenas-network.txt" || fail "TrueNAS has no bridge"

  say "Shares, an export, and files on them"
  tn "
    for name in media home home/$owner projects; do
      job filesystem.chown '{\"path\": \"/mnt/terra/'\$name'\", \"uid\": 1000, \"gid\": 100, \"options\": {\"recursive\": true}}' > /dev/null
    done
    api sharing.smb.create '{\"name\": \"Media\", \"path\": \"/mnt/terra/media\"}' > /dev/null
    api sharing.smb.create '{\"name\": \"Home\", \"path\": \"/mnt/terra/home/$owner\"}' > /dev/null
    api sharing.smb.create '{\"name\": \"Projects\", \"path\": \"/mnt/terra/projects\"}' > /dev/null
    api sharing.nfs.create '{\"path\": \"/mnt/terra/projects\", \"hosts\": [\"$vm\"], \"mapall_user\": \"$owner\", \"mapall_group\": \"users\"}' > /dev/null
    for service in cifs nfs; do api service.update \$service '{\"enable\": true}' > /dev/null; job service.control START \$service > /dev/null; done
    nfs4xdr_getfacl /mnt/terra/media; stat -c '%A %u:%g %n' /mnt/terra/* /mnt/terra/home/$owner
  " 2>&1 | tee "$answers/truenas-shares.txt"
  sleep 5
  mkdir -p "$WORK/pc"; head -c 30000000 /dev/urandom > "$WORK/pc/film.mkv"; echo 'a letter' > "$WORK/pc/letter.txt"; echo 'int main() {}' > "$WORK/pc/main.c"
  pc Media "mkdir films; cd films; put $WORK/pc/film.mkv film.mkv"
  pc Home "put $WORK/pc/letter.txt letter.txt"
  pc Projects "mkdir den; cd den; put $WORK/pc/main.c main.c"
  tn 'api pool.snapshottask.create "{\"dataset\": \"terra/home\", \"recursive\": true, \"lifetime_value\": 4, \"lifetime_unit\": \"WEEK\", \"naming_schema\": \"auto-%Y-%m-%d_%H-%M\", \"schedule\": {\"minute\": \"0\", \"hour\": \"3\"}}" > /dev/null
    for name in media home projects; do zfs snapshot -r "terra/$name@auto-2026-12-20_03-00"; done'

  data_of_apps

  say "A virtual machine on the pool"
  VM_USER=truenas_admin on 'sudo tee /var/tmp/guest.qcow2 > /dev/null' < "$WORK/guest.qcow2"
  tnw "
    qemu-img convert -n -O raw /var/tmp/guest.qcow2 /dev/zvol/$vm_disk; truncate -s 0 /var/tmp/guest.qcow2; sync
    id=\"\$(api vm.create '{\"name\": \"$vm_name\", \"vcpus\": 1, \"cores\": 1, \"threads\": 1, \"memory\": 1024, \"bootloader\": \"UEFI\", \"autostart\": true, \"cpu_mode\": \"HOST-PASSTHROUGH\"}' | field id)\"
    api vm.device.create '{\"vm\": '\$id', \"order\": 1001, \"attributes\": {\"dtype\": \"DISK\", \"path\": \"/dev/zvol/$vm_disk\", \"type\": \"VIRTIO\"}}' > /dev/null
    api vm.device.create '{\"vm\": '\$id', \"order\": 1002, \"attributes\": {\"dtype\": \"NIC\", \"type\": \"VIRTIO\", \"nic_attach\": \"br0\", \"mac\": \"$vm_mac\"}}' > /dev/null
    api vm.start \$id > /dev/null; api vm.query | show name status
  " 2>&1 | tee "$answers/truenas-vm.txt"
  vm_answers || { tnw 'api vm.query | show name status; journalctl -b --no-pager | tail -30; ls /var/log/libvirt/qemu && { tail -n 20 /var/log/libvirt/qemu/*.log || true; }'; fail "The virtual machine in TrueNAS does not answer"; }
  in_vm 'ip -br link; ip -br address; ls /home/sam/Projects; echo "from the VM" > /home/sam/Projects/den/vm.txt; echo "before the move" > /root/file; sync; ls -lan /home/sam/Projects/den' | tee "$answers/vm-in-truenas.txt"
  truenas_works "At the beginning"
}

# data_of_apps: what the apps have written over the years.
data_of_apps() {
  say "The data of apps"
  tn 'cd /mnt/ignis/apps; mkdir -p dns films/uploads files
    # A plain folder with the name that the dataset for the virtual machine gets later.
    mkdir /mnt/ignis/vms; echo "do not hide me" > /mnt/ignis/vms/note.txt
    python3 - <<PY
import sqlite3
films = sqlite3.connect("films/notes.sqlite")
films.execute("PRAGMA journal_mode = WAL")
films.execute("CREATE TABLE about (version INTEGER)")
films.execute("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL)")
films.execute("INSERT INTO about VALUES (1)")
films.executemany("INSERT INTO notes (text) VALUES (?)", [("first film",), ("a film with ünïcödé",)])
films.commit(); films.close()
PY
    for i in $(seq 200); do head -c 5000 /dev/urandom > films/uploads/$i; done
    mkdir films/logs; echo "an old log" > films/logs/log.txt
    chown -R 568:568 dns; chown -R 568:100 films; chown -R 1000:100 files; ls -lan . films'
}

# truenas_works WHEN: everything in TrueNAS works. After a start, TrueNAS isn't settled for minutes: Samba stops
# and starts again, its own program doesn't answer, or the virtual machine doesn't start ("Domain not found").
# All of that was seen before SnakeDen had touched the machine. So this looks up to four times, and once starts
# TrueNAS anew, like its owner would. What stays broken counts.
truenas_works() {
  local try code
  for try in 1 2 3 4; do
    set +e; (set -e; truenas_checks "$1"); code=$?; set -e
    [ "$code" != 0 ] || return 0
    echo "RETRIED: TrueNAS, look $try, $1"
    if [ "$try" = 2 ]; then
      tn_stop
      # shellcheck disable=SC2086
      tn_start home $boot $pools; tn_wait
    fi
    sleep 30
  done
  fail "$1: TrueNAS does not work"
}
# truenas_checks WHEN: the pools, the shares, the export and the virtual machine in TrueNAS.
# TrueNAS starts it on its own, and sometimes finds no such machine directly after its own start.
vm_runs_in_truenas() { tnw 'for _ in $(seq 20); do api vm.query | show status | grep -q RUNNING && exit 0; sleep 3; done; exit 1'; }
truenas_checks() {
  local limit=$((SECONDS + 180))
  [ "$(tn 'zpool list -H -o name,health' | xargs)" = "boot-pool ONLINE ignis ONLINE terra ONLINE" ] || { tn 'zpool list; zpool import'; fail "$1: the pools are not open"; }
  until pc Media 'ls films/*' 2> /dev/null | grep -q film.mkv; do [ "$SECONDS" -lt "$limit" ] || { pc Media ls || true; fail "$1: the share Media does not answer"; }; sleep 3; done
  # TrueNAS starts Samba again after it has loaded its settings, so an answer from one share is no promise.
  until pc Home 'get letter.txt -' > "$WORK/pc/letter" 2>&1 && grep -q 'a letter' "$WORK/pc/letter"; do
    [ "$SECONDS" -lt "$limit" ] || { cat "$WORK/pc/letter"; tn "tail -20 /var/log/samba4/log.smbd; ls -la /mnt/terra/home/$owner"; fail "$1: the share Home does not work"; }
    echo "RETRIED: the share Home in TrueNAS: $(tail -1 "$WORK/pc/letter")"; sleep 3
  done
  echo "$1" > "$WORK/pc/now.txt"; pc Projects "cd den; put $WORK/pc/now.txt now.txt" || fail "$1: nobody can write into the share Projects"
  # A virtual machine in a virtual machine doesn't always start on the computers of GitHub. That says nothing
  # about the move, so it gets a second start here, in TrueNAS. In SnakeDen, it doesn't.
  { vm_runs_in_truenas && vm_answers; } || {
    echo "RETRIED: the virtual machine in TrueNAS gets a second start"
    tnw 'api vm.query | show name status; { tail -n 20 /var/log/libvirt/qemu/*.log || true; }; id="$(api vm.query "[]" "{\"get\": true}" | field id)"
      job vm.stop "$id" "{\"force\": true}" || true; api vm.start "$id"'
    vm_answers || { tnw 'api vm.query | show name status; { tail -n 20 /var/log/libvirt/qemu/*.log || true; }'; fail "$1: the virtual machine does not answer"; }
  }
  [ "$(in_vm cat /root/file)" = 'before the move' ] || fail "$1: the virtual machine has another file"
  [ "$(in_vm cat /home/sam/Projects/den/now.txt)" = "$1" ] || { in_vm 'mount; journalctl -b --no-pager | grep -i nfs | tail'; fail "$1: the virtual machine does not see its folder"; }
  in_vm "su sam -s /bin/sh -c 'echo vm > /home/sam/Projects/den/vm-now.txt'" || fail "$1: the virtual machine cannot write into its folder"
  result "$1: pools, shares, the export and the virtual machine work in TrueNAS" yes
}

# What is in the pools: datasets and snapshots with their numbers, the sums of all files, and who owns them.
inventory='
  export LC_ALL=C
  zfs get -H -p -o name,property,value guid,volsize -t filesystem,volume,snapshot -r ignis terra | sort
  cd /mnt; find ignis terra -type f -print0 | sort -z | xargs -0 sha256sum
  find ignis terra -printf "%s %U:%G %m %p\n" | sort -k4
'
# leave_truenas: what the owner does in TrueNAS on the day, before the installation, in this order.
leave_truenas() {
  truenas_works "On the day, before anything"
  say "Before the wipe: snapshots, plain permissions, the shares, the guest, the settings and the inventory"
  # Save the old permissions before changing them. Take the VM snapshot only after shutdown.
  tn 'zfs snapshot -r terra@move; zfs list -H -t snapshot -o name' | tee "$answers/truenas-snapshots.txt"
  grep -qx terra@move "$answers/truenas-snapshots.txt" || fail "The shared files have no snapshot to go back to"
  grep -qx "terra/home/$owner@move" "$answers/truenas-snapshots.txt" || fail "The home folder has no snapshot of its files"
  tn "for name in media projects home/$owner; do"'
      job filesystem.setperm "{\"path\": \"/mnt/terra/$name\", \"mode\": \"775\", \"uid\": 1000, \"gid\": 100, \"options\": {\"stripacl\": true, \"recursive\": true, \"traverse\": false}}" > /dev/null
    done
    nfs4xdr_getfacl /mnt/terra/media/films/film.mkv; stat -c "%A %u:%g %n" /mnt/terra/* /mnt/terra/home/* /mnt/terra/media/films/film.mkv /mnt/terra/projects/den/*
  ' 2>&1 | tee "$answers/truenas-plain.txt"
  local limit=$((SECONDS + 180)) plain="plain permissions on the day"
  until pc Media 'ls films/*' > "$WORK/pc/list" 2>&1 && grep -q film.mkv "$WORK/pc/list"; do
    [ "$SECONDS" -lt "$limit" ] || { cat "$WORK/pc/list"; fail "The shares do not work with plain permissions"; }
    echo "RETRIED: the share Media in TrueNAS: $(tail -1 "$WORK/pc/list")"; sleep 3
  done
  until pc Home 'get letter.txt -' > "$WORK/pc/letter" 2>&1 && grep -q 'a letter' "$WORK/pc/letter"; do
    [ "$SECONDS" -lt "$limit" ] || { cat "$WORK/pc/letter"; tn "tail -20 /var/log/samba4/log.smbd; ls -la /mnt/terra/home/$owner"; fail "The share Home does not read with plain permissions"; }
    echo "RETRIED: the share Home with plain permissions: $(tail -1 "$WORK/pc/letter")"; sleep 3
  done
  echo "$plain" > "$WORK/pc/plain.txt"
  until pc Projects "cd den; put $WORK/pc/plain.txt plain-pc.txt" > "$WORK/pc/put" 2>&1; do
    [ "$SECONDS" -lt "$limit" ] || { cat "$WORK/pc/put"; tn 'tail -20 /var/log/samba4/log.smbd; ls -la /mnt/terra/projects/den'; fail "Nobody can write into Projects with plain permissions"; }
    echo "RETRIED: writing into Projects with plain permissions: $(tail -1 "$WORK/pc/put")"; sleep 3
  done
  [ "$(tn 'cat /mnt/terra/projects/den/plain-pc.txt')" = "$plain" ] || fail "The PC did not write what the pool has"
  until [ "$(in_vm cat /home/sam/Projects/den/plain-pc.txt 2> /dev/null)" = "$plain" ]; do
    [ "$SECONDS" -lt "$limit" ] || { in_vm 'mount; ls -lan /home/sam/Projects/den; journalctl -b --no-pager | grep -iE "nfs|mount" | tail' || true; fail "The virtual machine does not see what the PC wrote with plain permissions"; }
    echo "RETRIED: the virtual machine reads Projects with plain permissions"; sleep 2
  done
  until in_vm "su sam -s /bin/sh -c 'echo \"$plain\" > /home/sam/Projects/den/plain-vm.txt'"; do
    [ "$SECONDS" -lt "$limit" ] || { in_vm 'mount; ls -lan /home/sam/Projects/den; journalctl -b --no-pager | grep -iE "nfs|mount" | tail' || true; fail "The virtual machine cannot write into Projects with plain permissions"; }
    echo "RETRIED: the virtual machine writes Projects with plain permissions"; sleep 2
  done
  until pc Projects 'cd den; get plain-vm.txt -' > "$WORK/pc/plain-vm" 2>&1 && grep -qF "$plain" "$WORK/pc/plain-vm"; do
    [ "$SECONDS" -lt "$limit" ] || { cat "$WORK/pc/plain-vm"; fail "A PC does not see what the virtual machine wrote with plain permissions"; }
    echo "RETRIED: the PC reads Projects with plain permissions: $(tail -1 "$WORK/pc/plain-vm")"; sleep 3
  done
  [ "$(tn 'stat -c "%u:%g" /mnt/terra/projects/den/plain-vm.txt')" = 1000:100 ] || fail "The file written by the virtual machine has another owner"
  result "With plain permissions in TrueNAS, the PC and the virtual machine read and write the shares" yes

  say "The virtual machine stops cleanly before the cutover"
  in_vm 'sync; poweroff' || true
  tnw '
    for _ in $(seq 90); do api vm.query | show status | grep -q RUNNING || break; sleep 2; done
    api vm.query | show name status' | tee "$answers/truenas-last.txt"
  grep -q RUNNING "$answers/truenas-last.txt" && fail "The virtual machine does not stop"
  tn 'zfs snapshot -r ignis@move; zfs list -H -t snapshot -o name' | tee -a "$answers/truenas-snapshots.txt"
  grep -qx "$vm_disk@move" "$answers/truenas-snapshots.txt" || fail "The stopped VM has no snapshot"
  save_settings "$WORK/truenas-settings.tar"
  tn '
    zpool get -H compatibility,feature@block_cloning_endian ignis terra 2>&1 | head
    zpool scrub -w ignis; zpool scrub -w terra; zpool status ignis terra' 2>&1 | tee -a "$answers/truenas-last.txt"
  [ "$(grep -c 'errors: No known data errors' "$answers/truenas-last.txt")" = 2 ] || fail "A pool has errors before the move"
  tn "$inventory" > "$answers/inventory-before.txt"
  [ -s "$answers/inventory-before.txt" ] || fail "The inventory before the move is empty"
  grep -q 'terra/media/films/film.mkv' "$answers/inventory-before.txt" || fail "The inventory before the move misses the films"
  grep -q '@move' "$answers/inventory-before.txt" || fail "The inventory before the move misses the snapshots"
  tn_stop
}
# save_settings FILE: "Manage Configuration", "Download File", with "Export Password Secret Seed".
save_settings() {
  local url listing
  url="$(tn 'api core.download config.save "[{\"secretseed\": true, \"root_authorized_keys\": true}]" settings.tar' | python3 -c 'import json, sys; print(json.load(sys.stdin)[1])')"
  curl -fsS --retry 3 -o "$1" "http://$home:${truenas_port:-80}$url"
  [ -s "$1" ] || fail "The file with the settings is empty"
  listing="$(tar -tf "$1")" || fail "The file with the settings cannot be read"
  [ -n "$listing" ] || fail "The file with the settings has no files"
  tar -tvf "$1"
}

# back_to_truenas: TrueNAS on the disk of the system again, and only the file with the settings comes back.
back_to_truenas() {
  say "The way back: TrueNAS on the first disk again, and only the saved settings"
  local start=$SECONDS before
  # shellcheck disable=SC2086
  tn_install "$boot_file" $pools
  # shellcheck disable=SC2086
  tn_start home $boot $pools; tn_wait
  result "The way back: TrueNAS installed again" "$((SECONDS - start)) seconds"
  tn 'zpool list; zpool import' 2>&1 | tee "$answers/truenas-back-empty.txt" || true
  before="$(VM_USER=truenas_admin boot_id)"
  python3 "$HERE/truenas-call.py" restore "$tn_password" "$WORK/truenas-settings.tar"
  VM_USER=truenas_admin vm_wait_new_boot "$before" 600; tn_wait
  result "The way back, until TrueNAS answers with the old settings" "$((SECONDS - start)) seconds"
  tnw 'api system.version; zpool status; api pool.query | show name status; api alert.list | show formatted' | tee "$answers/truenas-back.txt"
}
