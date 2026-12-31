# Everything around the rented server: the internet as setup needs it, the owner's computer and the owner's
# phone. Source this file after lib.sh and lan.sh. It all runs on this computer, in networks of its own.
#
#   10.0.2.0/24, 2001:db8:1::/64   where the server is. This computer is the router, 10.0.2.2.
#   10.99.0.1                      GitHub, ghcr.io, Cloudflare, Let's Encrypt and a place for backups (scripts/setup-world.ts)
#   10.99.0.3                      Tailscale's own server, played by Headscale
#   phone                          a device of the owner, at home in the same network, with a real Tailscale
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
top="$(cd "$here/../../.." && pwd)"
world="$WORK/world"
registry=localhost:5000/juandelpueblo
read_token=pretend-read-token
# The domain of the owner.
domain="${DOMAIN:-example.org}"
# Combined runs share a throwaway den image, config commit and matching credentials.
fixture="$top/artifacts/fixture"
if [ -f "$fixture/config.bundle" ]; then
  backup_password="$(cat "$fixture/backup")"
  sam_password="$(cat "$fixture/sam")"
else
  backup_password="$(openssl rand -hex 12)"
  sam_password="$(openssl rand -hex 10)"
fi
in_world() { sudo ip netns exec world "$@"; }
in_phone() { sudo ip netns exec phone "$@"; }

fetch_checked() { curl -fsSL --retry 5 -o "$1" "$2"; echo "$3  $1" | sha256sum --check --quiet; }
fetch_programs() {
  mkdir -p "$world" "$WORK/programs"; cd "$WORK/programs"
  local github=https://github.com
  fetch_checked pebble.tar.gz $github/letsencrypt/pebble/releases/download/v2.10.3/pebble-linux-amd64.tar.gz 7e33cf3e426b67e9e647c44e8cc91683caa8ab331f7a99e5e27fcee291c4c7e2
  fetch_checked headscale $github/juanfont/headscale/releases/download/v0.29.7/headscale_0.29.7_linux_amd64 e827fc9b12d958bc95b081c4401dd63f8e0471d025b45b508535a920532150a8
  fetch_checked tailscale.tgz https://pkgs.tailscale.com/stable/tailscale_1.106.6_amd64.tgz c5913f5e0ffe507759df6bdc318c6668b808dd798dd48ccdb085403c3b702eb7
  fetch_checked rest-server.tar.gz $github/restic/rest-server/releases/download/v0.14.0/rest-server_0.14.0_linux_amd64.tar.gz 4c9c95bc079a0334e81fad379b19dc5c3353c71c2c88d652cafce2081c2b1c66
  tar xz --no-same-owner -f pebble.tar.gz -C "$world" --strip-components 3 pebble-linux-amd64/linux/amd64/pebble
  tar xz --no-same-owner -f tailscale.tgz --strip-components 1
  tar xz --no-same-owner -f rest-server.tar.gz --strip-components 1
  chmod +x headscale rest-server "$world/pebble"; PATH="$PWD:$PATH"; cd - > /dev/null
}

