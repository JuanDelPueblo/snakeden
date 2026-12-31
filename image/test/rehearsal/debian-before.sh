# What rehearse-debian.sh needs before the day: images, the machine with the den, and apps that run on the
# server while it has TrueNAS. Source this after home-before.sh.

# Everything comes from here again in each round, so what a round writes goes into files next to these.
new_round() {
  local file
  for file in cloud boot ignis terra1 terra2; do
    rm -f "${WORK:?}/${file:?}.qcow2"
    qemu-img create -q -f qcow2 -F raw -b "$WORK/$file.raw" "$WORK/$file.qcow2"
  done
  cp "$WORK/home-before.vars" "$WORK/home.vars"
  use_disks qcow2
}
# disk FILE SERIAL, as in lib.sh, for both kinds of files.
disk() { printf -- '-drive if=none,id=%s,format=%s,cache=writeback,discard=unmap,file=%s -device virtio-blk-pci,drive=%s,serial=%s' "$2" "${1##*.}" "$1" "$2" "$2"; }
# use_disks KIND: the disks of the server that the functions of home-before.sh take.
use_disks() {
  boot_file="$WORK/boot.$1"
  boot="$(disk "$boot_file" system)"
  pools="$(disk "$WORK/ignis.$1" ignis) $(disk "$WORK/terra1.$1" terra1) $(disk "$WORK/terra2.$1" terra2)"
}
use_disks raw

# dhcp_gives [ADDRESS]: the address that the router gives the server, or any that is free.
dhcp_gives() {
  : > "$WORK/dhcp-hosts"
  if [ -n "${1:-}" ]; then echo "$home_mac,$1" > "$WORK/dhcp-hosts"; fi
  sudo pkill -HUP --full "conf-fil[e]=$WORK/router.conf" || true
}
dhcp_gives "$home"

# The registry is a program without needs, so it runs without a container.
start_registry() {
  local image=mirror.gcr.io/library/registry@sha256:5632e29d4a6e320ed59c1a137df0eb5180f5902d27f737f7ff0e337b5c4efa04 layer
  if [ ! -x "$WORK/programs/registry" ]; then
    skopeo copy --quiet --override-os linux --override-arch amd64 "docker://$image" "dir:$WORK/programs/registry-image"
    for layer in $(jq -r '.layers[].digest' "$WORK/programs/registry-image/manifest.json"); do
      tar --no-same-owner -xzf "$WORK/programs/registry-image/${layer#*:}" -C "$WORK/programs" bin/registry 2> /dev/null && break
    done
    mv "$WORK/programs/bin/registry" "$WORK/programs/registry"
  fi
  printf 'version: 0.1\nlog: { level: warn }\nstorage: { filesystem: { rootdirectory: %s } }\nhttp: { addr: ":5000" }\n' "$WORK/registry" > "$WORK/registry.yaml"
  "$WORK/programs/registry" serve "$WORK/registry.yaml" > "$WORK/registry.log" 2>&1 &
  curl -fsS --retry 20 --retry-all-errors --retry-delay 1 --output /dev/null http://localhost:5000/v2/ || { cat "$WORK/registry.log"; fail "The registry does not start"; }
}
# get_sops: the installer of SnakeDen gets it from GitHub, which is pretended.
get_sops() {
  local url sum file
  url="$(sed -n 's/^sops=//p' "$top/src/agent/install.sh").amd64"
  sum="$(sed -n 's/^sops_x64=//p' "$top/src/agent/install.sh")"
  file="$world/downloads/${url#https://}"
  mkdir -p "$(dirname "$file")"
  fetch_checked "$file" "$url" "$sum"
}
# GitHub's registry is pretended, so all images that are there have to be here.
get_images() {
  local image name
  make_den
  skopeo copy --quiet --dest-tls-verify=false "dir:$fixture/agent" "docker://$registry/snakeden-agent:0.1.1"
  publish_films v1.0.0 1
  for image in $IMAGES; do
    case "$image" in
      ghcr.io/juandelpueblo/*) continue ;;
      ghcr.io/*) name="${image#*/}" ;;
      # It only sends everybody to GitHub's.
      lscr.io/*) name="${image#*/}"; image="ghcr.io/$name" ;;
      *) continue ;;
    esac
    name="${name%%[:@]*}"
    skopeo copy --quiet --all --preserve-digests --retry-times 3 --dest-tls-verify=false \
      "docker://${image%%[:@]*}@${image##*@}" "docker://localhost:5000/$name"
  done
}

