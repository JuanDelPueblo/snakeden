# What the owner does with a machine from outside: the web app of the den on the phone, and "snakeden setup"
# over SSH. Source this after world.sh. $answers is a folder for what they show.
# The den's side of the web app, as the owner's phone uses it.
# den PATH [CURL OPTIONS...]
den() { local path="$1"; shift; phone --fail-with-body -b "$WORK/cookies" -H "Origin: https://den.$domain" "https://den.$domain$path" "$@"; }
den_login() {
  jq -n --arg password "$den_password" '{$password}' > "$WORK/login.json"
  phone --fail -c "$WORK/cookies.new" -H "Origin: https://den.$domain" --data "@$WORK/login.json" "https://den.$domain/api/login" > /dev/null || return 1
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
# image_digest VERSION: the digest of the system image with this tag.
image_digest() { skopeo inspect --tls-verify=false --format '{{.Digest}}' "docker://$REGISTRY/$NAME:$1"; }
# The installer stores uncompressed layers, which changes the manifest digest.
# The image config still identifies the build and all uncompressed layers.
check_installed_image() {
  local version="$1" expected actual agent
  expected="$(skopeo inspect --tls-verify=false --raw "docker://$REGISTRY/$NAME:$version" | jq -er '.config.digest')"
  actual="$(on rpm-ostree status --json | jq -er '
    .deployments[] | select(.booted) | .["base-commit-meta"]["ostree.manifest"] | fromjson | .config.digest')"
  [ "$actual" = "$expected" ] || fail "Installed another system: expected config $expected, got $actual"
  result "Installed system image config" "$actual"
  agent="$(on snakeden version)"
  [ "$agent" = "snakeden 1 x64" ] || fail "Expected the agent for test den 0.1.1, got $agent"
  result "Installed agent" "$agent"
}
# published VERSION: what the server gets as the newest system.
published() { skopeo copy --quiet --src-tls-verify=false --dest-tls-verify=false "docker://$REGISTRY/$NAME:$1" "docker://$registry/snakeden-os:stable"; }
# restart_from_den MACHINE NAME [UPDATE]: as the button does it, for one machine. With UPDATE, it comes back
# with that version of the system. It waits until the machine and its apps are back.
restart_from_den() {
  local machine="$1" name="$2" update="${3:-}" before start=$SECONDS body running boot
  before="$(boot_id)"
  body="$(den_state | jq -c --arg id "$machine" --arg update "$update" '
    . as $state
    | ($state.machines[] | select(.id == $id)) as $machine
    | {
        id: $machine.id,
        seen: $machine.system.bootId,
        apps: [$state.apps[] | select(.machineId == $id and .state == "running") | .id]
      }
      + (if $update == "" then {} else {update: $update} end)')"
  running="$(jq -ce '.apps | select(length > 0) | sort' <<< "$body")"
  den_starts /api/machines/restart "$body"
  vm_wait_new_boot "$before" 400
  vm_settled
  boot="$(boot_id)"
  [ -n "$boot" ] || fail "Cannot read the new boot ID"
  for _ in $(seq 60); do den_login 2> /dev/null && break; sleep 2; done
  den_shows "any(.machines[]; .id == \"$machine\" and .online and .system.bootId == \"$boot\")
    and ([.apps[] | select(.machineId == \"$machine\" and .state == \"running\") | .id] | sort) == $running" 240
  result "$name, until all apps run" "$((SECONDS - start)) seconds"
}
# system_image_update MACHINE VERSION: a new version of the system, installed from the den, and the expected
# image runs afterwards.
system_image_update() {
  local machine="$1" version="$2" expected update now
  say "A new version of the system, installed from the den"
  published "$version"
  expected="$(image_digest "$version")"
  den /api/machines/updates/check --data "$(jq -nc --arg id "$machine" '{id: $id}')"
  den_shows ".machines[] | select(.id == \"$machine\") | .system.updates.available.id != null"
  update="$(den_state | jq -r --arg id "$machine" '.machines[] | select(.id == $id) | .system.updates.available.id')"
  timed "Download of the new system" den_does /api/machines/updates/download \
    "$(jq -nc --arg id "$machine" --arg seen "$update" '{id: $id, $seen}')"
  den_shows ".machines[] | select(.id == \"$machine\") | .system.updates.available.isDownloaded"
  update="$(den_state | jq -r --arg id "$machine" '.machines[] | select(.id == $id) | .system.updates.available.id')"
  restart_from_den "$machine" "Restart into the new system" "$update"
  now="$(booted)"
  [ "$now" = "$expected" ] || fail "The new system does not run: expected $expected, got $now"
}
# system_image_back MACHINE VERSION DIGEST: return to the exact deployment that ran before the update.
# VERSION then becomes the newest system again.
system_image_back() {
  local machine="$1" version="$2" expected="$3" previous now
  say "Back to the version before"
  [ "$(booted)" != "$expected" ] || fail "The system never changed"
  den_shows ".machines[] | select(.id == \"$machine\") | .system.previous.id != null"
  previous="$(den_state | jq -r --arg id "$machine" '.machines[] | select(.id == $id) | .system.previous.id')"
  den_does /api/machines/go-back "$(jq -nc --arg id "$machine" --arg seen "$previous" '{id: $id, $seen}')"
  restart_from_den "$machine" "Restart into the version before"
  now="$(booted)"
  [ "$now" = "$expected" ] || fail "The version before does not run: expected $expected, got $now"
  result "Restored system image" "$now"
  published "$version"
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

# setup RESTORE [NAME]: the owner answers the questions of "snakeden setup", and signs in to Tailscale in the browser.
setup() {
  say "snakeden setup"
  local shown="$answers/setup-$way-$round-$2.txt" watcher command="snakeden setup --again" code=0
  if [[ $1 == no ]]; then command="SNAKEDEN_RESTORE=no $command"; fi
  rm -f "$shown"; touch "$shown"
  sign_in "$shown" & watcher=$!
  OUTPUT="$shown" REPO=someone/config READ_TOKEN="$read_token" KEY="$machine_key" RESTORE="$1" COMMAND="$command" \
    SSH="ssh -i $WORK/key -p $VM_PORT -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR root@$VM_HOST" \
    expect "$here/setup.exp" || code=$?
  kill "$watcher" 2> /dev/null || true
  if grep -qF -e "$machine_key" -e "$read_token" "$shown"; then fail "Setup shows a secret"; fi
  if [ "$2" = missing ]; then
    [ "$code" != 0 ] || fail "Setup started a fresh den without its backup"
    grep -qF "The main den couldn't be restored" "$shown" || fail "Setup did not explain the missing backup"
    grep -qF 'SNAKEDEN_RESTORE=no snakeden setup --again' "$shown" || fail "Setup did not tell the owner how to deliberately start fresh"
  elif [ "$code" != 0 ]; then
    on 'cat /etc/resolv.conf; ip route; getent ahosts github.com; curl -sSI https://github.com/ | head -3; env -i PATH="$PATH" git ls-remote https://github.com/x/y; tailscale status; tailscale dns status; snakeden status; snakeden apps; journalctl -b -u snakeden-agent --no-pager | tail -60; docker ps -a; docker logs --tail 30 traefik-traefik-1' || true; denials; fail "Setup has failed"
  fi
}
# invite_again ID: the command from "Set up again", which the den offers once it knows that the machine is gone.
invite_again() {
  den_shows ".machines[] | select(.id == \"$1\") | .canSetUpAgain" 180
  den /api/machines/invite --data "{\"id\": \"$1\"}" | jq -er .command
}
