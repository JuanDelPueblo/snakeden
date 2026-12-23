#!/bin/bash
# A rehearsal of the day on which a rented server with Debian becomes a machine with SnakeDen: the way that
# docs/system-image.md and docs/setup.md describe, in a virtual machine, with the internet around it played
# by programs on this computer (rehearsal/world.sh).
#
#   rehearse-vps.sh replace   over the running Debian
#   rehearse-vps.sh rescue    from a rescue system, onto a disk that nobody uses
#
# Each does everything twice, with the same image and the same config repo: once with UEFI, once with BIOS.
# With ROUNDS=1, it's only the first. The first one from a rescue system also has what the owner does in the
# web app in the weeks after that day (rehearsal/weeks.sh).
cd "$(dirname "$0")"; . ./lib.sh; . ./lan.sh; . ./rehearsal/world.sh; . ./rehearsal/weeks.sh
way="$1"
# Whoever waits for this sees in the statuses of the commit how far it is.
say() {
  printf '\n=== [%s s] %s\n' "$SECONDS" "$*"
  if [ -n "${GH_TOKEN:-}" ]; then
    gh api --silent "repos/$GITHUB_REPOSITORY/statuses/$GITHUB_SHA" -f state=pending -f "context=rehearsal/$way" -f "description=$(printf "%s s: %.110s" "$SECONDS" "$*")" || true
  fi
}
answers="$WORK/answers"; mkdir -p "$answers"
# As small as the real one.
export VM_MEMORY=4096
debian=https://cloud.debian.org/images/cloud/trixie/20261217-2695/debian-13-genericcloud-amd64-20261217-2695.qcow2
debian_sum=95353a3ba8480eb3560ccbb6cff82738d9d0fb066cc30fff9ce8d6978468f8cb82d5b935b8f150d3f481f33dba62be6b2236e7a79111e33569762269867a2e42
os=ghcr.io/juandelpueblo/snakeden-os:stable
registry=localhost:5000/juandelpueblo

# timed NAME COMMAND...: does it, and writes down how long it took.
timed() { local name="$1" start=$SECONDS; shift; "$@"; result "$name" "$((SECONDS - start)) seconds"; }
# The den's side of the web app, as the owner's phone uses it.
# den PATH [CURL OPTIONS...]
den() { local path="$1"; shift; phone --fail-with-body -b "$WORK/cookies" -H 'Origin: https://den.example.org' "https://den.example.org$path" "$@"; }
den_login() {
  jq -n --arg password "$den_password" '{$password}' > "$WORK/login.json"
  phone --fail -c "$WORK/cookies.new" -H 'Origin: https://den.example.org' --data "@$WORK/login.json" https://den.example.org/api/login > /dev/null || return 1
  sudo mv "$WORK/cookies.new" "$WORK/cookies"
}
den_state() {
  local events
  # They never end, so curl has to be stopped.
  events="$(den /api/events -N --max-time 3 2> /dev/null || true)"
  sed -n '/^data: /{s///;p;q}' <<< "$events"
}
# den_shows FILTER [SECONDS]: waits until this is true for what the web app shows.
den_shows() {
  local limit=$((SECONDS + ${2:-60}))
  until den_state | jq -e "$1" > /dev/null 2>&1; do
    [ "$SECONDS" -lt "$limit" ] || { den_state | jq -c '{machines: [.machines[] | {id, online, updates: .system.updates}], apps: [.apps[] | {id, state}], operations: .operations[:3]}'; fail "The den does not show it: $1"; }
    sleep 2
  done
}
# den_starts PATH BODY: like a person who presses the button again when the den says that something else is
# still running, such as its look at Git.
den_starts() {
  local answer start=$SECONDS
  until answer="$(den "$1" --data "$2")"; do
    echo "$answer" >&2
    [ "$((SECONDS - start))" -lt 120 ] || fail "The den does not start $1"
    sleep 3
  done
  if [ "$((SECONDS - start))" -gt 2 ]; then result "The den was busy before $1" "$((SECONDS - start)) seconds"  >&2; fi
  echo "$answer"
}
# den_ends PATH BODY: starts a change in the den, waits for its end and prints that.
den_ends() {
  local id found limit=$((SECONDS + 1500))
  id="$(den_starts "$1" "$2" | jq -r .id)" || exit 1
  while :; do
    found="$(den_state | jq -c --arg id "$id" '.operations[] | select(.id == $id and .status != "running")' 2> /dev/null || true)"
    if [ -n "$found" ]; then echo "$found"; return; fi
    [ "$SECONDS" -lt "$limit" ] || fail "The den does not finish $1"
    sleep 3
  done
}
den_does() {
  local end; end="$(den_ends "$1" "$2")"
  [ "$(jq -r .status <<< "$end")" = succeeded ] || fail "The den: $1 $end"
}
notes() { visit notes.example.org/api/notes -H "Authorization: Bearer $server_secret" "$@"; }
# apps_run: what the server shows about its apps.
apps_run() {
  on snakeden apps | tee "$answers/apps.txt"
  for app in traefik snakeden ntfy notes films; do grep -qE "^$app +Running" "$answers/apps.txt" || fail "$app does not run"; done
}