# add_server: the folder of the server in the config repo, with secrets that only its own key opens.
add_server() {
  local file toml="$pc/$server/machine.toml"
  if [ -z "$is_real" ]; then
    add_home_to_repo
  else
    say "The folder of the server in the config repo, with test secrets"
    cp -r "$config" "$pc/$server"
    bun "$here/home-config.ts" secrets "$pc/$server" "$sam_password"
    make_machine_key "$WORK/home.key"
    home_key="$(grep AGE-SECRET-KEY "$WORK/home.key")"
    printf '  - path_regex: ^%s/(backup(\\.env|/[^/]+)|([^/]+/)?secrets(\\.env|/[^/]+))$\n    age: %s\n' "$server" "$(age-keygen -y "$WORK/home.key")" >> "$pc/.sops.yaml"
    # The rehearsal signs in as root, with a key.
    sed -i '/^root_login = false$/d' "$toml"
    # The real virtual machine doesn't fit into this computer.
    sed -i -E '/^\[\[vm\]\]/,/^$/ { s/^cpus = .*/cpus = 1/; s/^memory = .*/memory = "1GiB"/ }' "$toml"
    (
      cd "$pc"
      for file in "$server"/secrets.env "$server"/backup.env "$server"/*/secrets.env; do [ ! -f "$file" ] || sops encrypt --in-place "$file"; done
      for file in "$server"/backup/* "$server"/*/secrets/*; do [ ! -f "$file" ] || sops encrypt --input-type binary --output-type binary --in-place "$file"; done
    )
  fi
  # What Debian leaves to its owner. The lines without a table have to come first.
  if ! grep -q '^\[updates\]' "$toml"; then
    {
      grep -E '^(pools|ports|packages) = ' "$toml"
      printf '\n[updates]\nautomatic = "security"\nsnapshots = 5\n\n[ssh]\npassword_login = false\n\n[firewall]\nincoming = "closed"\n\n'
      grep -vE '^(pools|ports|packages) = ' "$toml"
    } > "$WORK/machine.toml"
    cp "$WORK/machine.toml" "$toml"
  fi
  bun "$top/src/config/check.ts" "$pc" || fail "The config repo has mistakes"
  push "Add the settings for Debian"
}

get_debian() {
  [ -f "$WORK/debian.qcow2" ] || curl -fsSL --retry 5 -o "$WORK/debian.qcow2" "$debian"
  echo "$sum  $WORK/debian.qcow2" | sha512sum --check --quiet
}
# make_guest: like the one in guest.sh, but the guest prepares itself, so nobody has to mount its disk.
make_guest() {
  say "Make the system of the virtual machine"
  local pid
  get_debian
  rm -f "${WORK:?}/guest-maker.vars"
  cp "$WORK/debian.qcow2" "$WORK/guest.qcow2"; qemu-img resize -q "$WORK/guest.qcow2" 10G
  cat > "$WORK/user-data" <<YAML
#cloud-config
disable_root: false
# Otherwise Debian's own user has the number of the owner.
users: []
ssh_authorized_keys: [ "$(cat "$WORK/key.pub")" ]
write_files:
  - path: /root/prepare
    content: |
      set -eux
      apt-get update -q
      DEBIAN_FRONTEND=noninteractive apt-get install -q -y --no-install-recommends nfs-common
      useradd --uid 1000 --gid 100 --create-home sam; mkdir /home/sam/Projects; chown sam:users /home/sam/Projects
      echo "$home:/mnt/terra/projects /home/sam/Projects nfs4 nofail,_netdev,x-systemd.automount 0 0" >> /etc/fstab
      find /etc/netplan -type f -delete
      printf 'network:\n  version: 2\n  ethernets:\n    lan:\n      match: { macaddress: "$vm_mac" }\n      addresses: [ $vm/24 ]\n      routes: [ { to: default, via: $router } ]\n      nameservers: { addresses: [ $router ] }\n' > /etc/netplan/60-lan.yaml
      chmod 600 /etc/netplan/60-lan.yaml
      touch /etc/cloud/cloud-init.disabled
      sed -i -E '/vmlinuz/ s/ (console=ttyS0|earlyprintk=)[^ ]*//g' /boot/grub/grub.cfg
      echo everything is prepared
# The sign-in at the serial port cuts off whatever writes there when it begins.
runcmd: [ "bash /root/prepare > /run/prepared 2>&1; cat /run/prepared > /dev/ttyS0; sync; poweroff" ]
YAML
  cloud-localds "$WORK/guest-seed.img" "$WORK/user-data"
  (
    unset lan
    VM_SLOT=-guest VM_MEMORY=1024 vm_start guest-maker -drive "if=virtio,format=qcow2,file=$WORK/guest.qcow2" -drive "if=virtio,format=raw,readonly=on,file=$WORK/guest-seed.img"
  )
  pid="$(sudo cat "$WORK/pid-guest")"
  for _ in $(seq 300); do sudo kill -0 "$pid" 2> /dev/null || break; sleep 1; done
  if sudo kill -0 "$pid" 2> /dev/null || ! sudo grep -qa '^everything is prepared' "$WORK/guest-maker.log"; then
    sudo tail -c 3000 "$WORK/guest-maker.log"; fail "The system of the virtual machine can't be made"
  fi
}

# trust_debian: a Debian takes the pretended internet for the real one, and so do its containers.
trust_debian() {
  on 'csplit -s -z -f /usr/local/share/ca-certificates/world- -b %02d.crt /dev/stdin "/BEGIN CERT/" "{*}"; update-ca-certificates > /dev/null 2>&1' < "$world/trust.pem"
  on 'cat > /usr/local/sbin/runc-trusting; chmod 755 /usr/local/sbin/runc-trusting' <<'PY'
#!/usr/bin/python3
import json, os, sys
args = sys.argv[1:]
if "create" in args:
    path = os.path.join(args[args.index("--bundle") + 1], "config.json")
    with open(path) as file: config = json.load(file)
    config["mounts"].append({"destination": "/etc/ssl/certs/ca-certificates.crt", "type": "bind", "source": "/etc/ssl/certs/ca-certificates.crt", "options": ["rbind", "ro"]})
    config["process"]["env"].append("NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt")
    with open(path, "w") as file: json.dump(config, file)
os.execvp("runc", ["runc", *args])
PY
  on 'mkdir -p /etc/docker; echo "{ \"runtimes\": { \"trusting\": { \"path\": \"/usr/local/sbin/runc-trusting\" } }, \"default-runtime\": \"trusting\" }" > /etc/docker/daemon.json'
}
# install_docker: from the packages of Docker, as docs/debian.md says.
install_docker() {
  on 'set -e; export DEBIAN_FRONTEND=noninteractive
    apt-get update -q > /dev/null; apt-get install -q -y ca-certificates curl > /dev/null
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL --retry 5 https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
    . /etc/os-release
    echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $VERSION_CODENAME stable" > /etc/apt/sources.list.d/docker.list
    apt-get update -q > /dev/null
    apt-get install -q -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin > /dev/null
    docker version --format "Docker {{.Server.Version}}"'
}
install_tailscale() { on 'curl -fsSL --retry 5 https://tailscale.com/install.sh | sh > /dev/null 2>&1; tailscale version | head -1'; }

# The machine with the den: a rented server with Debian on ext4.
at_cloud() {
  export VM_HOST="$net.10" VM_SLOT=-cloud VM_MEMORY=2560 VM_VARS=cloud
  lan=(-nodefaults -vga std -netdev "tap,id=net,ifname=den0,script=$WORK/plug,downscript=no" -device "virtio-net-pci,netdev=net,mac=$den_mac")
}
make_cloud() {
  say "The machine with the den"
  at_cloud
  # An app that is built there needs more than all of them together later.
  export VM_MEMORY=4096
  rm -f "${WORK:?}/cloud.raw" "${WORK:?}/cloud.vars"
  get_debian; qemu-img convert -O raw "$WORK/debian.qcow2" "$WORK/cloud.raw"; truncate -s 30G "$WORK/cloud.raw"
  printf '#cloud-config\nhostname: cloud\ndisable_root: false\nssh_authorized_keys:\n  - %s\n' "$(cat "$WORK/key.pub")" > "$WORK/user-data"
  cloud-localds "$WORK/cloud-seed.img" "$WORK/user-data"
  # shellcheck disable=SC2046
  vm_start cloud -smp 2 $(disk "$WORK/cloud.raw" system) -drive "if=virtio,format=raw,readonly=on,file=$WORK/cloud-seed.img"
  vm_wait; on 'cloud-init status --wait > /dev/null' || true
  trust_debian; install_docker; install_tailscale
  on "set -e; docker run --rm --entrypoint cat ghcr.io/juandelpueblo/snakeden:0.1.1 dist/agent/install.sh > /root/install.sh; sh /root/install.sh --setup < /dev/null"
  way=cloud round=0; setup no first
  for _ in $(seq 30); do den_login && break; sleep 2; done
  den_shows '.machines[0].online'
  vm_stop
  start_cloud raw
}
# start_cloud KIND: with the disk of this kind.
start_cloud() {
  at_cloud
  # shellcheck disable=SC2046
  vm_start cloud -smp 2 $(disk "$WORK/cloud.$1" system)
  vm_wait
  for _ in $(seq 60); do den_login 2> /dev/null && break; sleep 2; done
  den_shows 'any(.machines[]; .id == "cloud" and .online)' 120
}

# The apps in TrueNAS

# The dataset of SnakeDen's custom app, which keeps everything there. Its web page leaves the usual ports to
# Traefik.
tn_apps=/mnt/ignis/apps/snakeden
truenas_port=81
# Those that build their image wait for somebody who signs in, so they only have files here.
runs_in_truenas() { ! grep -q 'image: local/' "$config/$1/compose.yaml"; }
in_agent() { tn "docker exec ix-snakeden-agent-1 snakeden $*"; }

# join LOGIN COMMAND: pastes the command of the den into a terminal, with the key for secrets, which is typed in.
join() {
  SSH="ssh -i $WORK/key -p $VM_PORT -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR $1@$VM_HOST" \
    COMMAND="$2" KEY="$home_key" expect <<'EXPECT' | tee "$answers/join.txt" || return 1
set timeout 600
spawn -noecho {*}$env(SSH) -tt $env(COMMAND)
expect {
  "stays invisible*:" { send "$env(KEY)\r"; exp_continue }
  timeout { puts "Nothing happens any more"; exit 3 }
  eof
}
exit [lindex [wait] 3]
EXPECT
  if grep -qF "$home_key" "$answers/join.txt"; then fail "Joining shows the key"; fi
}
# join_truenas COMMAND: the command from "Add machine", or from "Set up again" on its page.
join_truenas() {
  # The system takes the pretended internet for the real one. An update or a new installation forgets that.
  tn "grep -q pretended /etc/ssl/certs/ca-certificates.crt || { echo '# pretended'; cat /mnt/ignis/apps/world.pem; } >> /etc/ssl/certs/ca-certificates.crt"
  join truenas_admin "sudo sh -c '$1 --key'" || { tn 'docker logs --tail 40 ix-snakeden-agent-1; docker exec tailscale tailscale status'; fail "TrueNAS does not join"; }
}
truenas_in_den() { den_shows "any(.machines[]; .id == \"$server\" and .online and .system.host == \"container\")" 120; }

# data_of_apps: SnakeDen runs the apps, as docs/truenas.md says, and they write their data themselves, in the
# folders and with the owners that they have on the real server.
data_of_apps() {
  say "The apps in TrueNAS"
  local one app own shown="$answers/tailscale-truenas.txt"
  tnw "
    api pool.dataset.create '{\"name\": \"ignis/apps/snakeden\"}' > /dev/null
    zfs list -H -o name terra/backups 2> /dev/null || api pool.dataset.create '{\"name\": \"terra/backups\", \"share_type\": \"GENERIC\"}' > /dev/null
    # Only this way does TrueNAS write the new ports into the settings of its web server.
    api system.general.update '{\"ui_port\": $truenas_port, \"ui_httpsport\": 444}' > /dev/null; job service.control RESTART http > /dev/null
    # lscr.io sends everybody to ghcr.io, and Docker looks for the authority under the first name.
    mkdir -p /etc/docker/certs.d/ghcr.io /etc/docker/certs.d/lscr.io
    cat > /mnt/ignis/apps/world.pem <<'PEM'
$(cat "$world/trust.pem")
PEM
    cat /etc/ssl/certs/ca-certificates.crt /mnt/ignis/apps/world.pem > /mnt/ignis/apps/trusted.pem
    for name in ghcr.io lscr.io; do cp /mnt/ignis/apps/world.pem /etc/docker/certs.d/\$name/ca.crt; done
    job docker.update '{\"pool\": \"ignis\"}' > /dev/null
    for _ in \$(seq 60); do docker info > /dev/null 2>&1 && break; sleep 2; done; docker version --format 'Docker {{.Server.Version}}'
    # In a dataset with access lists, nobody may set plain permissions. The folders inherit the lists.
    while read -r folder; do [ -d \"\$folder\" ] || { mkdir -p \"\$folder\"; chown 1000:100 \"\$folder\"; }; done <<'LIST'
$FOLDERS
LIST
    if [ -d /mnt/terra/backups/snakeden ]; then chown 65532:65532 /mnt/terra/backups/snakeden; chmod 700 /mnt/terra/backups/snakeden; fi
    # A plain folder with the name that the dataset for the virtual machine gets later.
    mkdir -p /mnt/ignis/vms; echo 'do not hide me' > /mnt/ignis/vms/note.txt
    mkdir -p $tn_apps/apps; chmod 700 $tn_apps $tn_apps/apps"
  for one in $APPS_WITH_DATA; do
    app="${one%|*}" own="${one#*|}"
    tn "d=$tn_apps/apps/$app; mkdir -p \$d/some/files; for i in \$(seq 40); do head -c 5000 /dev/urandom > \$d/some/files/\$i; done
      ln -s files/1 \$d/some/link; chown -hR $own \$d; chmod 750 \$d/some"
  done

  # The app of Tailscale, with "Userspace" off.
  tn "for try in 1 2 3 4; do docker pull --quiet tailscale/tailscale:v1.106.6 && break; sleep 10; done
    docker run --detach --name tailscale --restart unless-stopped --network host --cap-add NET_ADMIN --cap-add NET_RAW --device /dev/net/tun \
      --env TS_USERSPACE=false --env TS_ACCEPT_DNS=false --env TS_STATE_DIR=/var/lib/tailscale --env TS_AUTH_ONCE=true \
      --volume /mnt/ignis/apps/tailscale:/var/lib/tailscale --volume /mnt/ignis/apps/trusted.pem:/etc/ssl/certs/ca-certificates.crt:ro tailscale/tailscale:v1.106.6" > /dev/null
  for _ in $(seq 60); do tn 'docker logs tailscale 2>&1' > "$shown"; grep -q hskey-authreq "$shown" && break; sleep 2; done
  sign_in "$shown"
  for _ in $(seq 60); do tn 'docker exec tailscale tailscale ip -4' > /dev/null 2>&1 && break; sleep 1; done

  tnw "
    cat > /root/snakeden.yaml <<'YAML'
$(sed -e "s|/mnt/tank/apps/snakeden|$tn_apps|" -e 's|snakeden-agent:.*|snakeden-agent:0.1.1|' \
  -e 's|^\( *\)volumes:$|&\n\1  - /mnt/ignis/apps/trusted.pem:/etc/ssl/certs/ca-certificates.crt:ro|' "$top/agent/truenas.yaml")
YAML
    job app.create \"\$(python3 -c 'import json; print(json.dumps({\"app_name\": \"snakeden\", \"custom_app\": True, \"custom_compose_config_string\": open(\"/root/snakeden.yaml\").read()}))')\" > /dev/null
    for _ in \$(seq 30); do docker exec ix-snakeden-agent-1 snakeden version && break; sleep 2; done"
  join_truenas "$(den /api/machines/invite --data "{\"name\": \"$server\"}" | jq -er .command)"
  truenas_in_den
  # TrueNAS gives every new network IPv6 too, and SnakeDen refuses one with other addresses than its own.
  tn 'docker network create --ipv6=false --subnet 172.30.255.0/24 --gateway 172.30.255.1 --ip-range 172.30.255.128/25 proxy > /dev/null
    docker network create --ipv6=false --subnet 172.30.254.0/24 --gateway 172.30.254.1 --ip-range 172.30.254.128/25 den > /dev/null'
  for app in $(apps_in_order); do
    runs_in_truenas "$app" || continue
    fetch_images tn "$app"
    in_agent update "$app" || { tn "docker logs --tail 30 ix-snakeden-agent-1; docker ps -a"; fail "The app $app does not start in TrueNAS"; }
    result "The app $app runs in TrueNAS" yes
  done
  sleep 60
  in_agent apps
  tn 'docker ps --all --format "{{.Names}} {{.Status}}"' | tee "$WORK/answers/truenas-apps.txt"
  if grep -vE ' Up ' "$WORK/answers/truenas-apps.txt"; then tn 'for one in $(docker ps -a -q --filter status=restarting --filter status=exited); do docker logs --tail 20 $one; done'; fail "An app does not run in TrueNAS"; fi
  if [ -z "$is_real" ]; then write_note_in_truenas "written in TrueNAS"; fi
}
# fetch_images RUN APP: a download can stop without an end on a bad line, and nobody is here who starts it again.
fetch_images() {
  local image
  for image in $(sed -n 's/^ *image: *//p' "$config/$2/compose.yaml" | tr -d "\"'" | grep -v '^local/'); do
    "$1" "for _ in 1 2 3 4; do timeout 300 docker pull --quiet '$image' > /dev/null && exit; done; exit 1" || fail "The image $image cannot be downloaded"
  done
}
# The apps that everybody else needs come first.
apps_in_order() { printf '%s\n' $APPS | awk '{ print ($1 ~ /^(dns|pihole)$/ ? 1 : $1 == "traefik" ? 2 : $1 == "authelia" ? 3 : 4) " " $1 }' | sort | cut -d' ' -f2; }
write_note_in_truenas() {
  tn "docker exec films-films-1 bun -e 'const answer = await fetch(\"http://127.0.0.1:8080/api/notes\", { method: \"POST\", headers: { Authorization: \"Bearer \" + process.env.SERVER_SECRET }, body: \"$1\" }); if (!answer.ok) throw new Error(answer.status)'"
}

# containers_in_truenas WHEN: all containers run that ran before. After the way back, the command of the
# runbook starts them, and the den has to let the machine in again, because Debian had its place.
containers_in_truenas() {
  local limit=$((SECONDS + 400)) wanted
  wanted="$(wc -l < "$WORK/answers/truenas-apps.txt")"
  until tn 'docker info > /dev/null 2>&1'; do [ "$SECONDS" -lt "$limit" ] || fail "$1: Docker does not run in TrueNAS"; sleep 3; done
  if [ -f "$answers/before-containers.txt" ]; then tn "docker start $(xargs < "$answers/before-containers.txt")" > /dev/null; fi
  until [ "$(tn 'docker ps --format "{{.Names}} {{.Status}}"' | grep -c ' Up ')" = "$wanted" ]; do
    [ "$SECONDS" -lt "$limit" ] || { tn 'docker ps -a'; fail "$1: not all apps run in TrueNAS"; }
    sleep 5
  done
  # Tailscale is one of these containers, and only it reaches the den.
  until tn "curl -s -o /dev/null --max-time 5 --cacert /mnt/ignis/apps/world.pem https://den.$domain"; do
    [ "$SECONDS" -lt "$limit" ] || { tn 'docker logs --tail 20 tailscale'; fail "$1: TrueNAS does not reach the den"; }
    sleep 3
  done
  if [ -f "$answers/before-containers.txt" ]; then join_truenas "$(invite_again "$server")"; fi
  truenas_in_den
  in_agent apps
  result "$1: the $wanted containers of the apps run in TrueNAS, and the den sees them" yes
}
# stop_truenas: the apps stop first, and before them the program that looks after them. The virtual machine
# follows in leave_truenas.
stop_truenas() {
  say "Stop the apps"
  tn 'docker ps --format "{{.Names}}"' > "$answers/before-containers.txt"
  tn 'docker stop ix-snakeden-agent-1 > /dev/null; docker stop $(docker ps -q) > /dev/null; docker ps -q'
}
