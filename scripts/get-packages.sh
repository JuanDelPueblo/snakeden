#!/bin/bash
# get-packages.sh <package>...: installs packages for the checks on GitHub, with what they need and nothing more.
#
# The server that GitHub's machines prefer sometimes sends less than 100 kB per second. apt only leaves a server
# that fails, not one that is slow, so a job could wait for its packages until its time was up. That is why the
# download has a limit here, and then goes on from the next server with what it has.
set -euo pipefail

servers=/etc/apt/apt-mirrors.txt

download() {
  sudo "${limit[@]}" sh -c '
    apt-get update &&
    apt-get install --yes --no-install-recommends --download-only "$@"
  ' sh "$@"
}

limit=(timeout --kill-after=10 180)
if ! download "$@"; then
  echo "This server is too slow or doesn't answer, so the next one gets a turn."
  if [ -f "$servers" ]; then sudo sed -i 1d "$servers"; fi
  limit=()
  download "$@"
fi
# Everything is here, so nothing can stop this in the middle.
sudo apt-get install --yes --no-install-recommends "$@"
