#!/bin/bash
# Updates that cannot work: the machine has to come back by itself.
cd "$(dirname "$0")"; . ./lib.sh; . ./app.sh
answers="$WORK/answers"; mkdir -p "$answers"

tag second
install_disk second "$WORK/system.raw"
truncate -s 4G "$WORK/one.raw" "$WORK/two.raw"
# shellcheck disable=SC2086
vm_start den $system $data
vm_wait
allow_test_registry
make_pool_and_app
healthy 1
good="$(booted)"

# broken VERSION NOTES: updates to it, and waits for the good version.
broken() {
  say "Update to $1"
  tag "$1"
  on bootc upgrade 2>&1 | tail -3
  write_note
  on 'systemctl status ostree-finalize-staged greenboot-set-rollback-trigger --no-pager; grub2-editenv - list' || true
  local start=$SECONDS notes="$2"
  on systemctl reboot || true
  sleep 20
  while :; do
    [ $((SECONDS - start)) -lt 600 ] || {
      tail -40 "$answers/starts-$1.txt"
      on 'journalctl -o short-precise --no-pager -u greenboot-healthcheck -u greenboot-set-rollback-trigger -u ostree-finalize-staged | tail -150' || true
      sudo grep -acE 'Kernel panic - not' "$WORK/den.log" || true
      fail "It does not go back from $1"; }
    on 'cat /proc/sys/kernel/random/boot_id; /usr/libexec/snakeden/version; journalctl -b -u greenboot-healthcheck -o cat --no-pager; grub2-editenv - list' \
      >> "$answers/starts-$1.txt" 2> /dev/null || true
    # Greenboot has gone back when the good version is running and content.
    if [ "$(booted 2>/dev/null || true)" = "$good" ] && on systemctl is-active --quiet greenboot-healthcheck.service; then break; fi
    sleep 5
  done
  result "Proof 5b, going back by itself from $1" "yes, after $((SECONDS - start)) seconds"
  healthy "$notes"
  status "back-from-$1"
  [ "$(jq -r .status.rollback.image.imageDigest "$answers/back-from-$1.json")" = "$(skopeo inspect --tls-verify=false --format '{{.Digest}}' "docker://$REGISTRY/$NAME:$1")" ] ||
    fail "The machine never had $1"
  on journalctl --list-boots --no-pager
  on 'journalctl --no-pager | grep -i greenboot | tail -60' > "$answers/greenboot-$1.txt" || true
}
broken broken-zfs 2
broken broken-ssh 3
broken broken-start 4
broken broken-hang 5
vm_stop

