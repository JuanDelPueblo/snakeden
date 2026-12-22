#!/bin/sh
# Sets up SnakeDen on this machine. It checks the machine, installs Docker if you agree, and starts
# the rest of setup in a container that is removed at the end.
#
#   curl -fsSLO https://raw.githubusercontent.com/JuanDelPueblo/snakeden/main/setup.sh && sudo sh setup.sh
#
#   sudo sh setup.sh [--plan] [--yes] [--answers FILE]
#   sudo sh setup.sh update traefik|komodo
#   sudo sh setup.sh --only-docker
#
# Setup asks for what it needs. To answer in advance, put NAME=value lines into a file and add
# --answers FILE. Setup also reads the answers from the environment, but sudo removes them from
# there unless you use sudo -E.
#
# SNAKEDEN_INSTALL_DOCKER=yes installs Docker without asking. It works in both places.
#
# These work only in the environment:
#   SNAKEDEN_VERSION             The commit of SnakeDen to install, instead of the last one used here
#   SNAKEDEN_IMAGE               Another image for setup
#   SNAKEDEN_FOLDER              Another folder than /etc/snakeden
#   SNAKEDEN_TIMEZONE            Another time zone than that of the machine
set -eu

problems=""

say() { printf '%s\n' "$*"; }
fail() {
  printf '\n%s\n' "$*" >&2
  exit 1
}
problem() {
  problems="$problems
- $*"
}
has() { command -v "$1" >/dev/null 2>&1; }
has_terminal() { (: </dev/tty) 2>/dev/null; }

usage() {
  say "Use it like this:
  sudo sh setup.sh [--plan] [--yes] [--answers FILE]
  sudo sh setup.sh update traefik|komodo
  sudo sh setup.sh --only-docker

  --plan          Show what would change, and stop
  --yes           Agree to all changes, including installing Docker
  --answers FILE  Take the answers from a file with NAME=value lines
  --only-docker   Check the machine, install Docker if it's missing, and stop"
}

# The nearest folder that exists already.
existing_folder() {
  at=$1
  while [ ! -d "$at" ]; do at=$(dirname "$at"); done
  say "$at"
}

check_space() {
  at=$(existing_folder "$1")
  free=$(df -Pk "$at" | awk 'NR == 2 { print $4 }')
  [ "$free" -ge 10485760 ] ||
    problem "Only $((free / 1048576)) GB are free for $1, and setup needs 10 GB. Make room."
}

system_value() { sed -n "s/^$1=//p" /etc/os-release 2>/dev/null | tr -d "\"'"; }

check_system() {
  id=$(system_value ID)
  major=$(system_value VERSION_ID | cut -d . -f 1)
  major=${major:-0}
  case $id in
    debian) [ "$major" -ge 12 ] && return ;;
    ubuntu) [ "$major" -ge 24 ] && return ;;
  esac
  problem "Setup can install Docker only on Debian 12 or newer and Ubuntu 24.04 or newer. Install Docker yourself and run setup again."
}

check_ports() {
  has ss || return 0
  for port in 80 443; do
    listener=$(ss -Hltnp "sport = :$port" | head -n 1)
    [ -n "$listener" ] || continue
    program=$(say "$listener" | sed -n 's/.*users:(("\([^"]*\)".*/\1/p')
    problem "${program:-Another program} already uses port $port, which SnakeDen needs. Stop it, or give it another port."
  done
}

