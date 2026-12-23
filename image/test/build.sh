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
  keys="$(mktemp --directory)"
  trap 'rm --recursive --force "$keys"' EXIT
  printf '%s\n' "$MODULE_KEY" > "$keys/key"; printf '%s\n' "$MODULE_CERT" > "$keys/cert"
  options=(--build-arg MODULE_KEY=lasting --secret "id=module_key,src=$keys/key" --secret "id=module_cert,src=$keys/cert")
fi
sudo podman build --file image/Containerfile --build-arg "BASE=$base" "${options[@]}" \
  --build-arg "SNAKEDEN_VERSION=${DEN_VERSION:-}" --build-arg "SNAKEDEN_COMMIT=$(git rev-parse HEAD)" \
  --build-arg "VERSION=${NUMBER:-dev}" --build-arg "SOURCE=$(git rev-parse HEAD:image)" --tag localhost/built .
echo "- $version: built in $((SECONDS - start)) seconds" >> "$summary"

# The layers of the build are new every time. This packs the same files anew, with
# the packages that change together in one layer, so that a machine downloads only
# what is different. What isn't from a package gets a layer by its name.
start=$SECONDS
# Both versions are built at the same time, and a machine never goes to one that is
# older than its own. So the first says that it is from the day before.
[ "$version" = first ] && age="1 day ago" || age=now
created="$(date --utc --date "$age" +%Y-%m-%dT%H:%M:%SZ)"
labels=(--label "org.opencontainers.image.created=$created")
for label in org.opencontainers.image.{title,description,source,version}; do
  labels+=(--label "$label=$(sudo podman inspect --format "{{index .Config.Labels \"$label\"}}" localhost/built)")
done
in_image() { sudo podman run --rm --entrypoint /bin/bash "$1" -c "$2"; }
# shellcheck disable=SC2016
labels+=(--label "org.snakeden.kernel=$(in_image localhost/built 'ls /usr/lib/modules')"
  --label "org.snakeden.zfs=$(in_image localhost/built 'modinfo -k "$(ls /usr/lib/modules)" -F version zfs')")

# When this was built, if it closes a serious security hole that is open in the
# published image, and otherwise what the published image says. So a machine knows
# whether it needs an update soon, also when it has skipped some. Only AlmaLinux
# tells how serious a hole is. Docker, Tailscale, ZFS and Incus aren't in here.
published="${PUBLISHED:-ghcr.io/juandelpueblo/snakeden-os:stable}"
fixes() { in_image "$1" 'dnf --quiet --refresh updateinfo list --installed --security' | awk '/ (Critical|Important)\// { print $1 }' | sort --unique; }
security="$created"
if [ "$version" = second ] && skopeo inspect "docker://$published" > /tmp/published.json 2> /dev/null; then
  sudo podman pull --quiet "$published" > /dev/null
  fixes localhost/built > /tmp/fixes-now; fixes "$published" > /tmp/fixes-before
  [ -s /tmp/fixes-now ]
  if [ -z "$(comm -23 /tmp/fixes-now /tmp/fixes-before)" ]; then
    security="$(jq -r '.Labels["org.snakeden.security"] // empty' /tmp/published.json)"
  fi
  sudo podman rmi "$published" > /dev/null
fi
labels+=(--label "org.snakeden.security=${security:-$created}")
# shellcheck disable=SC2016
pack='set -eu; cd /target
  layer() { name="$1"; shift; setfattr --name user.component --value "$name" "$@"; }
  layer incus usr/libexec/incus/incusd usr/bin/incus
  layer snakeden usr/lib/snakeden/snakeden
  layer zfs usr/lib/modules/*/extra/*
  exec rpm-ostree compose build-chunked-oci --bootc --format-version=2 --max-layers=90 --rootfs=/target "$@"'
sudo podman run --rm --privileged --volume /var/lib/containers:/var/lib/containers \
  --mount type=image,source=localhost/built,destination=/target,rw=true localhost/built \
  bash -c "$pack" pack "${labels[@]}" --output "containers-storage:$name:$version"
sudo podman rmi --force localhost/built > /dev/null
echo "- $version: packed in $((SECONDS - start)) seconds" >> "$summary"
sudo podman push --quiet --tls-verify=false "$name:$version"

if [ "$version" = second ]; then
  # An update that starts, but without ZFS.
  printf 'FROM %s\nRUN rm /usr/lib/modules/*/extra/zfs.ko.xz && depmod "$(ls /usr/lib/modules)"\n' "$name:$version" |
    sudo podman build --tag "$name:broken-zfs" -
  # An update that does not even start.
  printf 'FROM %s\nRUN for f in /usr/lib/modules/*/initramfs.img; do echo broken > "$f"; done\n' "$name:$version" |
    sudo podman build --tag "$name:broken-start" -
  # An update that starts, but that nobody can log in to.
  printf 'FROM %s\nRUN systemctl mask sshd.service\n' "$name:$version" | sudo podman build --tag "$name:broken-ssh" -
  # An update that starts and then waits forever. The timer is shorter here.
  printf 'FROM %s\nRUN mkdir -p /usr/lib/systemd/system/snakeden-give-up.timer.d && printf "[Timer]\\nOnBootSec=\\nOnBootSec=2min\\n" > /usr/lib/systemd/system/snakeden-give-up.timer.d/test.conf && printf "[Unit]\\nDefaultDependencies=no\\nBefore=sysinit.target\\n[Service]\\nType=oneshot\\nExecStart=/usr/bin/sleep infinity\\nTimeoutStartSec=infinity\\n[Install]\\nWantedBy=sysinit.target\\n" > /usr/lib/systemd/system/hang.service && systemctl enable hang.service\n' "$name:$version" |
    sudo podman build --tag "$name:broken-hang" -
  sudo podman push --quiet --tls-verify=false "$name:broken-hang"
  sudo podman push --quiet --tls-verify=false "$name:broken-ssh"
  sudo podman push --quiet --tls-verify=false "$name:broken-zfs"
  sudo podman push --quiet --tls-verify=false "$name:broken-start"
fi

skopeo inspect --tls-verify=false "docker://$name:$version" |
  jq -r --arg v "$version" '"- \($v): \([.LayersData[].Size] | add / 1000000 | floor) MB compressed in \(.LayersData | length) layers"' >> "$summary"
sudo podman images --format '{{.Tag}} {{.Size}}' "$name" | sed 's/^/- on disk: /' >> "$summary"
podman stop registry
sudo tar --create --file registry.tar registry
