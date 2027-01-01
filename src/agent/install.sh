#!/bin/sh
# Adds this machine to SnakeDen. "Add machine" in SnakeDen shows the command that runs this.
#
#   sh -s -- <address> <key>      join
#   sh -s -- <address> <key> --key  the same, and ask for the key for secrets from before
#   sh -s -- <address> --update   replace the program that is already here
#   sh -s -- --setup              only on Debian: get everything for "snakeden setup",
#                                 which makes the first machine with a den of its own
#
# It puts one program into /var/lib/snakeden/bin, which the system then starts by itself.
# On Debian, it first installs the programs that SnakeDen needs, and it never changes Docker or
# removes a package. On TrueNAS, the program runs in a custom app, and this only joins the den.
# "sudo snakeden leave" takes it away again.
set -eu

# Empty, or what the program that belongs to this script says as its version.
# The build of the den fills it in.
wanted=''
shipped=/usr/lib/snakeden/snakeden
# Debian doesn't have SOPS. Its version is the one of SnakeDen's own system.
sops=https://github.com/getsops/sops/releases/download/v3.13.3/sops-v3.13.3.linux
sops_x64=e5bec3346a873ae91d871550f3e698c1aad962aff462a080e40f25fde17fef6b
sops_arm64=53b0abacd38ef1b12a66d6c100956691b9cefce018d91f81e73ddf7438b94d77
folder=/var/lib/snakeden/bin
program=$folder/snakeden
setup=''

main() {
  address='' key='' update='' old_key=''
  for value in "$@"; do
    case $value in
      --update) update=1 ;;
      --setup) setup=1 ;;
      --key) old_key=--key ;;
      http://* | https://*) address=${value%/} ;;
      -*) fail "Unknown option: $value" ;;
      *) key=$value ;;
    esac
  done
  if [ -z "$setup" ] && { [ -z "$address" ] || [ -z "$key$update" ]; }; then
    fail 'Something is missing. Copy the whole command from "Add machine" again.'
  fi

  # The home folder can move to another place on the disk, and nothing works in one that is gone.
  cd /
  check_system
  if [ "$(id -u)" != 0 ]; then
    [ -z "$setup" ] || fail 'Only root can do this. Put "sudo" before "sh".'
    command -v sudo >/dev/null ||
      fail 'Only root can do this. Become root with "su -", and run the same command there.'
    echo "Only root can do this, so sudo may ask for your password."
    # This text may have come through a pipe, so root gets its own copy.
    copy=$(download "$address/agent/install.sh")
    exec sudo sh -c "$copy" install.sh "$@"
  fi
  [ "$system" != truenas ] || join_in_container
  check_owner
  [ "$system" != debian ] || prepare_debian

  if [ "$setup" ]; then
    install_program
    separate_data
    echo "Everything is here. Go on with: sudo snakeden setup"
    return
  fi

  if [ "$update" ]; then
    [ -e /var/lib/snakeden/state.json ] || fail "This machine isn't in SnakeDen yet."
    install_program
    systemctl restart snakeden-agent
    echo "Updated. \"sudo snakeden status\" shows whether it is connected."
    return
  fi

  install_program
  separate_data
  # shellcheck disable=SC2086 # Nothing is not an empty word here.
  exec "$program" join "$address" "$key" $old_key
}

check_system() {
  if [ -e /run/ostree-booted ] && [ -e /usr/share/snakeden/release ]; then
    system=snakeden
    [ -z "$setup" ] || fail 'This system has everything already. Run "sudo snakeden setup".'
  elif command -v midclt >/dev/null; then
    system=truenas
  elif [ -d /run/systemd/system ] && [ "$(release_of ID)" = debian ]; then
    system=debian
    [ "$(release_of VERSION_ID | cut -d . -f 1)" -ge 13 ] 2>/dev/null ||
      fail "SnakeDen needs Debian 13 or a later one."
  else
    fail "SnakeDen can't run on this system. Use Debian 13, TrueNAS with the custom app, or SnakeDen's own system."
  fi
  case $(uname -m) in
    x86_64) processor=x64 ;;
    aarch64) processor=arm64 ;;
    *) fail "SnakeDen has no program for this processor ($(uname -m))." ;;
  esac
  [ "$(date +%Y)" -ge 2026 ] || fail "The clock of this machine is wrong: $(date). Set it and try again."
}

release_of() {
  # shellcheck source=/dev/null
  (. /etc/os-release && eval "echo \"\${$1:-}\"")
}

# The program can't be installed on TrueNAS, because an update would take it away.
join_in_container() {
  [ -z "$setup" ] || fail "The first machine can't run TrueNAS. Set up another one first, and add this one there."
  [ -z "$update" ] || fail "On TrueNAS, change the version of the image in the custom app instead."
  id=$(docker ps --quiet --filter label=io.github.juandelpueblo.snakeden=agent) || id=''
  [ "$id" ] || fail "Install SnakeDen's custom app in TrueNAS first, and start it. docs/truenas.md in SnakeDen's repository explains it."
  [ "$(echo "$id" | wc -l)" = 1 ] || fail "Two custom apps of SnakeDen run here. Stop one of them."
  if [ "$old_key" ]; then
    exec docker exec --interactive --tty "$id" snakeden join "$address" "$key" --key </dev/tty
  fi
  exec docker exec "$id" snakeden join "$address" "$key" </dev/null
}