# network: the server's network, and the ones behind it.
network() {
  sudo apt-get install -q -y --no-install-recommends dnsmasq-base gdisk expect age apache2-utils nmap sqlite3 > /dev/null
  sudo sysctl -q net.ipv4.ip_forward=1 net.ipv6.conf.all.forwarding=1
  sudo ip link add lan0 type bridge
  sudo ip address add "$router/24" dev lan0
  sudo ip -6 address add 2001:db8:1::1/64 dev lan0 nodad
  sudo ip link set lan0 up
  for table in iptables ip6tables; do
    sudo $table -I FORWARD -i lan0 -j ACCEPT; sudo $table -I FORWARD -o lan0 -j ACCEPT
  done
  sudo iptables -t nat -A POSTROUTING -s "$net.0/24" ! -d "$net.0/24" -j MASQUERADE

  sudo ip netns add world
  sudo ip link add world0 type veth peer name world1 netns world
  sudo ip address add 10.99.0.254/24 dev world0; sudo ip link set world0 up
  in_world sh -euc 'ip link set lo up; ip address add 10.99.0.1/24 dev world1; ip link set world1 up
    ip address add 10.99.0.3/32 dev lo; ip address add 1.1.1.1/32 dev lo; ip address add 1.0.0.1/32 dev lo
    ip route add default via 10.99.0.254'
  sudo ip route add 1.1.1.1/32 via 10.99.0.1; sudo ip route add 1.0.0.1/32 via 10.99.0.1

  sudo ip netns add phone
  sudo ip link add phone0 type veth peer name phone1 netns phone
  sudo ip link set phone0 master lan0 up
  in_phone sh -euc "ip link set lo up; ip address add $net.60/24 dev phone1; ip link set phone1 up; ip route add default via $router"
  sudo mkdir -p /etc/netns/phone; echo nameserver 10.99.0.1 | sudo tee /etc/netns/phone/resolv.conf > /dev/null

  # The pretended names come from the pretended name server, all others from the real one.
  {
    printf 'no-hosts\nenable-ra\ndhcp-range=2001:db8:1::,ra-only,64\ncache-size=0\n'
    for name in "$domain" backup.example.net github.com cloudflare.com api.letsencrypt.org ghcr.io controlplane.tailscale.com; do echo "server=/$name/10.99.0.1"; done
  } > "$WORK/router.conf"
  touch "$WORK/dhcp-hosts"
  # In the foreground, it stays the user that it is. In a network of its own, it couldn't become another one.
  sudo dnsmasq --no-daemon --dhcp-leasefile="$WORK/dhcp.leases" --dhcp-hostsfile="$WORK/dhcp-hosts" --conf-file="$WORK/router.conf" --interface=lan0 --bind-interfaces --except-interface=lo --log-facility="$WORK/router.log" \
    --dhcp-range="$net.100,$net.200,1h" --dhcp-authoritative --dhcp-host="$den_mac,$VM_HOST" "${more_hosts[@]/#/--dhcp-host=}" 2> /dev/null &
}

# start_world: the pretended internet. The records of the domain are there already, except for the den's.
start_world() {
  sudo git config --system --replace-all safe.directory '*'
  htpasswd -Bbc "$WORK/backup-users" cloud "$backup_password" 2> /dev/null
  mkdir -p "$world/backups"
  in_world "$WORK/programs/rest-server" --path "$world/backups" --listen 127.0.0.1:8000 --htpasswd-file "$WORK/backup-users" --private-repos > "$WORK/backups.log" 2>&1 &
  for _ in $(seq 50); do in_world curl -s -o /dev/null http://127.0.0.1:8000 && break; sleep 0.2; done
  in_world curl -s -o /dev/null http://127.0.0.1:8000 || { cat "$WORK/backups.log"; fail "The place for backups does not start"; }
  WORLD="$(jq -n --arg registry "http://10.99.0.254:5000" --arg server "$VM_HOST" --arg domain "$domain" '{
    names: { "controlplane.tailscale.com": "10.99.0.3" },
    proxies: { "ghcr.io": $registry, "backup.example.net": "http://127.0.0.1:8000" },
    repos: [ "someone/notes" ],
    real: [ "registry-1.docker.io" ],
    # What the owner gives them. The last two are for when the others have ended.
    tokens: {
      "pretend-write-token": { contents: "write", repos: [ "someone/config" ] },
      "pretend-read-token": { contents: "read", repos: [ "someone/config" ] },
      "pretend-code-token": { contents: "read", repos: [ "someone/notes" ] },
      "pretend-next-write-token": { contents: "write", repos: [ "someone/config" ] },
      "pretend-next-read-token": { contents: "read", repos: [ "someone/config" ] }
    },
    records: [ "notes", "mcp.notes", "ntfy" ] | map({ name: "\(.).\($domain)", type: "A", content: $server })
  }')"
  sudo --preserve-env=WORLD,PATH env "PATH=$PATH" "WORLD=$WORLD" ip netns exec world bun "$top/scripts/setup-world.ts" "$world" "$domain" > "$WORK/world.log" 2>&1 &
  for _ in $(seq 100); do [ -s "$world/trust.pem" ] && break; sleep 0.2; done
  [ -s "$world/trust.pem" ] || { cat "$WORK/world.log"; fail "The pretended internet does not start"; }

  mkdir -p "$WORK/headscale"
  cat > "$WORK/headscale/config.yaml" <<YAML
