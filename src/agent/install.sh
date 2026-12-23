#!/bin/sh
# Adds this machine to SnakeDen. "Add machine" in SnakeDen shows the command that runs this.
#
#   sh -s -- <address> <key> [--yes]   join, and with --yes don't ask anything
#   sh -s -- <address> --update        replace the program that is already here
#
# It installs smartmontools, Docker if you agree, and one program in /var/lib/snakeden/bin, which systemd
# starts. "sudo snakeden-helper leave" takes the program away again.
set -eu

folder=/var/lib/snakeden/bin
program=$folder/snakeden-helper

main() {
  address='' key='' update='' yes=''
  for value in "$@"; do
    case $value in
      --yes) yes=1 ;;
      --update) update=1 ;;
      http://* | https://*) address=${value%/} ;;
      -*) fail "Unknown option: $value" ;;
      *) key=$value ;;
    esac
  done
  if [ -z "$address" ] || [ -z "$key$update" ]; then
    fail 'Something is missing. Copy the whole command from "Add machine" again.'
  fi

  check_system
  if [ "$(id -u)" != 0 ]; then
    command -v sudo >/dev/null ||
      fail 'This needs root. Become root with "su -", and run the same command there.'
    echo "This needs root, so sudo may ask for your password."
    # This text may have come through a pipe, so root gets its own copy.
    copy=$(download "$address/helper/install.sh")
    exec sudo sh -c "$copy" install.sh "$@"
  fi
  check_owner

  if [ "$update" ]; then
    [ -e /var/lib/snakeden/state.json ] || fail "This machine isn't in SnakeDen yet."
    install_program
    systemctl restart snakeden-helper
    echo "Updated. \"sudo snakeden-helper status\" shows whether it is connected."
    return
  fi

  # First, because it may ask.
  install_docker
  install_tools
  install_program
  exec "$program" join "$address" "$key"
}

check_system() {
  [ -d /run/systemd/system ] || fail "This machine doesn't run systemd."
  case $(uname -m) in
    x86_64) processor=x64 ;;
    aarch64) processor=arm64 ;;
    *) fail "SnakeDen has no program for this processor ($(uname -m))." ;;
  esac
  [ "$(date +%Y)" -ge 2026 ] || fail "The clock of this machine is wrong: $(date). Set it and try again."
  command -v curl >/dev/null || command -v wget >/dev/null ||
    fail "Install curl first."

  # On a system that is one image, /usr can't be changed.
  image=''
  if [ -e /run/ostree-booted ] || findmnt -no OPTIONS -T /usr | tr , '\n' | grep -qx ro; then
    image=1
  elif ! command -v apt-get >/dev/null; then
    fail "This works only on Debian and on system images made from it."
  fi
}

install_tools() {
  if command -v smartctl >/dev/null || [ -x /usr/sbin/smartctl ]; then return; fi
  [ -z "$image" ] || fail "Add the package smartmontools to the image of this system first."
  echo "Installing smartmontools, which reads the health of disks"
  packages update
  packages install smartmontools
}

# Without Docker, the machine still joins, but it can't run apps.
install_docker() {
  if command -v docker >/dev/null; then
    if docker --version 2>/dev/null | grep -qi podman; then
      echo "The command docker belongs to Podman here, so apps can't run on this machine. To change that, remove podman-docker and run this again."
      return
    fi
    # Docker is fine from any source.
    docker_works || systemctl enable --now docker.service </dev/null || true
    docker_works || echo "Docker is installed but doesn't work. See \"systemctl status docker\"."
    return
  fi
  if [ "$image" ]; then
    echo "Docker isn't in the image of this system, so apps can't run here."
    return
  fi
  if command -v dockerd >/dev/null; then
    # Debian has the command in a package of its own.
    packages update
    apt install docker-cli || without_docker "Its package docker-cli couldn't be installed, see above."
    return
  fi

  # shellcheck source=/dev/null
  . /etc/os-release
  if [ "${ID:-}" != debian ] || [ -z "${VERSION_CODENAME:-}" ]; then
    echo "This installs Docker only on Debian. Install Docker yourself and run this again to run apps here."
    return
  fi
  if ! agree "Install Docker from download.docker.com? Without it, apps can't run here."; then
    echo "Going on without Docker."
    return
  fi
  echo "Installing Docker"
  packages update
  # Someone may have added Docker's source before. Two with different keys would break every use of apt.
  added=''
  if ! grep -rqs --include='*.list' --include='*.sources' '^[^#]*download\.docker\.com' \
    /etc/apt/sources.list /etc/apt/sources.list.d; then
    packages install ca-certificates
    added=1
    # In brackets, a failed download ends only this part.
    if ! (add_docker_source) || ! apt update; then
      remove_docker_source
      without_docker "Docker's packages can't be loaded, see above."
      return
    fi
  fi
  set -- docker-ce docker-ce-cli containerd.io docker-compose-plugin
  # Other programs may use containerd from Debian, which Docker's packages would replace.
  if ! plan=$(apt-get -s --no-install-recommends install "$@" 2>&1 </dev/null); then
    echo "$plan" >&2
    remove_docker_source
    without_docker "Docker's packages can't be installed, see above."
    return
  fi
  in_the_way=$(echo "$plan" | sed -n 's/^Remv \([^ ]*\).*/\1/p' | tr '\n' ' ')
  if [ "$in_the_way" ]; then
    remove_docker_source
    without_docker "Docker can't be installed next to these packages: $in_the_way"
    return
  fi
  apt install "$@" || without_docker "Docker couldn't be installed, see above."
}

