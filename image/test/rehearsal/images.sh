#!/bin/bash
# images.sh: builds the den, its custom app for TrueNAS and the pretended app with Docker, and puts them into
# artifacts/fixture. A rehearsal then needs no Docker.
cd "$(dirname "$0")"
. ../lib.sh; net=10.0.2; router=10.0.2.2; . ./world.sh
mkdir -p "$fixture" "$world"
sudo docker build --quiet --build-arg SNAKEDEN_VERSION=0.1.1 --tag "$registry/snakeden:0.1.1" "$top"
sudo docker build --quiet --file "$top/agent/Containerfile" --build-arg "DEN=$registry/snakeden:0.1.1" --tag "$registry/snakeden-agent:0.1.1" "$top"
folder="$(mktemp -d)"; cp notes/* "$folder/"; write_release 1 > "$folder/release.json"
sudo docker build --quiet --tag "$registry/pretend-films:v1.0.0" "$folder"
for name in den:snakeden:0.1.1 agent:snakeden-agent:0.1.1 films:pretend-films:v1.0.0; do
  rm -rf "${fixture:?}/${name%%:*}"
  sudo docker save "$registry/${name#*:}" > "$folder/image.tar"
  skopeo copy --quiet "docker-archive:$folder/image.tar" "dir:$fixture/${name%%:*}"
done
rm -r "$folder"
