# A small app with a database on a pool. Source this after lib.sh.
# shellcheck disable=SC2034
system="$(disk "$WORK/system.raw" system)"
data="$(disk "$WORK/one.raw" one) $(disk "$WORK/two.raw" two)"

# PostgreSQL's temporary setup server accepts socket connections, then stops.
# Only the final server listens on the container's loopback address.
postgres_query() { on docker exec "$1" psql -h 127.0.0.1 -U postgres -tAqc "'$2'"; }
wait_for_postgres() {
  local attempt
  for attempt in $(seq 60); do
    if postgres_query "$1" 'select 1' >/dev/null 2>&1; then return; fi
    sleep 1
  done
  on docker logs --tail 20 "$1" || true
  fail "PostgreSQL in $1 did not start"
}

app_rows() { postgres_query notes-db-1 'select count(*) from notes' 2>/dev/null || true; }
# Waits for the app and checks the number of notes.
app_is_back() {
  local start=$SECONDS rows
  until rows="$(app_rows)"; [ -n "$rows" ]; do
    [ $((SECONDS - start)) -lt 180 ] || { on 'docker ps -a; zpool status; mount | grep zfs; docker logs --tail 20 notes-db-1; journalctl -b --no-pager | grep -iE "cycle|zfs|pool"'; fail "The app is not back"; }
    sleep 1
  done
  [ "$rows" = "$1" ] || fail "The app has $rows notes instead of $1"
}
write_note() { postgres_query notes-db-1 'insert into notes values (now())'; }
healthy() {
  [ "$(on zpool list -H -o health tank)" = ONLINE ] || fail "The pool is not there"
  on systemctl is-active --quiet zfs-zed.service || fail "Nothing reports broken disks"
  app_is_back "$1"
  local limit=$((SECONDS + 120))
  until on systemctl is-active --quiet greenboot-healthcheck.service; do
    [ "$SECONDS" -lt "$limit" ] || { on 'journalctl -b -u greenboot-healthcheck --no-pager'; fail "greenboot is not content"; }
    sleep 1
  done
  on /usr/libexec/snakeden/version worked || fail "The machine does not remember that this version works"
}
kernel() { on uname -r; }
status() { on bootc status --json > "$answers/$1.json"; }
received() { on 'cat /sys/class/net/e*/statistics/rx_bytes' | head -1; }
allow_test_registry() {
  printf '[[registry]]\nlocation = "10.0.2.2:5000"\ninsecure = true\n' | on 'cat > /etc/containers/registries.conf.d/50-test.conf'
}

make_pool_and_app() {
  say "Make a pool that TrueNAS 25.10 could open, and an app with its data on it"
  on zpool create -R /mnt -o cachefile=/etc/zfs/zpool.cache -o compatibility=openzfs-2.3-linux -o ashift=12 \
  -O compression=lz4 -O xattr=sa -O acltype=posix -O atime=off -O mountpoint=/tank \
  tank mirror /dev/disk/by-id/virtio-one /dev/disk/by-id/virtio-two
  on 'zfs create tank/notes && cat > /mnt/tank/notes/compose.yaml' <<'YAML'
name: notes
services:
  db:
    image: mirror.gcr.io/library/postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5
    restart: unless-stopped
    environment: { POSTGRES_HOST_AUTH_METHOD: trust }
    ports: ["5432:5432"]
    volumes: ["/mnt/tank/notes/data:/var/lib/postgresql"]
YAML
  on 'docker compose --progress quiet -f /mnt/tank/notes/compose.yaml up -d --wait 2>&1 | tail -3; docker ps'
  wait_for_postgres notes-db-1
  postgres_query notes-db-1 'create table notes (at timestamptz)'
  write_note
  app_is_back 1
}
