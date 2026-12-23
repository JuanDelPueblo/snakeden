#!/bin/bash
# A machine takes an update only when it is signed with the right key. The keys
# are made here and only for this run.
cd "$(dirname "$0")"; . ./lib.sh; . ./app.sh
answers="$WORK/answers"; mkdir -p "$answers"
name="10.0.2.2:5000/$NAME"

say "What the image says about itself"
skopeo inspect --tls-verify=false "docker://$REGISTRY/$NAME:second" | jq .Labels | tee "$answers/labels.json"
for label in org.opencontainers.image.version org.opencontainers.image.created org.snakeden.kernel org.snakeden.zfs org.snakeden.security; do
  [ -n "$(jq -r --arg label "$label" '.[$label] // empty' "$answers/labels.json")" ] || fail "The label $label is empty"
done

for key in right wrong; do
  echo test > "$WORK/password"
  skopeo generate-sigstore-key --output-prefix "$WORK/$key" --passphrase-file "$WORK/password"
done
# with_key VERSION: this version, as it is once the project has a key.
with_key() {
  mkdir -p "$WORK/keyed"; cp "$WORK/right.pub" "$WORK/keyed/"
  printf 'FROM %s\nCOPY right.pub /usr/share/snakeden/image-signing.pub\nRUN /usr/libexec/snakeden/require-signature %s\nLABEL test="%s"\n' \
    "$REGISTRY/$NAME:$1" "$name" "$2" > "$WORK/keyed/Containerfile"
  sudo podman pull --quiet --tls-verify=false "$REGISTRY/$NAME:$1"
  sudo podman build --quiet --tag "$REGISTRY/$NAME:$2" "$WORK/keyed"
  sudo podman push --quiet --tls-verify=false "$REGISTRY/$NAME:$2"
}
with_key first signed-old
with_key second unsigned
with_key second signed-wrong
with_key second signed-right
# The signature names the image as the machine calls it.
sudo ip address add 10.0.2.2/32 dev lo
sudo mkdir -p /etc/containers/registries.d
printf 'docker:\n  %s:\n    use-sigstore-attachments: true\n' "$name" | sudo tee /etc/containers/registries.d/test.yaml
# sign VERSION [KEY]
sign() {
  skopeo copy --quiet --src-tls-verify=false --dest-tls-verify=false --preserve-digests \
    --sign-by-sigstore-private-key "$WORK/${2:-$1}.private" --sign-passphrase-file "$WORK/password" "docker://$name:signed-$1" "docker://$name:signed-$1"
}
sign wrong; sign right; sign old right
sudo ip address delete 10.0.2.2/32 dev lo

install_disk signed-old "$WORK/system.raw"
# shellcheck disable=SC2086
vm_start den $system
vm_wait
allow_test_registry
on 'cat /etc/containers/policy.json /etc/containers/registries.d/snakeden.yaml; bootc status' | tee "$answers/signed-policy.txt"
for version in unsigned signed-wrong; do
  tag "$version"
  if on bootc upgrade > "$answers/$version.txt" 2>&1; then cat "$answers/$version.txt"; fail "The machine takes the update that is $version"; fi
  tail -3 "$answers/$version.txt"
  [ "$(on bootc status --json | jq -r .status.staged)" = null ] || fail "The update that is $version waits for the next start"
  result "Update that is $version" "refused: $(tail -1 "$answers/$version.txt" | cut -c1-200)"
done

say "Only download an update, and restart for another reason"
old="$(on uname -r)"
tag signed-right
on bootc upgrade --download-only 2>&1 | tail -2
status downloaded-only
[ "$(jq .status.staged.downloadOnly "$answers/downloaded-only.json")" = true ] || fail "Nothing waits as only downloaded"
vm_reboot; vm_settled
[ "$(on uname -r)" = "$old" ] || fail "An update that was only downloaded has started"
status after-download-only
on 'grub2-editenv - list; journalctl -b -1 -o cat --no-pager -u greenboot-set-rollback-trigger -u ostree-finalize-staged; journalctl -b -o cat --no-pager -u greenboot-healthcheck' | tee "$answers/after-download-only.txt"
if on 'grub2-editenv - list' | grep -E '^(boot_counter|greenboot_next_deployment_id)='; then fail "The bootloader counts starts without an update"; fi
result "An update that is only downloaded, after a restart" "the same version runs, nothing is counted, and it is $(jq -r 'if .status.staged then "still there" else "no longer waiting" end' "$answers/after-download-only.json")"
before="$(received)"
on bootc upgrade --from-downloaded 2>&1 | tail -2 | tee "$answers/from-downloaded-after-restart.txt" || true
on bootc upgrade --download-only 2>&1 | tail -2
result "Downloading the same update again after the restart" "$((($(received) - before) / 1000000)) MB"
on bootc upgrade --from-downloaded 2>&1 | tail -2
status from-downloaded
[ "$(jq .status.staged.downloadOnly "$answers/from-downloaded.json")" = false ] || fail "The downloaded update does not wait for the next start"
vm_reboot; vm_settled
[ "$(on uname -r)" != "$old" ] || fail "The signed update did not start"
result "Update that is signed with the right key" "downloaded, then installed and started"