server_url: https://controlplane.tailscale.com
listen_addr: 10.99.0.3:443
metrics_listen_addr: ""
grpc_listen_addr: 127.0.0.1:50443
noise: { private_key_path: $WORK/headscale/noise.key }
prefixes: { v4: 100.64.0.0/10, v6: "fd7a:115c:a1e0::/48", allocation: sequential }
derp:
  server: { enabled: true, region_id: 999, region_code: home, region_name: Home, verify_clients: false, stun_listen_addr: "10.99.0.3:3478", private_key_path: $WORK/headscale/derp.key, automatically_add_embedded_derp_region: true }
  urls: []
  auto_update_enabled: false
disable_check_updates: true
database: { type: sqlite, sqlite: { path: $WORK/headscale/db.sqlite } }
tls_cert_path: $world/world.pem
tls_key_path: $world/world.key
log: { level: info }
policy: { mode: file, path: "" }
# Like a new network at Tailscale: it knows the names of its devices, and leaves all others to the machine.
dns: { magic_dns: true, base_domain: tail.example.net, override_local_dns: false, nameservers: { global: [] } }
unix_socket: $WORK/headscale/socket
YAML
  in_world "$WORK/programs/headscale" -c "$WORK/headscale/config.yaml" serve > "$WORK/headscale.log" 2>&1 &
  for _ in $(seq 50); do headscale users create owner > /dev/null 2>&1 && break; sleep 0.3; done

  mkdir -p "$WORK/phone"
  # Over D-Bus, it would reach the name service of this computer and change that.
  in_phone env SSL_CERT_FILE="$world/trust.pem" DBUS_SYSTEM_BUS_ADDRESS=unix:path=/dev/null "$WORK/programs/tailscaled" --statedir="$WORK/phone" --socket="$WORK/phone/socket" > "$WORK/phone.log" 2>&1 &
  sleep 2
  phone_tailscale up --accept-dns=false > "$WORK/phone/up" 2>&1 &
  sign_in "$WORK/phone/up"
  for _ in $(seq 60); do phone_tailscale ip -4 > /dev/null 2>&1 && return; sleep 1; done
  cat "$WORK/phone.log" "$WORK/headscale.log"; fail "The phone is not in Tailscale"
}
headscale() { in_world "$WORK/programs/headscale" -c "$WORK/headscale/config.yaml" "$@"; }
phone_tailscale() { in_phone env SSL_CERT_FILE="$world/trust.pem" "$WORK/programs/tailscale" --socket="$WORK/phone/socket" "$@"; }
# sign_in FILE: the owner sees the link of Tailscale there, opens it and signs in.
sign_in() {
  local key='' limit=$((SECONDS + 600))
  until [ -n "$key" ]; do
    [ "$SECONDS" -lt "$limit" ] || { cat "$1" >&2; echo "There is no link of Tailscale" >&2; return 1; }
    sleep 1; key="$(grep -aoE 'hskey-authreq-[A-Za-z0-9_-]+' "$1" 2> /dev/null | tail -1 || true)"
  done
  headscale auth register --user owner --auth-id "$key"
}
# phone URL...: what the owner's phone gets. visit URL...: what anybody on the internet gets.
phone() { in_phone curl -sS --max-time 20 --cacert "$world/trust.pem" "$@"; }
visit() {
  local host="$1"; shift
  curl -sS --max-time 10 --cacert "$world/trust.pem" --resolve "*:443:${ADDRESS:-$VM_HOST}" --resolve "*:80:${ADDRESS:-$VM_HOST}" "https://$host" "$@"
}

