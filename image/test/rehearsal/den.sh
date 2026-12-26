# What the owner does with a machine from outside: the web app of the den on the phone, and "snakeden setup"
# over SSH. Source this after world.sh. $answers is a folder for what they show.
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
  local shown="$answers/setup-$way-$round-$2.txt" watcher command="snakeden setup --again"
  if [[ $1 == no ]]; then command="SNAKEDEN_RESTORE=no $command"; fi
  rm -f "$shown"; touch "$shown"
  sign_in "$shown" & watcher=$!
  OUTPUT="$shown" REPO=someone/config READ_TOKEN="$read_token" KEY="$machine_key" RESTORE="$1" COMMAND="$command" \
    SSH="ssh -i $WORK/key -p $VM_PORT -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR root@$VM_HOST" \
    expect "$here/setup.exp" || { on 'cat /etc/resolv.conf; ip route; getent ahosts github.com; curl -sSI https://github.com/ | head -3; env -i PATH="$PATH" git ls-remote https://github.com/x/y; tailscale status; tailscale dns status; snakeden status; snakeden apps; journalctl -b -u snakeden-agent --no-pager | tail -60; docker ps -a; docker logs --tail 30 traefik-traefik-1' || true; denials; fail "Setup has failed"; }
  kill "$watcher" 2> /dev/null || true
  if grep -qF -e "$machine_key" -e "$read_token" "$shown"; then fail "Setup shows a secret"; fi
}