say "Go back to a dated version by its digest, and return"
digest_of() { skopeo inspect --tls-verify=false --format '{{.Digest}}' "docker://$REGISTRY/$NAME:$1"; }
new="$(on uname -r)"
if on bootc switch --quiet "$name@$(digest_of unsigned)" > "$answers/switch-unsigned.txt" 2>&1; then fail "The machine switches to an image without a signature"; fi
tail -1 "$answers/switch-unsigned.txt"
result "Switching to an image without a signature" "refused: $(tail -1 "$answers/switch-unsigned.txt" | cut -c1-200)"
on bootc switch --quiet "$name@$(digest_of signed-old)"
status switched-to-digest-staged
vm_reboot; vm_settled
status switched-to-digest
[ "$(on uname -r)" = "$old" ] || fail "The dated version does not run"
on bootc switch --quiet "$name:stable"
vm_reboot; vm_settled
status switched-back
[ "$(on uname -r)" = "$new" ] || fail "The machine does not come back to stable"
[ "$(jq -r .status.booted.image.image.image "$answers/switched-back.json")" = "$name:stable" ] || fail "The machine follows something else"
result "To a dated version by its digest and back to stable, with signatures" yes
vm_stop

say "Publish, as the workflow does after all proofs"
sudo ip address add 10.0.2.2/32 dev lo
printf '[[registry]]\nlocation = "10.0.2.2:5000"\ninsecure = true\n' | sudo tee /etc/containers/registries.conf.d/50-test.conf > /dev/null
export PUBLISH_TO=10.0.2.2:5000/published PUBLIC_KEY="$WORK/right.pub" SIGNING_PASSWORD=test
SIGNING_KEY="$(cat "$WORK/right.private")"; export SIGNING_KEY
# publish NUMBER: "nothing" when there was nothing to publish.
publish() { (cd ../.. && DEN_VERSION="${2-1.2.3}" image/publish.sh "$1" 2>&1) | tee "$answers/publish-$1.txt" | tail -2 || true; }
digest() { skopeo inspect --format '{{.Digest}}' "docker://$PUBLISH_TO:$1" 2> /dev/null || true; }
publish 1
grep -q 'lasting key' "$answers/publish-1.txt" && [ -z "$(digest 1)" ] || fail "An image with a throwaway key for ZFS is published"
# The same image with another certificate for the module stands for one with the lasting key.
mkdir -p "$WORK/lasting"
openssl req -new -x509 -newkey rsa:2048 -noenc -days 30 -subj '/CN=SnakeDen test key/' -keyout /dev/null -outform DER -out "$WORK/lasting/module-signing.der" 2> /dev/null
printf 'FROM %s\nCOPY module-signing.der /usr/share/snakeden/\n' "$REGISTRY/$NAME:second" > "$WORK/lasting/Containerfile"
sudo podman build --quiet --tag "$REGISTRY/$NAME:second" "$WORK/lasting"
sudo podman push --quiet --tls-verify=false "$REGISTRY/$NAME:second"
publish 2 ''
[ -z "$(digest 2)" ] || fail "An image without the version of the den is published"
publish 3
[ -n "$(digest 3)" ] && [ "$(digest 3)" = "$(digest stable)" ] || { cat "$answers/publish-3.txt"; fail "Nothing is published"; }
publish 4
grep -q 'Nothing to do' "$answers/publish-4.txt" && [ -z "$(digest 4)" ] || fail "The same image is published again"
result "publish.sh signs and publishes, refuses a throwaway key, and publishes the same image only once" yes