# The owner's computer: a clone of the config repo, and the key of the server.
pc="$WORK/config"
in_git="$world/git/someone/config.git"
# What the den writes into Git belongs to root here.
own_git() { sudo chown -R "$USER" "$world/git"; }
push() {
  own_git
  git -C "$pc" add -A
  git -C "$pc" -c user.name=Owner -c user.email=owner@example.com commit -q -m "$1"
  git -C "$pc" push -q origin HEAD:main
}
# Setup imports X25519 identities. Newer versions of age default to a different format.
make_machine_key() {
  local options=()
  if age-keygen --help 2>&1 | grep -q -- '-pq'; then options=(-pq=false); fi
  age-keygen "${options[@]}" -o "$1" 2> /dev/null
  grep -q '^AGE-SECRET-KEY-1' "$1" || fail "The machine key cannot be imported by setup"
}
write_repo() {
  say "Prepare the config repo and encrypted secrets"
  own_git
  git clone -q "$world/git/someone/notes.git" "$code" 2> /dev/null
  cp "$here"/notes/* "$code/"
  git clone -q "$in_git" "$pc" 2> /dev/null
  if [ -f "$fixture/config.bundle" ]; then
    git -C "$pc" fetch -q "$fixture/config.bundle" refs/heads/main
    git -C "$pc" checkout -q -B main FETCH_HEAD
    git -C "$pc" push -qu origin main
    machine_key="$(grep AGE-SECRET-KEY "$fixture/cloud.key")"
    home_key="$(grep AGE-SECRET-KEY "$fixture/home.key")"
    den_password="$(cat "$fixture/password")"
    server_secret="$(cat "$fixture/notes")"
    films_secret="$(cat "$fixture/films")"
    first_commit="$(git -C "$pc" rev-parse HEAD)"
    bun "$top/src/config/check.ts" "$pc" || fail "The shared config repo has mistakes"
    return
  fi
  cp -r "$here/repo/." "$pc/"
  [ "$domain" = example.org ] || grep -rl 'example\.org' "$pc" --exclude-dir=.git | xargs sed -i "s/example\.org/$domain/g"
  # Like "snakeden setup", with the digest of the den.
  sed -i "s|snakeden:0.1.1$|snakeden:0.1.1@$(skopeo inspect --tls-verify=false --format '{{.Digest}}' "docker://$registry/snakeden:0.1.1")|" "$pc/cloud/snakeden/compose.yaml"
  make_machine_key "$WORK/cloud.key"
  machine_key="$(grep AGE-SECRET-KEY "$WORK/cloud.key")"
  printf 'creation_rules:\n  - path_regex: ^cloud/(backup(\\.env|/[^/]+)|([^/]+/)?secrets(\\.env|/[^/]+))$\n    age: %s\n' "$(age-keygen -y "$WORK/cloud.key")" > "$pc/.sops.yaml"
  den_password="$(openssl rand -hex 12)"; server_secret="$(openssl rand -hex 32)"
  local den_token; den_token="tk_$(openssl rand -hex 15 | cut -c1-29)"
  (
    cd "$pc/cloud"
    printf 'ACME_EMAIL=owner@example.com\nCF_DNS_API_TOKEN=pretend-cloudflare-token\n' > traefik/secrets.env
    printf 'DEN_PASSWORD=%s\nDEN_SESSION_KEY=%s\nGITHUB_TOKEN=pretend-write-token\nGITHUB_MACHINES_TOKEN=pretend-read-token\nNTFY_TOKEN=%s\n' \
      "$den_password" "$(openssl rand -hex 32)" "$den_token" > snakeden/secrets.env
    # With its dollar signs, as ntfy prints it.
    printf 'NTFY_PASSWORD_HASH=%s\nNTFY_DEN_TOKEN=%s\n' "$(htpasswd -bnBC 10 '' "$den_password" | tr -d ':\n')" "$den_token" > ntfy/secrets.env
    printf 'SERVER_SECRET=%s\nNOTES_CODE=pretend-code-token\n' "$server_secret" > notes/secrets.env
    printf 'BACKUP_PASSWORD=%s\nBACKUP_REST_USER=cloud\nBACKUP_REST_PASSWORD=%s\n' "$(openssl rand -hex 16)" "$backup_password" > backup.env
    mkdir -p notes/secrets; echo '{ "project": "pretend", "private_key": "only a test" }' > notes/secrets/push.json
    cd ..
    for file in cloud/backup.env cloud/*/secrets.env; do sops encrypt --in-place "$file"; done
    sops encrypt --input-type binary --output-type binary --in-place cloud/notes/secrets/push.json
  )
  bun "$top/src/config/check.ts" "$pc" || fail "The config repo has mistakes"
  push "Add the server"
  first_commit="$(git -C "$pc" rev-parse HEAD)"
}