add_docker_source() {
  install -d -m 0755 /etc/apt/keyrings
  download https://download.docker.com/linux/debian/gpg >/etc/apt/keyrings/docker.asc
  chmod 0644 /etc/apt/keyrings/docker.asc
  cat >/etc/apt/sources.list.d/docker.sources <<END
Types: deb
URIs: https://download.docker.com/linux/debian
Suites: $VERSION_CODENAME
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
END
}

# Only what this run has added.
remove_docker_source() {
  [ -z "$added" ] || rm -f /etc/apt/sources.list.d/docker.sources /etc/apt/keyrings/docker.asc
}

without_docker() {
  echo "$1" >&2
  agree "This machine can still join, but then apps can't run here. Go on without Docker?" ||
    fail "This machine hasn't joined."
  echo "Going on without Docker."
}

docker_works() { docker info >/dev/null 2>&1 </dev/null; }

install_program() {
  echo "Downloading SnakeDen's program"
  mkdir -p "$folder"
  chmod 0700 /var/lib/snakeden "$folder"
  # The old program stays in place until the new one is complete and has shown that it runs.
  new=$(mktemp "$folder/new.XXXXXX")
  trap 'rm -f "$new" "$new.gz"' EXIT
  # Without this, a shell that is interrupted leaves them there.
  trap 'exit 1' HUP INT TERM
  download "$address/helper/program/$processor.gz" >"$new.gz"
  gzip -dc "$new.gz" >"$new" || fail "The download is damaged. Try again."
  chmod 0700 "$new"
  "$new" version </dev/null || fail "SnakeDen's program doesn't run on this system."
  mv -f "$new" "$program"
  rm -f "$new.gz"
  trap - EXIT HUP INT TERM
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
  if command -v curl >/dev/null; then
    curl -fsSL --retry 3 "$1" </dev/null || code=$?
    untrusted=60
  else
    wget -qO- "$1" </dev/null || code=$?
    untrusted=5
  fi
  [ "$code" != 0 ] || return 0
  [ "$code" != "$untrusted" ] ||
    fail "The certificate of $1 isn't trusted here. Maybe the clock is wrong. It says $(date)."
  fail "Couldn't download $1."
}

packages() {
  apt "$@" || fail "apt-get $1 failed, see above."
}

# It never removes a package. Another program, such as the automatic updates, may use apt at the same time.
apt() {
  DEBIAN_FRONTEND=noninteractive apt-get -qq -o DPkg::Lock::Timeout=600 -o Dpkg::Use-Pty=0 \
    --no-install-recommends --no-remove -y "$@" </dev/null
}

# The standard input is this script when it comes through a pipe, so answers come from the terminal.
agree() {
  [ -z "$yes" ] || return 0
  (: </dev/tty) 2>/dev/null || fail "There is no terminal for a question. Add --yes at the end of the command to agree."
  printf '%s [y/N] ' "$1" >/dev/tty
  read -r answer </dev/tty || answer=
  case $answer in y | Y | yes | Yes | YES) ;; *) return 1 ;; esac
}

fail() {
  echo "$1" >&2
  exit 1
}

# Nothing has happened until this last line, so half a download does nothing.
main "$@"