check_docker() {
  if ! docker_folder=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null) || [ -z "$docker_folder" ]; then
    docker_folder=""
    problem "Docker is installed but doesn't answer. Start it with: systemctl start docker"
    return
  fi
  case $docker_folder in
    /var/snap/*) problem "Docker was installed with snap, so it can't open $folder. Remove it with \"snap remove docker\" and run setup again." ;;
  esac
  case $(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null) in
    unix:///var/run/docker.sock | unix:///run/docker.sock) ;;
    *) problem "Docker doesn't use /var/run/docker.sock here. Choose the Docker of this machine with: docker context use default" ;;
  esac
}

# Changes nothing, and tells everything at once.
check_machine() {
  [ "$(id -u)" = 0 ] || problem "Setup needs root. Run it with sudo."
  case $(uname -m) in
    x86_64 | amd64) ;;
    *) problem "SnakeDen runs only on x86_64 processors. This one is $(uname -m)." ;;
  esac

  docker_folder=/var/lib/docker
  if has docker; then
    check_docker
  else
    check_system
    check_ports
  fi

  folder_fits=yes
  case $folder in
    /*[!A-Za-z0-9/._-]* | [!/]* | / | */ | *//* | */.*)
      folder_fits=""
      problem "SNAKEDEN_FOLDER isn't a full path. Write it like /etc/snakeden, without spaces."
      ;;
  esac
  if [ "$folder_fits" ]; then
    # Without root, the first problem already says it.
    if [ "$(id -u)" = 0 ] && ! [ -w "$(existing_folder "$folder")" ]; then
      problem "Setup can't write to $folder. Set SNAKEDEN_FOLDER to a folder that it can write to."
    fi
    # Once everything is here, the space is used for good reason.
    if [ ! -e "$folder/version" ]; then
      check_space "$folder"
      if [ "$docker_folder" ] && [ "$(filesystem "$docker_folder")" != "$(filesystem "$folder")" ]; then
        check_space "$docker_folder"
      fi
    fi
  fi

  if [ "$answers" ] && { [ ! -f "$answers" ] || [ ! -r "$answers" ]; }; then
    problem "The answers file $answers can't be read. Check the path after --answers."
  fi
  [ -z "$problems" ] || fail "Setup can't start yet:$problems"
}

filesystem() { df -Pk "$(existing_folder "$1")" | awk 'NR == 2 { print $1, $6 }'; }

agree_to_docker() {
  [ "${SNAKEDEN_INSTALL_DOCKER:-}" = yes ] && return
  if [ "$answers" ] && tr -d '\r' <"$answers" | grep -qx 'SNAKEDEN_INSTALL_DOCKER=yes'; then return; fi
  [ "$yes" ] && return
  has_terminal ||
    fail "Docker is missing, and there is no terminal to ask in. To let setup install it, add --yes or set SNAKEDEN_INSTALL_DOCKER=yes."
  printf 'Docker is missing. Install it from download.docker.com? [y/N] ' >/dev/tty
  read -r answer </dev/tty || answer=""
  case $answer in
    y | Y | yes | Yes | YES) ;;
    *) fail "Setup needs Docker. Nothing was changed." ;;
  esac
}

apt() {
  DEBIAN_FRONTEND=noninteractive apt-get -qq -o DPkg::Lock::Timeout=300 "$@" </dev/null
}

knows_docker() {
  grep -rqs --include='*.list' --include='*.sources' --exclude=docker.sources \
    '^[^#]*download\.docker\.com' /etc/apt/sources.list /etc/apt/sources.list.d
}

# As on https://docs.docker.com/engine/install/debian/
install_docker() {
  say "Installing Docker"
  codename=$(system_value VERSION_CODENAME)
  source="https://download.docker.com/linux/$id"
  key=/etc/apt/keyrings/docker.asc
  sources=/etc/apt/sources.list.d/docker.sources
  {
    apt update &&
      apt install -y ca-certificates curl >/dev/null &&
      install -m 0755 -d /etc/apt/keyrings &&
      curl -fsSL "$source/gpg" -o "$key" &&
      chmod a+r "$key" &&
      # A second entry with another key would stop apt from doing anything on this machine.
      { knows_docker || cat >"$sources"; } <<END &&
Types: deb
URIs: $source
Suites: $codename
Components: stable
Architectures: amd64
Signed-By: $key
END
      apt update &&
      # Never removes anything to make room for it.
      apt install -y --no-remove docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
  } || fail "Docker couldn't be installed. The lines above say why. Solve that and run setup again."

  tries=0
  until docker info >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || fail "Docker is installed but doesn't start. See why with: journalctl -u docker"
    sleep 1
  done
}

find_version() {
  version=${SNAKEDEN_VERSION:-}
  if [ -z "$version" ] && [ -r "$folder/version" ]; then
    version=$(cat "$folder/version")
  fi
  if [ -z "$version" ]; then
    has curl || fail "Setup needs curl. Install it with: apt-get install curl"
    version=$(curl -fsSL --max-time 30 -H "Accept: application/vnd.github.sha" \
      https://api.github.com/repos/JuanDelPueblo/snakeden/commits/main) ||
      fail "GitHub didn't say which version is the newest. Check the internet connection and run setup again."
  fi
  case $version in
    "" | [!A-Za-z0-9]* | *[!A-Za-z0-9_.-]*)
      fail "\"$version\" isn't a version of SnakeDen. Set SNAKEDEN_VERSION to the id of a commit."
      ;;
  esac
}

