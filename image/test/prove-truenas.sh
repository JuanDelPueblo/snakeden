#!/bin/bash
# A pool goes from the real TrueNAS to a machine from the image and back again.
cd "$(dirname "$0")"; . ./lib.sh; . ./truenas.sh
answers="$WORK/answers"; mkdir -p "$answers"
sudo apt-get install -q -y --no-install-recommends python3-websocket

# The key of the encrypted dataset. It is made now and used only here.
key="$(openssl rand -hex 32)"
data=(); copies=()
for n in 1 2 3 4; do
  truncate -s 4G "$WORK/tank$n.raw"
  data+=($(disk "$WORK/tank$n.raw" "tank$n"))
  copies+=($(disk "$WORK/copy$n.raw" "tank$n"))
done

# Reads all files of the pool and compares them with what was written down.
tn_files() { VM_USER=truenas_admin on "sudo bash -c '$1'"; }
check_files() { "$1" "cd /mnt/tank && sha256sum --check --quiet" < "$2"; }
features() { awk '$2 ~ /^feature@/ {print $3, substr($2, 9)}' "$1" | sort; }
same() { [ "$2" = "$3" ] || fail "$1: expected '$3', got '$2'"; }

# In TrueNAS: import a pool the way its web page does.
tn_import='
  guid="$(job pool.import_find | python3 -c "import json, sys; print(json.load(sys.stdin)[0][\"guid\"])")"
  job pool.import_pool "{\"guid\": \"$guid\"}"
'
tn_export='
  id="$(api pool.query "[[\"name\", \"=\", \"tank\"]]" "{\"get\": true}" | python3 -c "import json, sys; print(json.load(sys.stdin)[\"id\"])")"
  job pool.export "$id" "{\"destroy\": false}"
  if zpool list tank 2> /dev/null; then exit 1; fi
'
tn_unlock="job pool.dataset.unlock tank/secret '{\"datasets\": [{\"name\": \"tank/secret\", \"key\": \"$key\"}]}'"
# as NUMBER COMMAND: runs it as the user with this number. refused COMMAND: it has to fail.
as='
  as() { local id="$1"; shift; setpriv --reuid "$id" --regid "$id" --clear-groups "$@"; }
  refused() { if "$@"; then echo "This was allowed: $*"; exit 1; fi; }
'

say "Install TrueNAS from its CD"
start=$SECONDS
tn_install "$WORK/truenas.raw"
result "TrueNAS installed and prepared" "$((SECONDS - start)) seconds"

say "Make a pool with the middleware of TrueNAS"
tn_start truenas-1 $(disk "$WORK/truenas.raw" system) "${data[@]}"
tn_wait
tn "
  api system.version; uname -r; zfs version; lsblk --output NAME,SIZE,SERIAL
  job pool.create '{\"name\": \"tank\", \"topology\": {\"data\": [{\"type\": \"RAIDZ1\", \"disks\": [\"vdb\", \"vdc\", \"vdd\"]}]}}'
  api pool.dataset.create '{\"name\": \"tank/data\", \"recordsize\": \"1M\"}'
  api pool.dataset.create '{\"name\": \"tank/dedup\", \"deduplication\": \"ON\", \"checksum\": \"BLAKE3\", \"compression\": \"ZSTD\"}'
  api pool.dataset.create '{\"name\": \"tank/share\", \"share_type\": \"SMB\"}'
  api pool.dataset.create '{\"name\": \"tank/secret\", \"encryption\": true, \"inherit_encryption\": false, \"encryption_options\": {\"key\": \"$key\"}}' > /dev/null
  api user.create '{\"username\": \"alice\", \"uid\": 3001, \"full_name\": \"Alice\", \"group_create\": true, \"password_disabled\": true, \"smb\": false}' > /dev/null
" 2>&1 | tee "$answers/truenas-created.txt"

say "Write files, and use what is new in ZFS 2.3"
tn "$as"'
  # Everyone may enter the share. Alice may read by the list of permissions. The mode has no place to say that.
  full="\"type\": \"ALLOW\", \"perms\": {\"BASIC\": \"FULL_CONTROL\"}, \"flags\": {\"BASIC\": \"INHERIT\"}"
  job filesystem.setacl "{\"path\": \"/mnt/tank/share\", \"uid\": 0, \"gid\": 0, \"dacl\": [
    {\"tag\": \"owner@\", \"id\": null, $full},
    {\"tag\": \"USER\", \"id\": 3001, \"type\": \"ALLOW\", \"perms\": {\"BASIC\": \"READ\"}, \"flags\": {\"BASIC\": \"INHERIT\"}},
    {\"tag\": \"everyone@\", \"id\": null, \"type\": \"ALLOW\", \"perms\": {\"BASIC\": \"TRAVERSE\"}, \"flags\": {\"BASIC\": \"NOINHERIT\"}}
  ]}" > /dev/null
  cd /mnt/tank
  echo "only alice and root" > share/plan.txt
  mkdir share/folder; echo "deeper" > share/folder/Notes.txt
  # The other way round: everyone may read this one, but not alice.
  echo "not for alice" > share/not-for-alice.txt
  once="\"flags\": {\"BASIC\": \"NOINHERIT\"}"
  job filesystem.setacl "{\"path\": \"/mnt/tank/share/not-for-alice.txt\", \"dacl\": [
    {\"tag\": \"USER\", \"id\": 3001, \"type\": \"DENY\", \"perms\": {\"BASIC\": \"FULL_CONTROL\"}, $once},
    {\"tag\": \"owner@\", \"id\": null, \"type\": \"ALLOW\", \"perms\": {\"BASIC\": \"FULL_CONTROL\"}, $once},
    {\"tag\": \"everyone@\", \"id\": null, \"type\": \"ALLOW\", \"perms\": {\"BASIC\": \"READ\"}, $once}
  ]}" > /dev/null

  dd if=/dev/urandom of=data/random bs=1M count=200 status=none
  seq 2000000 > data/numbers
  echo "before the snapshot" > data/note
  zfs snapshot tank/data@before
  echo "after the snapshot" > data/note
  head --bytes 20M data/random > secret/random
  head --bytes 40M data/random > dedup/one; cp --reflink=never dedup/one dedup/two
  sync; zpool sync tank
  cp --reflink=always data/random data/clone
  # Names above 255 bytes, records of 16 MiB, and a folder with one large index.
  zfs set longname=on tank/data; echo long > "data/$(printf "n%.0s" $(seq 400))"
  mkdir data/large; zfs create -o recordsize=16M -o mountpoint=/tank/large tank/large; cp data/random large/random
  echo 1048576 > /sys/module/zfs/parameters/zap_micro_max_size
  mkdir data/many; (cd data/many; seq 4000 | xargs touch)
  zpool sync tank
'
tn '
  # A fourth disk makes the raidz wider, which is new in 2.3 as well.
  vdev="$(api pool.query | python3 -c "import json, sys; print(json.load(sys.stdin)[0][\"topology\"][\"data\"][0][\"guid\"])")"
  job pool.attach 1 "{\"target_vdev\": \"$vdev\", \"new_disk\": \"vde\"}"
  zpool status tank
' 2>&1 | tee "$answers/truenas-raidz-expanded.txt"
result "Raidz1 made wider in TrueNAS, from 3 to 4 disks" yes
tn 'cd /mnt/tank; find data dedup large secret share -type f -print0 | sort --zero-terminated | xargs --null sha256sum' > "$WORK/old-files"
grep -v data/many/ "$WORK/old-files" > "$answers/truenas-checksums.txt"
result "Files written in TrueNAS" "$(wc -l < "$WORK/old-files")"
tn 'zpool get -H all tank' > "$answers/truenas-pool-properties.txt"
tn 'zfs get -H -t filesystem -s local,received all tank -r; zfs get -H acltype,aclmode,aclinherit,casesensitivity,xattr,mountpoint -r tank' > "$answers/truenas-dataset-properties.txt"
share_acl='for f in share share/plan.txt share/folder/Notes.txt share/not-for-alice.txt; do echo "# $f"; stat --format %A:%u:%g "$f"; nfs4xdr_getfacl -n "$f"; done'
tn "cd /mnt/tank; $share_acl" | tee "$WORK/acl-old"
cp "$WORK/acl-old" "$answers/truenas-acl-before.txt"
tn "$as"'
  cd /mnt/tank
  as 3001 cat share/plan.txt share/folder/Notes.txt
  refused as 3002 cat share/plan.txt
  refused as 3001 cat share/not-for-alice.txt
  refused chmod 644 share/plan.txt
' 2>&1 | tee -a "$answers/truenas-acl-before.txt"
result "In TrueNAS, the list of permissions lets alice read and nobody else, and chmod is refused" yes
features "$answers/truenas-pool-properties.txt"
result "Features not enabled by TrueNAS" "$(features "$answers/truenas-pool-properties.txt" | awk '$1 == "disabled" {printf "%s ", $2} END {if (!NR) print "none"}')"
for feature in raidz_expansion fast_dedup longname large_microzap block_cloning blake3 encryption; do
  grep -qx "active $feature" <<< "$(features "$answers/truenas-pool-properties.txt")" || result "NOT in use in TrueNAS" "$feature"
done
result "Features in use in TrueNAS" "$(features "$answers/truenas-pool-properties.txt" | awk '$1 == "active" {printf "%s ", $2}')"
tn "$tn_export"
tn_stop

say "Open the pool in a machine from the image"
tag second
install_disk second "$WORK/system.raw"
vm_start den $(disk "$WORK/system.raw" system) "${data[@]}"
vm_wait
on 'zfs version; zpool import' 2>&1 | tee "$answers/truenas-image-first-import.txt"
on 'zpool import -R /mnt -o cachefile=/etc/zfs/zpool.cache tank && zpool status tank && zfs list -r -o name,mounted,mountpoint,used tank' 2>&1 | tee -a "$answers/truenas-image-first-import.txt"
on zfs load-key tank/secret <<< "$key"
on zfs mount tank/secret
check_files on "$WORK/old-files" || fail "Files from TrueNAS differ"
same "The snapshot" "$(on cat /mnt/tank/data/.zfs/snapshot/before/note)" "before the snapshot"
result "All files from TrueNAS are the same in the image, the encrypted ones too" yes

say "Hold back the features that TrueNAS does not have"
on 'zpool get -H all tank' > "$answers/truenas-image-properties-before.txt"
on 'zpool set compatibility=openzfs-2.3-linux tank; zpool status tank; zpool upgrade; zpool upgrade tank' 2>&1 | tee "$answers/truenas-image-upgrade-with-property.txt"
on 'zpool get -H all tank' > "$answers/truenas-image-properties-after.txt"
same "Features after zpool upgrade" "$(features "$answers/truenas-image-properties-after.txt")" "$(features "$answers/truenas-image-properties-before.txt")"
held="$(features "$answers/truenas-image-properties-after.txt" | awk '$1 == "disabled" {printf "%s ", $2}')"
result "With the property, zpool upgrade adds nothing. Still disabled" "$held"

say "Use the pool"
on '
  cd /mnt/tank
  head --bytes 30M /dev/urandom > data/from-image; echo "from the image" > secret/from-image
  cp dedup/one dedup/three; zpool sync tank; cp --reflink=always data/from-image data/from-image-clone
  zfs snapshot tank/data@image; zfs rewrite data/numbers; zfs rewrite -P data/numbers; echo "rewrite -P ends with $?"
' 2>&1 | tee "$answers/truenas-image-writes.txt"

say "Look at the share with a list of permissions"
on "$as"'
  cd /mnt/tank
  zfs get acltype,aclmode,aclinherit,casesensitivity tank/share
  try() { echo "+ $*"; "$@"; echo "  ends with $?"; }
  stat --format "%A %u:%g %n" share share/plan.txt share/folder share/folder/Notes.txt
  try cat share/PLAN.TXT
  try as 3001 cat share/plan.txt
  try as 3002 cat share/plan.txt
  try chmod 644 share/plan.txt
  try getfattr --dump --match - share/plan.txt
  try getfacl share/plan.txt
  try setfacl --modify user:3001:r share/plan.txt
  try zfs get -H -o value acltype tank/share
  echo "written in the image" > share/from-image.txt
  mkdir share/image-folder; echo "also written in the image" > share/image-folder/a.txt
  try chown 3002 share/image-folder/a.txt
  try as 3001 cat share/not-for-alice.txt
  stat --format "%A %u:%g %n" share/from-image.txt share/plan.txt share/image-folder share/folder/Notes.txt
  try as 3001 cat share/from-image.txt
' 2>&1 | tee "$answers/truenas-image-acl.txt" || true

ends() { grep -A2 -F "+ $1" "$answers/truenas-image-acl.txt" | grep -m1 "ends with" | grep -q "with 0" && echo yes || echo no; }
result "In the image, chmod works on the share" "$(ends "chmod 644")"
result "In the image, alice can read what the list allows her" "$(ends "as 3001 cat share/plan.txt")"
result "In the image, alice can read what the list denies her" "$(ends "as 3001 cat share/not-for-alice.txt")"

say "Restart: the pool comes back by itself"
vm_reboot
on 'systemctl status zfs-import-cache.service zfs-mount.service --no-pager; zpool status tank; zpool get altroot,cachefile,compatibility tank; findmnt -t zfs' 2>&1 | tee "$answers/truenas-image-restarted.txt" || true
on 'journalctl --boot --no-pager | grep -i "ordering cycle"' && fail "Services wait for each other in a circle"
on 'test "$(findmnt -n -o SOURCE --target /mnt/tank/data)" = tank/data' || fail "The pool does not come back by itself"
result "After a restart the pool is back under /mnt/tank by itself" yes
result "After a restart the encrypted dataset has its key" "$(on zfs get -H -o value keystatus tank/secret)"
on zfs load-key tank/secret <<< "$key"
on zfs mount tank/secret
check_files on "$WORK/old-files" || fail "Files differ after the restart"
on 'zpool scrub -w tank; zpool status tank' | tee "$answers/truenas-image-scrub.txt"
grep -q 'errors: No known data errors' "$answers/truenas-image-scrub.txt" || fail "The scrub found errors"
result "Scrub in the image" "$(grep scan: "$answers/truenas-image-scrub.txt" | xargs)"
on 'cd /mnt/tank; find data dedup large secret share -type f -print0 | sort --zero-terminated | xargs --null sha256sum' > "$WORK/all-files"
result "Files after writing in the image" "$(wc -l < "$WORK/all-files")"
on 'zpool get -H all tank' > "$answers/truenas-image-properties-export.txt"
on zpool export tank
vm_stop

say "Back to TrueNAS"
tn_start truenas-2 $(disk "$WORK/truenas.raw" system) "${data[@]}"
tn_wait
tn "$tn_import"
tn "$tn_unlock" > /dev/null
check_files tn_files "$WORK/all-files" || fail "Files differ after the way back"
result "Back in TrueNAS: old and new files are the same" yes
tn "cd /mnt/tank; $share_acl" > "$answers/truenas-acl-back.txt"
diff "$WORK/acl-old" "$answers/truenas-acl-back.txt" && result "Back in TrueNAS: the lists of permissions are the same" yes ||
  result "Back in TrueNAS: the lists of permissions changed" "see truenas-acl-back.txt"
tn "$as"'
  cd /mnt/tank
  for f in share/from-image.txt share/image-folder share/image-folder/a.txt; do echo "# $f"; stat --format %A:%u:%g "$f"; nfs4xdr_getfacl -n "$f"; done
  as 3001 cat share/plan.txt share/folder/Notes.txt
  as 3001 cat share/from-image.txt share/image-folder/a.txt || echo "alice cannot read what the image wrote"
  refused as 3002 cat share/plan.txt
  refused as 3001 cat share/not-for-alice.txt
' 2>&1 | tee -a "$answers/truenas-acl-back.txt"
tn 'zpool scrub -w tank; zpool status tank; zpool get -H all tank; api alert.list' | tee "$answers/truenas-back.txt"
grep -q 'errors: No known data errors' "$answers/truenas-back.txt" || fail "The scrub in TrueNAS found errors"
result "Scrub back in TrueNAS" "$(grep scan: "$answers/truenas-back.txt" | xargs)"
tn "$tn_export"
tn_stop

# try_copies NAME: what TrueNAS says about the copies. It never fails.
try_copies() {
  tn_start "truenas-$1" $(disk "$WORK/truenas.raw" system) "${copies[@]}"
  tn_wait
  tn "
    set +e
    echo '# zpool import'; zpool import
    echo '# import in the web interface'
    ( $tn_import ) 2>&1 | tail -5
    if zpool list tank > /dev/null 2>&1; then
      echo '# it opened'; zpool status tank; ( $tn_export )
    else
      echo '# zpool import -R /mnt tank'; zpool import -R /mnt tank
      echo '# zpool import -o readonly=on'
      zpool import -o readonly=on -R /mnt tank && cat /mnt/tank/data/note && zpool export tank
    fi
    true
  " 2>&1 | tee "$answers/truenas-$1.txt"
  tn_stop
  if grep -q '^# it opened' "$answers/truenas-$1.txt"; then result "$2" "opens in TrueNAS"
  elif grep -q '^after the snapshot' "$answers/truenas-$1.txt"; then result "$2" "opens in TrueNAS only for reading"
  else result "$2" "does not open in TrueNAS at all"; fi
}
# change_copies NAME SCRIPT: does something with the copies in the image.
change_copies() {
  vm_start den $(disk "$WORK/system.raw" system) "${copies[@]}"
  vm_wait
  on "zpool import -R /mnt -o cachefile=none tank; $2
    zpool sync tank; zpool get -H all tank | grep -E 'block_cloning_endian|physical_rewrite|dynamic_gang'; zpool export tank" 2>&1 |
    tee "$answers/truenas-$1-made.txt"
  vm_stop
}

say "On copies: upgrade without the property"
for n in 1 2 3 4; do cp --sparse=always "$WORK/tank$n.raw" "$WORK/copy$n.raw"; done
change_copies upgraded 'zpool set compatibility=off tank; zpool status tank; zpool upgrade tank'
try_copies upgraded "Copy after zpool upgrade without the property, new features not used"
change_copies used 'zfs rewrite -P /mnt/tank/data/numbers; cp --reflink=always /mnt/tank/data/random /mnt/tank/data/clone2'
try_copies used "Copy after using physical_rewrite"
# Only by hand: zpool upgrade leaves this feature out. ZFS uses it when free space is in small pieces.
change_copies gang '
  zpool set feature@dynamic_gang_header=enabled tank
  cd /sys/module/zfs/parameters
  old="$(cat metaslab_force_ganging) $(cat metaslab_force_ganging_pct)"
  echo 200000 > metaslab_force_ganging; echo 100 > metaslab_force_ganging_pct
  head --bytes 20M /dev/urandom > /mnt/tank/data/gang; zpool sync tank
  echo "${old% *}" > metaslab_force_ganging; echo "${old#* }" > metaslab_force_ganging_pct; cd /'
try_copies gang "Copy after using dynamic_gang_header"