# The project of the app of notes, which has no finished images.
code="$WORK/notes-code"
# write_release VERSION [BROKEN]
write_release() { jq -n --argjson version "$1" --arg broken "${2:-}" '{$version, broken: ($broken != "")}'; }
# release_notes TAG VERSION [BROKEN]: the project releases another version.
release_notes() {
  own_git
  write_release "$2" "${3:-}" > "$code/release.json"
  git -C "$code" add -A
  git -C "$code" -c user.name=Owner -c user.email=owner@example.com commit -q -m "$1"
  git -C "$code" tag "$1"; git -C "$code" push -q origin HEAD:main "$1"
}
# only_first_release: as it was before this day.
only_first_release() {
  local tag
  own_git
  for tag in $(git -C "$code" tag); do git -C "$code" push -q origin ":refs/tags/$tag"; git -C "$code" tag -d "$tag" > /dev/null; done
  release_notes v1.0.0 1
}

make_den() {
  if [ -d "$fixture/den" ]; then
    skopeo copy --quiet --all --preserve-digests --dest-tls-verify=false "dir:$fixture/den" "docker://$registry/snakeden:0.1.1"
    return
  fi
  say "Build the den"
  sudo docker build --quiet --build-arg SNAKEDEN_VERSION=0.1.1 --tag "$registry/snakeden:0.1.1" "$top" > /dev/null
  sudo docker push --quiet "$registry/snakeden:0.1.1"
}
# publish_films TAG VERSION [BROKEN]: a new image of the other app, which is what everybody should use from then on.
publish_films() {
  local folder
  if [ -d "$fixture/films" ]; then
    skopeo copy --quiet --dest-tls-verify=false "dir:$fixture/films" "docker://$registry/pretend-films:$1"
    return
  fi
  folder="$(mktemp -d)"
  cp "$here"/notes/* "$folder/"; write_release "$2" "${3:-}" > "$folder/release.json"
  sudo docker build --quiet --tag "$registry/pretend-films:$1" --tag "$registry/pretend-films:latest" "$folder" > /dev/null
  sudo docker push --quiet "$registry/pretend-films:$1"; sudo docker push --quiet "$registry/pretend-films:latest"
  rm -r "$folder"
}

# add_home_to_repo: the folder of the server, with secrets that only its own key opens. The owner makes that
# key days before, as the guide for the secrets says.
add_home_to_repo() {
  say "The folder of the server at home in the config repo"
  cp -r "$here/repo-home/." "$pc/"
  make_machine_key "$WORK/home.key"
  home_key="$(grep AGE-SECRET-KEY "$WORK/home.key")"
  printf '  - path_regex: ^home/([^/]+/)?secrets(\\.env|/[^/]+)$\n    age: %s\n' "$(age-keygen -y "$WORK/home.key")" >> "$pc/.sops.yaml"
  films_secret="$(openssl rand -hex 16)"
  (
    cd "$pc"
    printf 'REGISTRY_PASSWORD_GHCR_IO=pretend-images-token\nSHARE_PASSWORD_SAM=%s\n' "$sam_password" > home/secrets.env
    printf 'ACME_EMAIL=owner@example.com\nCF_DNS_API_TOKEN=pretend-cloudflare-token\n' > home/traefik/secrets.env
    printf 'SERVER_SECRET=%s\n' "$films_secret" > home/films/secrets.env
    for file in home/secrets.env home/*/secrets.env; do sops encrypt --in-place "$file"; done
  )
  bun "$top/src/config/check.ts" "$pc" || fail "The config repo has mistakes"
  push "Add the server at home"
}

check_den_digest() {
  local expected
  expected="$(sed -n 's|.*snakeden:0\.1\.1@\(sha256:[a-f0-9]\{64\}\)$|\1|p' "$pc/cloud/snakeden/compose.yaml")"
  [ -n "$expected" ] && [ "$expected" = "$1" ] || fail "The den image differs from the one in Git (expected $expected, got $1)"
}

rehearsal_versions() {
  local image den
  image="$(skopeo inspect --tls-verify=false --format '{{.Digest}}' "docker://$REGISTRY/$NAME:first")"
  den="$(skopeo inspect --tls-verify=false --format '{{.Digest}}' "docker://$registry/snakeden:0.1.1")"
  check_den_digest "$den"
  result "System image" "$image"
  result "Den image" "$den"
  result "Starting config commit" "$(git -C "$pc" rev-parse HEAD)"
}