get_image() {
  docker image inspect "$image" >/dev/null 2>&1 && return
  say "Downloading setup"
  error=$(docker pull -q "$image" 2>&1 >/dev/null) && return
  say "$error" >&2
  case $error in
    *"not found"* | *"manifest unknown"* | *denied*)
      fail "There is no image for the version $version yet. Try again in a few minutes, or set SNAKEDEN_VERSION to an older commit."
      ;;
  esac
  fail "Setup couldn't be downloaded. Check the internet connection and run setup again."
}

find_timezone() {
  timezone=${SNAKEDEN_TIMEZONE:-}
  [ -z "$timezone" ] || return 0
  link=$(readlink /etc/localtime || true)
  case $link in
    *zoneinfo/*) timezone=${link##*zoneinfo/} ;;
    *) if [ -r /etc/timezone ]; then timezone=$(cat /etc/timezone); fi ;;
  esac
  timezone=${timezone:-UTC}
}

# Gets the arguments for the second half.
start() {
  export SNAKEDEN_FOLDER="$folder" SNAKEDEN_VERSION="$version" SNAKEDEN_TIMEZONE="$timezone"
  set -- "$image" "$@"
  # By name only, because every user can read the arguments of a program.
  for name in $(env | sed -n 's/^\(SNAKEDEN_[A-Za-z0-9_]*\)=.*/\1/p'); do
    set -- -e "$name" "$@"
  done
  if [ "$answers" ]; then
    # In quotes, because Docker reads this as a list with commas.
    source=$(say "$answers" | sed 's/"/""/g')
    set -- --mount "type=bind,\"source=$source\",target=/answers.env,readonly" "$@"
  fi
  # --init, so that Ctrl+C ends it.
  set -- run --rm --init --network host \
    -v /var/run/docker.sock:/var/run/docker.sock -v "$folder:$folder" "$@"

  made=""
  if [ ! -d "$folder" ]; then
    mkdir -p "$folder"
    chmod 700 "$folder"
    made=yes
  fi
  code=0
  if has_terminal; then
    shift
    docker run -it "$@" </dev/tty || code=$?
  else
    docker "$@" </dev/null || code=$?
  fi
  if [ "$code" = 0 ] && [ -z "$plan" ]; then
    if [ "$(cat "$folder/version" 2>/dev/null)" != "$version" ]; then
      say "$version" >"$folder/version"
    fi
  elif [ "$made" ]; then
    # Only when it's still empty.
    rmdir "$folder" 2>/dev/null || true
  fi
  exit "$code"
}

main() {
  folder=${SNAKEDEN_FOLDER:-/etc/snakeden}
  answers="" yes="" plan="" only_docker=""

  # Goes through the arguments once and puts each one back at the end.
  left=$#
  while [ "$left" -gt 0 ]; do
    word=$1
    shift
    left=$((left - 1))
    case $word in
      -h | --help)
        usage
        exit 0
        ;;
      --only-docker)
        only_docker=yes
        continue
        ;;
      --yes) yes=yes ;;
      --plan) plan=yes ;;
      --answers)
        [ "$left" -gt 0 ] || fail "The file is missing after --answers."
        case $1 in
          /*) answers=$1 ;;
          *) answers=$(pwd)/$1 ;;
        esac
        shift
        left=$((left - 1))
        # The container sees the file there.
        set -- "$@" --answers /answers.env
        continue
        ;;
    esac
    set -- "$@" "$word"
  done

  check_machine
  if ! has docker; then
    # A plan changes nothing, whatever the answers allow.
    [ -z "$plan" ] ||
      fail "Docker is missing, and the plan needs it. Without --plan, setup would install Docker first. To install only Docker, run: sudo sh setup.sh --only-docker"
    agree_to_docker
    install_docker
  fi
  [ -z "$only_docker" ] || exit 0
  find_version
  find_timezone
  image=${SNAKEDEN_IMAGE:-ghcr.io/juandelpueblo/snakeden:$version-setup}
  get_image
  start "$@"
}

# On the last line, so that half a download does nothing.
main "$@"