make_images() {
  say "Build the den"
  sudo docker build --quiet --build-arg SNAKEDEN_VERSION=0.1.1 --tag "$registry/snakeden:0.1.1" "$top" > /dev/null
  sudo docker push --quiet "$registry/snakeden:0.1.1"
}
# publish_films TAG VERSION [BROKEN]: a new image of the other app, which is what everybody should use from then on.
publish_films() {
  local folder; folder="$(mktemp -d)"
  cp "$here"/notes/* "$folder/"; write_release "$2" "${3:-}" > "$folder/release.json"
  sudo docker build --quiet --tag "$registry/pretend-films:$1" --tag "$registry/pretend-films:latest" "$folder" > /dev/null
  sudo docker push --quiet "$registry/pretend-films:$1"; sudo docker push --quiet "$registry/pretend-films:latest"
}
# has_weeks ROUND: whether this round has them. They do the same after each way to install.
has_weeks() { [ "$way" = rescue ] && [ "$1" = 1 ]; }
# published VERSION: what the server gets as the newest system.
published() { skopeo copy --quiet --src-tls-verify=false --dest-tls-verify=false "docker://$REGISTRY/$NAME:$1" "docker://$registry/snakeden-os:stable"; }

seed() {
  printf '#cloud-config\nhostname: %s\ndisable_root: false\nssh_authorized_keys:\n  - %s\n' "$1" "$(cat "$WORK/key.pub")" > "$WORK/user-data"
  cloud-localds "$WORK/$1.img" "$WORK/user-data"
}
# trust_world: a Linux takes the pretended internet for the real one.
trust_world() {
  if on test -e /etc/debian_version; then
    on 'cat > /usr/local/share/ca-certificates/world.crt; update-ca-certificates > /dev/null 2>&1' < "$world/ca.pem"
    # Only podman has to find the images. The small system in memory takes this file over.
    printf '[[registry]]\nlocation = "ghcr.io"\ninsecure = true\n' | on 'mkdir -p /etc/containers/registries.conf.d; cat > /etc/containers/registries.conf.d/50-world.conf'
    return
  fi
  on 'cat > /etc/pki/ca-trust/source/anchors/world.pem; update-ca-trust; systemctl restart tailscaled' < "$world/trust.pem"
  # Containers bring certificates of their own, so Docker gives them these.
  on 'mkdir -p /var/opt; cat > /var/opt/runc-trusting; chmod 755 /var/opt/runc-trusting; chcon -t bin_t /var/opt/runc-trusting' <<'PY'
#!/usr/bin/python3
import json, os, sys
args = sys.argv[1:]
if "create" in args:
    path = os.path.join(args[args.index("--bundle") + 1], "config.json")
    with open(path) as file: config = json.load(file)
    config["mounts"].append({"destination": "/etc/ssl/certs/ca-certificates.crt", "type": "bind", "source": "/etc/pki/tls/certs/ca-bundle.crt", "options": ["rbind", "ro"]})
    config["process"]["env"].append("NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt")
    with open(path, "w") as file: json.dump(config, file)
os.execvp("runc", ["runc", *args])
PY
  on 'python3 -c "import json; path=\"/etc/docker/daemon.json\"; config=json.load(open(path)); config.update({\"runtimes\": {\"trusting\": {\"path\": \"/var/opt/runc-trusting\"}}, \"default-runtime\": \"trusting\"}); json.dump(config, open(path, \"w\"))" && systemctl restart docker'
}

old_server() {
  say "The rented server as it is today: Debian, Docker and an app with data"
  rm -f "$WORK/system.raw" "$WORK"/server.vars
  qemu-img convert -O raw "$WORK/debian.qcow2" "$WORK/system.raw"; truncate -s 40G "$WORK/system.raw"
  seed cloud
  # shellcheck disable=SC2046
  vm_start server -smp 2 $(disk "$WORK/system.raw" system) -drive "if=virtio,format=raw,readonly=on,file=$WORK/cloud.img"
  vm_wait
  on 'cloud-init status --wait > /dev/null; free -m; nproc; df -h /; ip -brief address'
  trust_world
  on 'apt-get update -q > /dev/null; DEBIAN_FRONTEND=noninteractive apt-get install -q -y docker.io sqlite3 rsync > /dev/null'
  # Built there from the code, like today.
  git -C "$code" archive v1.0.0 | on docker build --quiet --tag notes:v1.0.0 -
  on "mkdir -p /srv/notes && chown 1000:1000 /srv/notes && echo '{ \"project\": \"old\" }' > /srv/push.json && chmod 644 /srv/push.json
    docker run --detach --name notes --restart unless-stopped --publish 127.0.0.1:8080:8080 --env SERVER_SECRET=$server_secret --env SECRET_FILE=/push.json \
      --volume /srv/push.json:/push.json:ro --volume /srv/notes:/data notes:v1.0.0 > /dev/null"
  sleep 5
  on "for text in 'first note' 'a note with ünïcödé'; do curl -fsS -H 'Authorization: Bearer $server_secret' --data \"\$text\" http://127.0.0.1:8080/api/notes; done"
  # A real one has started more than once. From then on, netplan tells NetworkManager to leave the card alone.
  vm_reboot
  on 'for i in $(seq 300); do head -c 20000 /dev/urandom > /srv/notes/uploads/file-$i; done; chown -R 1000:1000 /srv/notes/uploads; docker logs notes'
}
# choose_release: the owner writes the version into the config that has written the data.
choose_release() {
  local release; release="$(on docker inspect --format '{{.Config.Image}}' notes | cut -d: -f2)"
  sed -i "s|image: local/notes:.*|image: local/notes:$release|" "$pc/cloud/notes/compose.yaml"
  push "Take Notes $release"
}
save_data() {
  say "Copy the data to the owner's computer, with the app stopped"
  rm -rf "$WORK/saved"; mkdir "$WORK/saved"
  on 'docker stop notes > /dev/null; tar --create --gzip --numeric-owner --directory /srv notes' > "$WORK/saved/notes.tar.gz"
  on 'cd /srv/notes; find . -type f -print0 | sort -z | xargs -0 sha256sum' > "$WORK/saved/sums"
  tar --list --gzip --file "$WORK/saved/notes.tar.gz" > /dev/null
  wc -l "$WORK/saved/sums"
}

# wait_for_system NAME BEFORE: until SnakeDen answers in the place of what runs now.
wait_for_system() {
  local limit=$((SECONDS + 900)) now
  until now="$(boot_id)"; [ -n "$now" ] && [ "$now" != "$1" ]; do
    [ "$SECONDS" -lt "$limit" ] || { sudo tail -c 8000 "$WORK"/server.log; fail "SnakeDen does not come"; }
    on 'journalctl -b -u snakeden-replace --no-pager -o cat | tail -40; free -m; findmnt /; nmcli device; udevadm info /sys/class/net/e* | grep -i manage' > "$answers/in-memory.new" 2> /dev/null && mv "$answers/in-memory.new" "$answers/in-memory-$way.txt"
    sleep 5
  done
}
install_over_debian() {
  say "Put SnakeDen in the place of the running Debian"
  local before
  on 'DEBIAN_FRONTEND=noninteractive apt-get install -q -y podman > /dev/null'
  before="$(boot_id)"
  on timeout 1200 podman run --quiet --rm --privileged --pid=host --network=host "$os" /usr/libexec/snakeden/replace-linux --disk /dev/disk/by-id/virtio-system --name cloud
  wait_for_system "$before"
}
make_rescue() {
  say "Make a rescue system: a small Linux that keeps nothing and has little space"
  qemu-img convert -O raw "$WORK/debian.qcow2" "$WORK/rescue.raw"
  seed rescue
  vm_start rescue -smp 2 $(disk "$WORK/rescue.raw" rescue) -drive "if=virtio,format=raw,readonly=on,file=$WORK/rescue.img"
  vm_wait; on 'cloud-init status --wait > /dev/null; df -h /'; vm_stop
}
install_from_rescue() {
  say "Put SnakeDen on the disk from the rescue system"
  local before pid
  # What comes from the provider starts first. It ends when it would start again, like when somebody turns the rescue system off.
  vm_start rescue -smp 2 $(disk "$WORK/system.raw" system) \
    -drive "if=none,id=rescue,format=raw,snapshot=on,file=$WORK/rescue.raw" -device virtio-blk-pci,drive=rescue,serial=rescue,bootindex=0 \
    -drive "if=virtio,format=raw,readonly=on,file=$WORK/rescue.img" -no-reboot
  vm_wait
  on 'cloud-init status --wait > /dev/null; df -h /; lsblk'
  trust_world
  on 'apt-get update -q > /dev/null; DEBIAN_FRONTEND=noninteractive apt-get install -q -y podman > /dev/null; df -h /'
  # The image needs more space than a rescue system has in memory. The disk is empty anyway, so it goes there first.
  on 'set -e; disk=/dev/disk/by-id/virtio-system; for part in $(lsblk --noheadings --list --output MOUNTPOINTS $disk | grep / || true); do umount $part; done; wipefs --all --quiet $disk; mkfs.ext4 -q -F $disk; mkdir -p /var/lib/containers; mount $disk /var/lib/containers'
  on timeout 1200 podman run --quiet --rm --privileged --pid=host --network=host "$os" /usr/libexec/snakeden/replace-linux --disk /dev/disk/by-id/virtio-system --name cloud --rescue
  pid="$(sudo cat "$WORK/pid")"
  say "The rescue system goes on in memory"
  local limit=$((SECONDS + 900))
  while [ "$SECONDS" -lt "$limit" ]; do
    sudo kill -0 "$pid" 2> /dev/null || break
    on 'journalctl -b -u snakeden-replace --no-pager -o cat | tail -40; free -m; findmnt /; nmcli device; udevadm info /sys/class/net/e* | grep -i manage' > "$answers/in-memory.new" 2> /dev/null && mv "$answers/in-memory.new" "$answers/in-memory-$way.txt"
    sleep 5
  done
  if sudo kill -0 "$pid" 2> /dev/null; then
    on 'uptime; systemctl --failed --no-pager; systemctl list-jobs --no-pager; journalctl -b --no-pager | tail -60' || true
    sudo tail -c 8000 "$WORK/rescue.log"; cat "$answers/in-memory-$way.txt"; fail "The rescue system does not finish"
  fi
  rm -f "$WORK/server.vars"
  start_server; vm_wait
}
# shellcheck disable=SC2046
start_server() { vm_start server -smp 2 $(disk "$WORK/system.raw" system); }
look_at_system() {
  on '. /etc/os-release; echo "$PRETTY_NAME"; uname -r; hostname; getenforce; lsblk; findmnt /var/lib/snakeden; ip -brief address; systemctl --failed --no-pager' | tee "$answers/system.txt"
  grep -q '^SnakeDen' "$answers/system.txt" || fail "This is another system"
  grep -qx Enforcing "$answers/system.txt" || fail "SELinux is not on"
  [ "$(on hostname)" = cloud ] || fail "The machine has another name"
  [ -z "$(on systemctl --failed --plain --no-legend)" ] || fail "A service has failed"
  vm_settled
}

data_back() {
  say "Copy the data back"
  # As in docs/setup.md. The archive has the folder itself in it, with its owner.
  on 'mkdir -p -m 700 /var/lib/snakeden/apps && tar -xz --numeric-owner --same-owner -C /var/lib/snakeden/apps' < "$WORK/saved/notes.tar.gz"
  [ "$(on stat -c %u:%g /var/lib/snakeden/apps/notes | xargs)" = 1000:1000 ] || fail "The folder has another owner"
  on 'cd /var/lib/snakeden/apps/notes; find . -type f -print0 | sort -z | xargs -0 sha256sum' > "$WORK/saved/back"
  diff "$WORK/saved/sums" "$WORK/saved/back" || fail "The data is another one"
}
# built_by_hand: what helps when the build of SnakeDen fails. It then takes the image that is there.
built_by_hand() {
  say "Build the image of Notes with Docker itself"
  local release; release="$(sed -n 's|.*image: local/notes:||p' "$pc/cloud/notes/compose.yaml")"
  on "git clone --quiet --branch $release https://x:pretend-code-token@github.com/someone/notes /var/tmp/notes && docker build --quiet --tag local/notes:$release /var/tmp/notes && rm -r /var/tmp/notes"
}
# setup RESTORE [NAME]: the owner answers the questions of "snakeden setup", and signs in to Tailscale in the browser.
setup() {
  say "snakeden setup"
  local shown="$answers/setup-$way-$round-$2.txt" watcher
  rm -f "$shown"; touch "$shown"
  sign_in "$shown" & watcher=$!
  OUTPUT="$shown" REPO=someone/config READ_TOKEN="$read_token" KEY="$machine_key" RESTORE="$1" COMMAND="snakeden setup --again" \
    SSH="ssh -i $WORK/key -p $VM_PORT -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR root@$VM_HOST" \
    expect "$here/setup.exp" || { on 'cat /etc/resolv.conf; ip route; getent ahosts github.com; curl -sSI https://github.com/ | head -3; env -i PATH="$PATH" git ls-remote https://github.com/x/y; tailscale status; tailscale dns status; snakeden status; snakeden apps; journalctl -b -u snakeden-agent --no-pager | tail -60; docker ps -a; docker logs --tail 30 traefik-traefik-1' || true; denials; fail "Setup has failed"; }
  kill "$watcher" 2> /dev/null || true
  if grep -qF -e "$machine_key" -e "$read_token" "$shown"; then fail "Setup shows a secret"; fi
}

everything_works() {
  say "Look at everything, from the phone and from the internet"
  apps_run
  on 'timedatectl show --property Timezone --value' | grep -qx Europe/Berlin || fail "The time zone is another one"
  for _ in $(seq 30); do den_login && break; sleep 2; done
  den_login || { on 'nft list ruleset | grep -v "^#" | head -200; docker logs --tail 30 snakeden-snakeden-1'; fail "The owner cannot log in from the phone"; }
  den_shows '(.machines | length) == 1 and .machines[0].online and ([.apps[] | select(.state == "running")] | length) == 5'
  visit notes.example.org/api/about | tee "$answers/about.json"; echo
  jq -e --arg version "$1" '.version == ($version | tonumber) and .project == "pretend" and .user == 1000 and .client == "10.0.2.2"' "$answers/about.json" > /dev/null || fail "The app does not know its secret, its version or its visitors"
  [ "$(visit mcp.notes.example.org)" = "The bridge" ] || fail "The second address of the app does not answer"
  [ "$(on 'stat -c %a:%u:%g /var/lib/snakeden/secrets/notes/push.json')" = 400:1000:1000 ] || fail "The secret file has another owner"
}
notes_are() {
  notes > "$answers/notes.json"
  [ "$(jq -c . "$answers/notes.json")" = "$(jq -nc '$ARGS.positional' --args "$@")" ] || { cat "$answers/notes.json"; fail "The notes are other ones"; }
  on 'cd /var/lib/snakeden/apps/notes/uploads; ls | wc -l'
}
# connect_radarr: the owner makes a token for an app, and gives it to that app.
connect_radarr() {
  radarr_token="$(on docker exec ntfy-ntfy-1 ntfy token add --label=Radarr apps 2>&1 | grep -oE 'tk_[a-z0-9]{29}')"
}
# message TEXT [TOPIC]
message() {
  say "Radarr sends a message, and the den shows it"
  visit "ntfy.example.org/${2:-apps}" --fail -H "Authorization: Bearer $radarr_token" -H 'Title: Film downloaded' --data "$1" > /dev/null
  visit "ntfy.example.org/${2:-apps}" -o /dev/null -w '%{http_code}' --data x | grep -q 403 || fail "Anybody can send a message"
  message_is_there "$1"
}
message_is_there() {
  for _ in $(seq 30); do den /api/notifications | jq -e --arg text "$1" '[.notifications[] | select(.text == $text or .title == $text)] | length > 0' > /dev/null && return; sleep 2; done
  den /api/notifications | jq -c '.notifications[:5]'; fail "The den does not show the message"
}

outside() {
  say "What a stranger on the internet can do"
  local open six
  six="$(on ip -6 -oneline address show scope global | grep -oE '2001:db8:1:[0-9a-f:]+' | head -1)"
  [ -n "$six" ] || fail "The server has no address with IPv6"
  open="$(sudo nmap -Pn -n -p- --min-rate 3000 --max-retries 2 "$VM_HOST" -oG - | tee "$answers/ports-4.txt" | grep -oE '[0-9]+/open/tcp' | cut -d/ -f1 | xargs)"
  [ "$open" = "22 80 443" ] || fail "Open with IPv4: $open"
  open="$(sudo nmap -6 -Pn -n -p- --min-rate 3000 --max-retries 2 "$six" -oG - | tee "$answers/ports-6.txt" | grep -oE '[0-9]+/open/tcp' | cut -d/ -f1 | xargs)"
  result "Open from outside" "IPv4: 22 80 443, IPv6: $open"
  case "$open" in 22 | "22 80 443") ;; *) fail "Open with IPv6: $open" ;; esac
  code() { visit "$@" -o /dev/null -w '%{http_code}' 2> /dev/null || true; }
  [ "$(code den.example.org)" = 403 ] || fail "The den answers a stranger with $(code den.example.org)"
  [ "$(ADDRESS="[$six]" code den.example.org)" != 200 ] || fail "The den lets a stranger in over IPv6"
  result "The den answers a stranger with" "$(code den.example.org) (IPv4), $(ADDRESS="[$six]" code den.example.org) (IPv6)"
  [ "$(code notes.example.org/api/notes)" = 401 ] || fail "Notes are open to everybody"
  # Somebody who claims to come from Tailscale.
  [ "$(code den.example.org -H 'X-Forwarded-For: 100.64.0.1')" = 403 ] || fail "A header opens the den"
}

updates() {
  say "An update of an app that works"
  release_notes v1.1.0 2
  sed -i 's|local/notes:v1.0.0|local/notes:v1.1.0|' "$pc/cloud/notes/compose.yaml"; push "Update notes"
  timed "Update of an app" on snakeden update notes
  visit notes.example.org/api/about | jq -e '.version == 2' > /dev/null || fail "The new version does not run"
  notes --data 'after the update' > /dev/null

  say "One that breaks the database and then doesn't start"
  release_notes v1.2.0 3 broken
  sed -i 's|local/notes:v1.1.0|local/notes:v1.2.0|' "$pc/cloud/notes/compose.yaml"; push "Update notes once more"
  local start=$SECONDS
  if on snakeden update notes; then fail "A broken version counts as good"; fi
  result "Broken update taken back" "$((SECONDS - start)) seconds"
  visit notes.example.org/api/about | jq -e '.version == 2' > /dev/null || fail "The version before is not back"
  notes_are "${expected[@]}" 'after the update'
  sed -i 's|local/notes:v1.2.0|local/notes:v1.1.0|' "$pc/cloud/notes/compose.yaml"; push "Take the update back"
  expected+=('after the update'); version=2
}
# booted: which version of the system runs.
booted() { on bootc status --json | jq -r .status.booted.image.imageDigest; }
system_update() {
  say "A new version of the system, installed from the den"
  published second
  local old update previous; old="$(booted)"
  den /api/machines/updates/check --data '{"id":"cloud"}'
  den_shows '.machines[0].system.updates.available.id != null'
  update="$(den_state | jq -r '.machines[0].system.updates.available.id')"
  timed "Download of the new system" den_does /api/machines/updates/download "$(jq -nc --arg seen "$update" '{id: "cloud", $seen}')"
  den_shows '.machines[0].system.updates.available.isDownloaded'
  restart_from_den "Restart into the new system" "$(den_state | jq -r '.machines[0].system.updates.available.id')"
  [ "$(booted)" != "$old" ] || fail "The new system does not run"
  vm_settled; everything_works "$version"; notes_are "${expected[@]}"

  say "Back to the version before"
  den_shows '.machines[0].system.previous.id != null'
  previous="$(den_state | jq -r '.machines[0].system.previous.id')"
  den_does /api/machines/go-back "$(jq -nc --arg seen "$previous" '{id: "cloud", $seen}')"
  restart_from_den "Restart into the version before"
  [ "$(booted)" = "$old" ] || fail "The version before does not run"
  vm_settled; everything_works "$version"; notes_are "${expected[@]}"
  published first
}
# restart_from_den NAME [UPDATE]: as the button does it. The den itself runs on this machine.
restart_from_den() {
  local before start=$SECONDS body; before="$(boot_id)"
  body="$(den_state | jq -c --arg update "${2:-}" '{id: "cloud", seen: .machines[0].system.bootId, apps: [.apps[] | select(.state == "running") | .id]} + if $update == "" then {} else {$update} end')"
  den_starts /api/machines/restart "$body"
  vm_wait_new_boot "$before" 400
  for _ in $(seq 60); do den_login 2> /dev/null && break; sleep 2; done
  den_shows '([.apps[] | select(.state == "running")] | length) == 5' 240
  result "$1, until all apps run" "$((SECONDS - start)) seconds"
}

back_up() {
  say "A backup to another place"
  timed "First backup" on snakeden backup Away
  on snakeden backups | tee "$answers/backups.txt"
  sudo du -sh "$world/backups"
}
disk_is_lost() {
  say "The disk of the server is lost. A new one, and everything from the backup"
  vm_stop
  rm -f "$WORK/system.raw" "$WORK/server.vars"; truncate -s 40G "$WORK/system.raw"
  # Nothing runs on it, so the provider's rescue system is the only way in.
  timed "Install on an empty disk from the rescue system" install_from_rescue
  look_at_system; trust_world
  timed "Setup with a restore" setup Away again
  everything_works "$version"
  notes_are "${expected[@]}"
  message_is_there "The film of round $round"
  message "A film after the restore of round $round"
  if has_weeks "$round"; then weeks_are_back; fi
  [ "$(on sha256sum /var/lib/snakeden/apps/snakeden/den-key.json | cut -d' ' -f1)" = "$den_key" ] || fail "The den is another one, and its other machines would not trust it"
}

fetch_programs
curl -fsSL --retry 5 -o "$WORK/debian.qcow2" "$debian"
echo "$debian_sum  $WORK/debian.qcow2" | sha512sum --check
make_images
say "Start the networks"; network
say "Start the pretended internet and the phone"; start_world
write_repo
published first
make_rescue

# What the consoles have said is worth keeping, whatever happens.
trap 'sudo cp "$WORK"/*.log "$answers/" 2> /dev/null; sudo chown -R "$USER" "$answers"' EXIT

for round in $(seq "${ROUNDS:-2}"); do
  # Nobody knows beforehand which of both a rented server has.
  export FIRMWARE=uefi; if [ "$round" = 2 ]; then FIRMWARE=bios; fi
  say "ROUND $round, $way, $FIRMWARE"
  expected=('first note' 'a note with ünïcödé')
  version=1; read_token=pretend-read-token; rm -f "$world/ended-tokens"; own_git
  MAY_CHANGE_WORKFLOWS=yes git -C "$pc" push -q --force origin "$first_commit:main"; git -C "$pc" reset -q --hard "$first_commit"
  sudo rm -rf "$world/backups/cloud"
  only_first_release; publish_films v1.0.0 1
  old_server; choose_release; save_data
  if [ "$way" = rescue ]; then
    vm_stop
    # The rescue system comes from the same image. A real one doesn't share the names of its parts with the disk.
    sgdisk --randomize-guids "$WORK/system.raw" > /dev/null
    timed "Install from the rescue system" install_from_rescue
  else
    timed "Install over the running Debian" install_over_debian
  fi
  look_at_system; trust_world
  data_back
  if [ "$way$round" = replace2 ]; then built_by_hand; fi
  timed "Setup" setup no first
  everything_works 1; notes_are "${expected[@]}"
  connect_radarr; message "The film of round $round"
  outside
  if has_weeks "$round"; then timed "The weeks after the day" weeks; else updates; fi
  system_update
  den_key="$(on sha256sum /var/lib/snakeden/apps/snakeden/den-key.json | cut -d' ' -f1)"
  back_up
  disk_is_lost
  outside
  denials
  vm_stop
  result "Round $round ($way)" passed
done
