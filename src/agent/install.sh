#!/bin/sh
# Adds this machine to SnakeDen. "Add machine" in SnakeDen shows the command that runs this.
#
#   sh -s -- <address> <key>      join
#   sh -s -- <address> <key> --key  the same, and ask for the key for secrets from before
#   sh -s -- <address> --update   replace the program that is already here
#
# It puts one program into /var/lib/snakeden/bin, which the system then starts by itself.
# "sudo snakeden leave" takes it away again.
set -eu

# Empty, or what the program that belongs to this script says as its version.
# The build of the den fills it in.
wanted=''
shipped=/usr/lib/snakeden/snakeden
folder=/var/lib/snakeden/bin
program=$folder/snakeden

main() {
  address='' key='' update='' old_key=''
  for value in "$@"; do
    case $value in
      --update) update=1 ;;
      --key) old_key=--key ;;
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
      fail 'Only root can do this. Become root with "su -", and run the same command there.'
    echo "Only root can do this, so sudo may ask for your password."
    # This text may have come through a pipe, so root gets its own copy.
    copy=$(download "$address/agent/install.sh")
    exec sudo sh -c "$copy" install.sh "$@"
  fi
  check_owner

  if [ "$update" ]; then
    [ -e /var/lib/snakeden/state.json ] || fail "This machine isn't in SnakeDen yet."
    install_program
    systemctl restart snakeden-agent
    echo "Updated. \"sudo snakeden status\" shows whether it is connected."
    return
  fi

  install_program
  # shellcheck disable=SC2086 # Nothing is not an empty word here.
  exec "$program" join "$address" "$key" $old_key
}

check_system() {
  if [ ! -e /run/ostree-booted ] || [ ! -e /usr/share/snakeden/release ]; then
    fail "This machine doesn't run SnakeDen's system. Install that first."
  fi
  case $(uname -m) in
    x86_64) processor=x64 ;;
    aarch64) processor=arm64 ;;
    *) fail "SnakeDen has no program for this processor ($(uname -m))." ;;
  esac
  [ "$(date +%Y)" -ge 2026 ] || fail "The clock of this machine is wrong: $(date). Set it and try again."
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
  download "$address/agent/program/$processor.gz" >"$new.gz"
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
