#!/bin/bash
# From the version that machines have now to the new one. The other proofs start from a version that is built
# from the same files as the new one.
cd "$(dirname "$0")"; . ./lib.sh; . ./app.sh
answers="$WORK/answers"; mkdir -p "$answers"
published="${PUBLISHED:-ghcr.io/juandelpueblo/snakeden-os:stable}"
if ! skopeo inspect --no-tags "docker://$published" > "$answers/published.json" 2> "$answers/published-problem.txt"; then
  # Anything else than "there is none" must not pass for that.
  grep -qiE 'manifest unknown|name unknown|denied|not found' "$answers/published-problem.txt" || { cat "$answers/published-problem.txt"; fail "Nobody knows whether something is published"; }
  result "Update from the published version" "NOT TESTED, because nothing is published yet"
  exit
fi
skopeo copy --quiet --dest-tls-verify=false "docker://$published" "docker://$REGISTRY/$NAME:published"

say "Install what is published"
tag published
install_disk published "$WORK/system.raw"
truncate -s 4G "$WORK/one.raw" "$WORK/two.raw"
# shellcheck disable=SC2086
vm_start den $system $data
vm_wait
allow_test_registry
make_pool_and_app
healthy 1
old="$(booted)"

say "Update it, and go back"
tag second
on bootc upgrade 2>&1 | tail -3
write_note; vm_reboot; vm_settled; healthy 2
[ "$(booted)" != "$old" ] || fail "The update did not start"
on bootc rollback; write_note; vm_reboot; healthy 3
[ "$(booted)" = "$old" ] || fail "It did not go back"
vm_stop
result "Update from the published version, and back" "yes, from $(jq -r '.Labels["org.opencontainers.image.version"]' "$answers/published.json")"
