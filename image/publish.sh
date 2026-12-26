#!/bin/bash
# publish.sh NUMBER: signs the image that was proven and puts it where machines
# look for updates. .github/workflows/image.yml runs it after all proofs. It
# needs the registry with the images, as image/test/prepare.sh starts it, and
#   DEN_VERSION                     the den that "snakeden setup" installs
#   MODULE_CERT                     expected ZFS module certificate in PEM format
#   SIGNING_KEY, SIGNING_PASSWORD   the key from "skopeo generate-sigstore-key"
#   REGISTRY_TOKEN, REGISTRY_USER   who may write to the registry
set -euo pipefail
number="$1"
from=localhost:5000/snakeden-os:second
to="${PUBLISH_TO:-ghcr.io/juandelpueblo/snakeden-os}" # Another place only in the proof.
work="$(mktemp --directory)"
trap 'rm --recursive --force "$work"' EXIT

# Without it, nobody can set up a first machine with this image.
[ -n "${DEN_VERSION:-}" ] || { echo "There is no published version of the den" >&2; exit 1; }

# The machines know only this key. An image without it could never be replaced.
public="${PUBLIC_KEY:-image/root/usr/share/snakeden/image-signing.pub}"
[ -s "$public" ] || { echo "There is no public key in $public" >&2; exit 1; }
(umask 077; printf '%s\n' "$SIGNING_KEY" > "$work/key"; printf '%s\n' "$SIGNING_PASSWORD" > "$work/password")
sudo mkdir -p /etc/containers/registries.d
printf 'docker:\n  %s:\n    use-sigstore-attachments: true\n' "$to" | sudo tee /etc/containers/registries.d/snakeden.yaml > /dev/null
[ -z "${REGISTRY_TOKEN:-}" ] || skopeo login --username "$REGISTRY_USER" --password-stdin ghcr.io <<< "$REGISTRY_TOKEN"

# Machines with Secure Boot know the lasting key only.
sudo podman pull --quiet --tls-verify=false "$from" > /dev/null
if ! sudo podman run --rm "$from" cat /usr/share/snakeden/module-signing.der |
    openssl x509 -inform DER -outform DER -out "$work/module.der"; then
  echo "Could not read the ZFS module signing certificate" >&2; exit 1
fi
subject="$(openssl x509 -inform DER -noout -subject -in "$work/module.der")"
if [[ "$subject" == *throwaway* ]]; then
  echo "The ZFS module isn't signed with the lasting key" >&2; exit 1
fi

if ! openssl x509 -outform DER -out "$work/expected.der" <<< "${MODULE_CERT:-}" ||
   ! cmp --silent "$work/expected.der" "$work/module.der"; then
  echo "The ZFS module certificate does not match the configured release certificate" >&2; exit 1
fi

# Nothing is published when nothing has changed, so that machines don't restart
# for an update that has the same in it. A newer program alone is no reason: the
# program updates itself on machines that have joined.
contents() {
  sudo podman pull --quiet "$@" > /dev/null
  sudo podman run --rm --entrypoint /bin/bash "${@: -1}" -c '. /usr/share/snakeden/release; echo "$SOURCE"; rpm --query --all | sort' | sha256sum
}
if skopeo inspect "docker://$to:stable" > /dev/null 2>&1 && [ "$(contents "$to:stable")" = "$(contents --tls-verify=false "$from")" ]; then
  echo "The published image has the same in it. Nothing to do."
  exit 0
fi

skopeo copy --src-tls-verify=false --preserve-digests \
  --sign-by-sigstore-private-key "$work/key" --sign-passphrase-file "$work/password" \
  "docker://$from" "docker://$to:$number"

# As a machine would take it: with the public key, or not at all.
jq --null-input --arg name "$to" --arg key "$(realpath "$public")" \
  '{ default: [{ type: "reject" }], transports: { docker: { ($name): [{ type: "sigstoreSigned", keyPath: $key, signedIdentity: { type: "matchRepository" } }] } } }' > "$work/policy.json"
skopeo copy --policy "$work/policy.json" "docker://$to:$number" "dir:$work/image" > /dev/null
skopeo copy --policy "$work/policy.json" --preserve-digests "docker://$to:$number" "docker://$to:stable"
echo "- Published as $to:$number and stable" >> "${GITHUB_STEP_SUMMARY:-/dev/stdout}"
