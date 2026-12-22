#!/bin/bash
# Secure Boot: ZFS is refused until a person has enrolled the key that signed it.
# This presses the keys in the blue screen of MokManager like that person would.
cd "$(dirname "$0")"; . ./lib.sh
answers="$WORK/answers"; mkdir -p "$answers"
export OVMF_CODE=/usr/share/OVMF/OVMF_CODE_4M.secboot.fd OVMF_VARS=/usr/share/OVMF/OVMF_VARS_4M.ms.fd
sudo apt-get install -q -y --no-install-recommends sbsigntool socat > /dev/null

# signed_like_a_release VERSION: the same image, with the modules signed by one
# lasting key. The key is made here and only for this run.
openssl req -new -x509 -newkey rsa:3072 -noenc -days 30 -subj '/CN=SnakeDen test key/' \
  -keyout "$WORK/module.key" -out "$WORK/module.pem" 2> /dev/null
signed_like_a_release() {
  local folder="$WORK/signed-$1" from="$REGISTRY/$NAME:$1" container kernel
  mkdir -p "$folder"
  sudo podman pull --quiet --tls-verify=false "$from"
  kernel="$(sudo podman run --rm "$from" ls /usr/lib/modules)"
  container="$(sudo podman create "$from")"
  sudo podman cp "$container:/usr/lib/modules/$kernel/extra" "$folder/extra"
  sudo podman rm "$container" > /dev/null
  sudo chown -R "$USER" "$folder"
  xz --decompress "$folder"/extra/*.xz
  for module in "$folder"/extra/*.ko; do
    kmodsign sha512 "$WORK/module.key" "$WORK/module.pem" "$module"
    xz --check=crc32 "$module"
  done
  openssl x509 -in "$WORK/module.pem" -outform DER -out "$folder/module-signing.der"
  printf 'FROM %s\nCOPY --chown=0:0 extra/ /usr/lib/modules/%s/extra/\nCOPY --chown=0:0 module-signing.der /usr/share/snakeden/\nRUN depmod %s\n' \
    "$from" "$kernel" "$kernel" > "$folder/Containerfile"
  sudo podman build --quiet --tag "$REGISTRY/$NAME:signed-$1" "$folder"
  sudo podman push --quiet --tls-verify=false "$REGISTRY/$NAME:signed-$1"
}

press() { echo "sendkey $1" | sudo socat - "unix-connect:$WORK/monitor" > /dev/null; sleep 0.3; }
seen_until=0
# on_console TEXT: waits until the console shows it, after what it showed before.
on_console() {
  local limit=$((SECONDS + 180))
  until sudo tail -c "+$((seen_until + 1))" "$WORK/safe.log" | grep -aqF "$1"; do
    [ "$SECONDS" -lt "$limit" ] || { sudo tail -c 3000 "$WORK/safe.log"; fail "The console does not show: $1"; }
    sleep 0.3
  done
  sleep 1
  seen_until="$(sudo stat -c %s "$WORK/safe.log")"
}

say "Two versions, signed with one key"
signed_like_a_release first
signed_like_a_release second
tag signed-first
install_disk signed-first "$WORK/system.raw"

say "Start with Secure Boot"
# shellcheck disable=SC2046
vm_start safe $(disk "$WORK/system.raw" system) -global driver=cfi.pflash01,property=secure,value=on
vm_wait
on mokutil --sb-state | tee "$answers/secureboot-state.txt" | grep -q 'SecureBoot enabled' || fail "Secure Boot is off"
on 'modprobe zfs' 2>&1 | tee "$answers/secureboot-refused.txt" || true
on 'cat /sys/kernel/security/lockdown; dmesg | grep -iE "lockdown|module|x509|integrity|zfs"' | tee -a "$answers/secureboot-refused.txt" || true
if on zpool version 2> /dev/null | grep -q zfs-kmod; then fail "ZFS is loaded without the key"; fi
on 'systemctl --failed --no-pager; systemctl is-active docker sshd tailscaled snakeden-firewall; docker version --format {{.Server.Version}}' | tee "$answers/secureboot-without-zfs.txt" || true
result "Proof 7, Secure Boot refuses ZFS before the key is enrolled" "$(tail -1 <<< "$(grep -i 'could not insert' "$answers/secureboot-refused.txt")")"

say "Enroll the key like a person"
printf 'snakeden\nsnakeden\n' | on mokutil --import /usr/share/snakeden/module-signing.der
on mokutil --list-new | grep -E 'Subject|SHA1'
seen_until="$(sudo stat -c %s "$WORK/safe.log")"
before="$(boot_id)"
on systemctl reboot || true
on_console 'Press any key'; press ret
on_console 'Enroll MOK'; press down; press ret
on_console 'Continue'; press down; press ret
on_console 'Yes'; press down; press ret
on_console 'Password'; for key in s n a k e d e n ret; do press "$key"; done
on_console 'Reboot'; press ret
vm_wait_new_boot "$before" 300
on zfs version | grep zfs-kmod || { on 'dmesg | grep -iE "x509|MOK|zfs|module"'; fail "ZFS does not load with the key"; }
on 'mokutil --sb-state; mokutil --list-enrolled | grep Subject:; cat /sys/kernel/security/lockdown; cat /proc/keys | grep -iE "machine|platform|SnakeDen"; systemctl --failed --no-pager' | tee "$answers/secureboot-enrolled.txt"
result "Proof 7, ZFS loads with Secure Boot after the key was enrolled" yes

say "An app and its network work under lockdown"
on docker run --rm --publish 8080:80 mirror.gcr.io/library/alpine:3 true
on 'systemctl is-active tailscaled; ls -l /dev/net/tun; ip link show tailscale0' || true

say "An update that is signed with the same key needs nobody"
printf '[[registry]]\nlocation = "10.0.2.2:5000"\ninsecure = true\n' | on 'cat > /etc/containers/registries.conf.d/50-test.conf'
tag signed-second
old="$(on uname -r)"
on bootc upgrade 2>&1 | tail -2
vm_reboot
[ "$(on uname -r)" != "$old" ] || fail "The kernel is the same"
on zfs version | grep zfs-kmod || fail "ZFS does not load after the update"
result "Proof 7, an update signed with the same key needs nobody" yes

say "An update that is signed with another key goes back by itself"
good="$(on bootc status --json | jq -r .status.booted.image.imageDigest)"
tag second
on bootc upgrade 2>&1 | tail -2
start=$SECONDS
on systemctl reboot || true
sleep 20
until [ "$(on bootc status --json 2> /dev/null | jq -r .status.booted.image.imageDigest)" = "$good" ] && on systemctl is-active --quiet greenboot-healthcheck.service; do
  [ $((SECONDS - start)) -lt 900 ] || fail "It does not go back"
  sleep 5
done
on zfs version | grep zfs-kmod
result "Proof 7, an update signed with another key goes back by itself" "yes, after $((SECONDS - start)) seconds"
vm_stop
