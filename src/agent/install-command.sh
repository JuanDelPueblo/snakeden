#!/bin/sh
# Puts SnakeDen's command line on a computer that isn't one of its machines. "Command line" in the
# settings of SnakeDen shows the command that runs this.
#
# It puts one program into ~/.local/bin, or for root into /usr/local/bin. To take it away again, run
# "snakeden logout" and delete that file.
set -eu

# The den puts its own address here.
address=@ADDRESS@

main() {
  [ "$(uname -s)" = Linux ] ||
    fail "The program works on Linux only. For other systems, see docs/command-line.md in SnakeDen's repository."
  [ ! -e /usr/share/snakeden/release ] ||
    fail 'This machine runs SnakeDen and has the program already. Use "sudo snakeden".'
  case $(uname -m) in
    x86_64) processor=x64 ;;
    aarch64) processor=arm64 ;;
    *) fail "SnakeDen has no program for this processor ($(uname -m))." ;;
  esac
  if [ "$(id -u)" = 0 ]; then
    folder=/usr/local/bin
  else
    folder=$HOME/.local/bin
  fi
  install_program
  echo "Installed $folder/snakeden"
  case :$PATH: in
    *:$folder:*) echo "Next: snakeden login $address" ;;
    *)
      echo "Your shell doesn't look for programs in $folder yet. Add it to PATH, or log out and in again."
      echo "Next: $folder/snakeden login $address"
      ;;
  esac
}

install_program() {
  echo "Downloading SnakeDen's program"
  mkdir -p "$folder"
  # The old program stays in place until the new one is complete and has shown that it runs.
  new=$(mktemp "$folder/.snakeden.XXXXXX")
  trap 'rm -f "$new" "$new.gz"' EXIT
  # Without this, a shell that is interrupted leaves them there.
  trap 'exit 1' HUP INT TERM
  curl -fsSL --retry 3 "$address/command/$processor.gz" </dev/null >"$new.gz" ||
    fail "Couldn't download the program from $address."
  gzip -dc "$new.gz" >"$new" || fail "The download is damaged. Try again."
  chmod 0755 "$new"
  "$new" version </dev/null ||
    fail "SnakeDen's program doesn't run on this system. The program needs glibc, which Alpine doesn't have."
  mv -f "$new" "$folder/snakeden"
  rm -f "$new.gz"
  trap - EXIT HUP INT TERM
}

fail() {
  echo "$1" >&2
  exit 1
}

# Nothing has happened until this last line, so half a download does nothing.
main
