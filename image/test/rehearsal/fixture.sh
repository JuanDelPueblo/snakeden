#!/bin/bash
# Prepare one config commit for both moves. Every key and password here belongs to the test network.
cd "$(dirname "$0")"
. ../lib.sh
. ./world.sh
[ ! -e "$fixture" ] || fail "The test configuration already exists"
sudo docker run --detach --name fixture-registry --publish 127.0.0.1:5000:5000 \
  mirror.gcr.io/library/registry@sha256:5632e29d4a6e320ed59c1a137df0eb5180f5902d27f737f7ff0e337b5c4efa04
trap 'sudo docker rm -f fixture-registry > /dev/null' EXIT
make_den
git init --quiet --bare --initial-branch=main "$in_git"
git init --quiet --bare --initial-branch=main "$world/git/someone/notes.git"
write_repo
add_home_to_repo
mkdir -p "$fixture"
# Git pins the image index when Docker includes build provenance. Copying only the
# current platform would publish a different digest on the rehearsal machines.
skopeo copy --quiet --all --preserve-digests --src-tls-verify=false "docker://$registry/snakeden:0.1.1" "dir:$fixture/den"
digest="$(skopeo inspect --format '{{.Digest}}' "dir:$fixture/den")"
check_den_digest "$digest"
result "Shared den image" "$digest"
git -C "$pc" bundle create "$fixture/config.bundle" main
cp "$WORK/cloud.key" "$WORK/home.key" "$fixture/"
printf '%s' "$den_password" > "$fixture/password"
printf '%s' "$backup_password" > "$fixture/backup"
printf '%s' "$sam_password" > "$fixture/sam"
printf '%s' "$server_secret" > "$fixture/notes"
printf '%s' "$films_secret" > "$fixture/films"
result "Shared config commit" "$(git -C "$pc" rev-parse HEAD)"
