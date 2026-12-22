#!/bin/bash
# build-iso.sh IMAGE TARGET FOLDER: makes FOLDER/snakeden-os.iso, which installs
# IMAGE without needing the network. The machine asks TARGET for updates.
# Run it as root on a computer with podman. It needs about 15 GB for a while.
# On Ubuntu, AppArmor forbids what this does. Before: apparmor_parser --remove
# /etc/apparmor.d/bwrap-userns-restrict
set -euo pipefail
image="$1"; target="$2"; folder="$(realpath "$3")"
cd "$(dirname "$0")/../.."
builder=ghcr.io/osbuild/image-builder-cli@sha256:ce9e54b17f3e5bc126e9fca45d731c809a36f0147908357ccc18e530f8a4f761

podman tag "$image" localhost/snakeden-os:install
podman build --file image/install/Containerfile --build-arg "TARGET=$target" --tag localhost/snakeden-installer .
podman run --rm --privileged --security-opt label=type:unconfined_t \
  --volume /var/lib/containers/storage:/var/lib/containers/storage --volume "$folder:/output" \
  "$builder" build --progress verbose --output-dir /output --output-name snakeden-os \
  --bootc-ref localhost/snakeden-installer --bootc-default-fs ext4 \
  --bootc-installer-payload-ref localhost/snakeden-os:install generic-iso
find "$folder" -name '*.iso' ! -path "$folder/snakeden-os.iso" -exec mv {} "$folder/snakeden-os.iso" \;
podman rmi --force localhost/snakeden-installer
