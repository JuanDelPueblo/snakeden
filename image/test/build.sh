#!/bin/bash
# build.sh VERSION BASE: builds the image and packs a registry that holds it.
# With MODULE_KEY and MODULE_CERT, the modules are signed with the lasting key.
set -euo pipefail
version="$1"; base="$2"
name=localhost:5000/snakeden-os
summary="${GITHUB_STEP_SUMMARY:-/dev/stdout}"

mkdir -p registry
podman run --detach --name registry --publish 127.0.0.1:5000:5000 --volume "$PWD/registry:/var/lib/registry" \
  docker.io/library/registry@sha256:5632e29d4a6e320ed59c1a137df0eb5180f5902d27f737f7ff0e337b5c4efa04

start=$SECONDS
options=()
if [ -n "${MODULE_KEY:-}" ]; then
  options=(--build-arg MODULE_KEY=lasting --secret id=module_key,env=MODULE_KEY --secret id=module_cert,env=MODULE_CERT)
fi
podman build --file image/Containerfile --build-arg "BASE=$base" "${options[@]}" \
  --build-arg "VERSION=${NUMBER:-dev}" --build-arg "SOURCE=$(git rev-parse HEAD:image)" --tag "$name:$version" .
echo "- $version: built in $((SECONDS - start)) seconds" >> "$summary"
podman push --quiet --tls-verify=false "$name:$version"

if [ "$version" = second ]; then
  # An update that starts, but without ZFS.
  printf 'FROM %s\nRUN rm /usr/lib/modules/*/extra/zfs.ko.xz && depmod "$(ls /usr/lib/modules)"\n' "$name:$version" |
    podman build --tag "$name:broken-zfs" -
  # An update that does not even start.
  printf 'FROM %s\nRUN for f in /usr/lib/modules/*/initramfs.img; do echo broken > "$f"; done\n' "$name:$version" |
    podman build --tag "$name:broken-start" -
  # An update that starts, but that nobody can log in to.
  printf 'FROM %s\nRUN systemctl mask sshd.service\n' "$name:$version" | podman build --tag "$name:broken-ssh" -
  # An update that starts and then waits forever. The timer is shorter here.
  printf 'FROM %s\nRUN mkdir -p /usr/lib/systemd/system/snakeden-give-up.timer.d && printf "[Timer]\\nOnBootSec=\\nOnBootSec=2min\\n" > /usr/lib/systemd/system/snakeden-give-up.timer.d/test.conf && printf "[Unit]\\nDefaultDependencies=no\\nBefore=sysinit.target\\n[Service]\\nType=oneshot\\nExecStart=/usr/bin/sleep infinity\\nTimeoutStartSec=infinity\\n[Install]\\nWantedBy=sysinit.target\\n" > /usr/lib/systemd/system/hang.service && systemctl enable hang.service\n' "$name:$version" |
    podman build --tag "$name:broken-hang" -
  podman push --quiet --tls-verify=false "$name:broken-hang"
  podman push --quiet --tls-verify=false "$name:broken-ssh"
  podman push --quiet --tls-verify=false "$name:broken-zfs"
  podman push --quiet --tls-verify=false "$name:broken-start"
fi

skopeo inspect --tls-verify=false "docker://$name:$version" |
  jq -r --arg v "$version" '"- \($v): \([.LayersData[].Size] | add / 1000000 | floor) MB compressed in \(.LayersData | length) layers"' >> "$summary"
podman images --format '{{.Tag}} {{.Size}}' "$name" | sed 's/^/- on disk: /' >> "$summary"
podman stop registry
sudo tar --create --file registry.tar registry