prepare_debian() {
  docker info >/dev/null 2>&1 </dev/null ||
    fail "Docker isn't here or doesn't run. Install it as https://docs.docker.com/engine/install/debian/ says, and run this again."
  for plugin in compose buildx; do
    docker "$plugin" version >/dev/null 2>&1 </dev/null ||
      fail "Docker has no $plugin. Install the package docker-$plugin-plugin, and run this again."
  done

  missing=''
  need() { command -v "$1" >/dev/null || [ -x "/usr/sbin/$1" ] || missing="$missing $2"; }
  need git git
  need nft nftables
  need restic restic
  need rclone rclone
  # A virtual machine has no disks whose health could be read.
  systemd-detect-virt --quiet || need smartctl smartmontools
  [ "$(stat -f -c %T /var/lib)" != btrfs ] || need btrfs btrfs-progs
  if [ "$missing" ]; then
    echo "Installing$missing"
    packages update
    # shellcheck disable=SC2086 # These are several words.
    packages install $missing
  fi
  command -v sops >/dev/null || install_sops
  # Otherwise nobody would find the program under its name.
  ln -sf "$program" /usr/local/bin/snakeden
}

# It never removes a package, and waits for others that use apt, such as the automatic updates.
packages() {
  DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get -qq -o DPkg::Lock::Timeout=600 \
    -o Dpkg::Use-Pty=0 --no-install-recommends --no-remove -y "$@" </dev/null ||
    fail "apt-get $1 failed, see above."
}

install_sops() {
  echo "Installing SOPS"
  if [ "$processor" = x64 ]; then
    name=amd64 sum=$sops_x64
  else
    name=arm64 sum=$sops_arm64
  fi
  new=$(mktemp /usr/local/bin/.sops.XXXXXX)
  if ! (download "$sops.$name" >"$new") || ! echo "$sum  $new" | sha256sum --check --quiet; then
    rm -f "$new"
    fail "The download of SOPS failed or is damaged. Try again."
  fi
  chmod 0755 "$new"
  mv -f "$new" /usr/local/bin/sops
}

# Without a den, the program comes from the image of the den, which has it for all machines.
program_from_image() {
  image=${SNAKEDEN_IMAGE:-}
  [ "$image" ] || [ "$wanted" ] || fail "Name the image of SnakeDen in SNAKEDEN_IMAGE."
  image=${image:-ghcr.io/juandelpueblo/snakeden:0.1.${wanted#snakeden }}
  docker image inspect "$image" >/dev/null 2>&1 || docker pull --quiet "$image" >&2 </dev/null ||
    fail "Couldn't download $image."
  id=$(docker create "$image")
  docker cp "$id:/app/dist/agent/snakeden-$processor.gz" - | tar -xO || true
  docker rm "$id" >/dev/null
}

install_program() {
  # The image of the system brings a program, which may be the right one.
  for one in "$program" "$shipped"; do
    [ "$wanted" ] && [ -x "$one" ] || continue
    [ "$("$one" version </dev/null 2>/dev/null)" = "$wanted $processor" ] || continue
    [ "$one" != "$program" ] || return 0
    mkdir -p "$folder"
    chmod 0700 /var/lib/snakeden "$folder"
    cp "$one" "$folder/new.program" && chmod 0700 "$folder/new.program" &&
      mv -f "$folder/new.program" "$program" && return 0
  done
  echo "Downloading SnakeDen's program"
  mkdir -p "$folder"
  chmod 0700 /var/lib/snakeden "$folder"
  # The old program stays in place until the new one is complete and has shown that it runs.
  new=$(mktemp "$folder/new.XXXXXX")
  trap 'rm -f "$new" "$new.gz"' EXIT
  # Without this, a shell that is interrupted leaves them there.
  trap 'exit 1' HUP INT TERM
  if [ "$setup" ]; then
    program_from_image >"$new.gz"
  else
    download "$address/agent/program/$processor.gz" >"$new.gz"
  fi
  gzip -dc "$new.gz" >"$new" || fail "The download is damaged. Try again."
  chmod 0700 "$new"
  "$new" version </dev/null || fail "SnakeDen's program doesn't run on this system."
  mv -f "$new" "$program"
  rm -f "$new.gz"
  trap - EXIT HUP INT TERM
}

# On Btrfs, the data of apps gets places of its own. Then the system can go back without it.
separate_data() {
  [ "$system" = debian ] && [ "$(stat -f -c %T /)" = btrfs ] && [ ! -e /var/lib/snakeden/state.json ] || return 0
  echo "Separating the data of apps from the system. Docker stops for a moment."
  mountpoint -q /home || echo "Sign in again when all of this is done, because /home moves too."
  "$program" separate-data </dev/null
}

# Whoever owns one of these folders could put another program there, which then runs as root.
check_owner() {
  for one in /var/lib/snakeden "$folder"; do
    [ ! -e "$one" ] || [ "$(stat -Lc %u "$one")" = 0 ] ||
      fail "$one belongs to another user, for example because something else keeps its data there. Move that to another folder first."
  done
}

download() {
  code=0
  curl -fsSL --retry 3 "$1" </dev/null || code=$?
  [ "$code" != 0 ] || return 0
  [ "$code" != 60 ] ||
    fail "The certificate of $1 isn't trusted here. Maybe the clock of this machine is wrong: $(date)."
  fail "Couldn't download $1."
}

fail() {
  echo "$1" >&2
  exit 1
}

# Nothing has happened until this last line, so half a download does nothing.
main "$@"
