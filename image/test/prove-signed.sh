#!/bin/bash
# A machine takes an update only when it is signed with the right key. The keys
# are made here and only for this run.
cd "$(dirname "$0")"; . ./lib.sh; . ./app.sh
answers="$WORK/answers"; mkdir -p "$answers"
name="10.0.2.2:5000/$NAME"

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
with_key first keyed-first
with_key second unsigned
with_key second signed-wrong
with_key second signed-right
# The signature names the image as the machine calls it.
sudo ip address add 10.0.2.2/32 dev lo
sudo mkdir -p /etc/containers/registries.d
printf 'docker:\n  %s:\n    use-sigstore-attachments: true\n' "$name" | sudo tee /etc/containers/registries.d/test.yaml
sign() {
  skopeo copy --quiet --src-tls-verify=false --dest-tls-verify=false --preserve-digests \
    --sign-by-sigstore-private-key "$WORK/$1.private" --sign-passphrase-file "$WORK/password" "docker://$name:signed-$1" "docker://$name:signed-$1"
}
sign wrong; sign right
sudo ip address delete 10.0.2.2/32 dev lo

install_disk keyed-first "$WORK/system.raw"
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
old="$(on uname -r)"
tag signed-right
on bootc upgrade 2>&1 | tail -3
vm_reboot; vm_settled
[ "$(on uname -r)" != "$old" ] || fail "The signed update did not start"
result "Update that is signed with the right key" "installed and started"
vm_stop
