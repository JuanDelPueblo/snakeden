#!/bin/bash
# Secure Boot: ZFS is refused until a person has enrolled the key that signed it.
# This presses the keys in the blue screen of MokManager like that person would.
cd "$(dirname "$0")"; . ./lib.sh; . ./app.sh
answers="$WORK/answers"; mkdir -p "$answers"
export OVMF_CODE=/usr/share/OVMF/OVMF_CODE_4M.secboot.fd OVMF_VARS=/usr/share/OVMF/OVMF_VARS_4M.ms.fd
sudo apt-get install -q -y --no-install-recommends sbsigntool socat > /dev/null

# signed_like_a_release VERSION: the same image, with the modules signed by one
# lasting key. The key is made here and only for this run. It cannot sign other
# certificates, and the long number says that it is only for modules: shim then
# refuses a bootloader or a kernel that is signed with it.
openssl req -new -x509 -newkey rsa:3072 -noenc -days 30 -subj '/CN=SnakeDen test key/' \
  -addext basicConstraints=critical,CA:FALSE -addext keyUsage=digitalSignature \
  -addext extendedKeyUsage=codeSigning,1.3.6.1.4.1.2312.16.1.2 \
  -keyout "$WORK/module.key" -outform DER -out "$WORK/module.der" 2> /dev/null
signed_like_a_release() {
  local folder="$WORK/signed-$1" from="$REGISTRY/$NAME:$1" container kernel
  mkdir -p "$folder"
  sudo podman pull --quiet --tls-verify=false "$from"
  kernel="$(sudo podman run --rm "$from" ls /usr/lib/modules)"
  container="$(sudo podman create "$from")"
  sudo podman cp "$container:/usr/lib/modules/$kernel/extra" "$folder/extra"
  sudo podman rm "$container" > /dev/null
  sudo chown -R "$(id -u):$(id -g)" "$folder"
  xz --decompress "$folder"/extra/*.xz
  for module in "$folder"/extra/*.ko; do
    kmodsign sha512 "$WORK/module.key" "$WORK/module.der" "$module"
    xz --check=crc32 "$module"
  done
  cp "$WORK/module.der" "$folder/module-signing.der"
  printf 'FROM %s\nCOPY --chown=0:0 extra/ /usr/lib/modules/%s/extra/\nCOPY --chown=0:0 module-signing.der /usr/share/snakeden/\nRUN depmod %s\n' \
    "$from" "$kernel" "$kernel" > "$folder/Containerfile"
  sudo podman build --quiet --tag "$REGISTRY/$NAME:signed-$1" "$folder"
  sudo podman push --quiet --tls-verify=false "$REGISTRY/$NAME:signed-$1"
}

monitor() { echo "$1" | sudo socat - "unix-connect:$WORK/monitor" > /dev/null; sleep 0.3; }
press() { monitor "sendkey $1"; }
seen_until=0; screens=0
# on_console TEXT: waits until the console shows it, after what it showed before.
on_console() {
  local limit=$((SECONDS + 180))
  until sudo tail -c "+$((seen_until + 1))" "$WORK/safe.log" | grep -aqF "$1"; do
    [ "$SECONDS" -lt "$limit" ] || { sudo tail -c 3000 "$WORK/safe.log"; fail "The console does not show: $1"; }
    sleep 0.3
  done
  sleep 1
  seen_until="$(sudo stat -c %s "$WORK/safe.log")"
  screens=$((screens + 1)); monitor "screendump $answers/secureboot-screen-$screens.png -f png"
  sudo chmod a+r "$answers"/*.png
}
# ask_to_enroll FILE: what a person types on the machine. The password is only
# for the blue screen after the next start.
ask_to_enroll() {
  printf 'snakeden\nsnakeden\n' | on mokutil --import "$1"
  on mokutil --list-new | grep -E 'Subject|SHA1' || fail "The key does not wait for the next start"
}
# enroll_on_console: what a person does in the blue screen after the start.
enroll_on_console() {
  on_console 'Press any key'; press ret
  on_console 'Enroll MOK'; press down; press ret
  on_console '[Enroll MOK]'; press down; press ret
  on_console 'Yes'; press down; press ret
  on_console 'Password'; for key in s n a k e d e n ret; do press "$key"; done
  on_console 'Reboot'; press ret
}
start_safe() {
  # shellcheck disable=SC2046
  vm_start safe $(disk "$1" system) -global driver=cfi.pflash01,property=secure,value=on
}

say "Two versions, signed with one key"
signed_like_a_release first
signed_like_a_release second
tag signed-first
install_disk signed-first "$WORK/system.raw"

say "Start with Secure Boot"
start_safe "$WORK/system.raw"
vm_wait
on mokutil --sb-state | tee "$answers/secureboot-state.txt" | grep -q 'SecureBoot enabled' || fail "Secure Boot is off"
before="$(boot_id)"; sleep 90
[ "$(boot_id)" = "$before" ] || fail "The machine restarts by itself without the key"
on 'modprobe zfs' 2>&1 | tee "$answers/secureboot-refused.txt" || true
on 'cat /sys/kernel/security/lockdown; dmesg | grep -iE "lockdown|module|x509|integrity|zfs"' | tee -a "$answers/secureboot-refused.txt" || true
if on zfs version 2> /dev/null | grep -q zfs-kmod; then fail "ZFS is loaded without the key"; fi
on 'systemctl is-active sshd docker tailscaled snakeden-firewall; docker run --rm mirror.gcr.io/library/busybox:1.37@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028 echo a container runs; systemctl --failed --no-pager' | tee "$answers/secureboot-without-zfs.txt" || true
on 'journalctl --list-boots --no-pager; journalctl -b -u "greenboot*" -u "zfs*" --no-pager; journalctl -b --no-pager | grep -i "ordering cycle"' | tee "$answers/secureboot-greenboot-without-key.txt" || true
grep -q 'a container runs' "$answers/secureboot-without-zfs.txt" || fail "Docker does not work without ZFS"
result "Proof 7, Secure Boot refuses ZFS before the key is enrolled" "$(grep -m1 -i 'could not insert' "$answers/secureboot-refused.txt")"
result "A new machine without the key" "started $(on 'journalctl --list-boots --no-pager | grep -c UTC') time, SSH and Docker work, only ZFS is missing"

say "Enroll the key like a person"
ask_to_enroll /usr/share/snakeden/module-signing.der
seen_until="$(sudo stat -c %s "$WORK/safe.log")"
before="$(boot_id)"
on systemctl reboot || true
enroll_on_console
vm_wait_new_boot "$before" 300
on zfs version | grep zfs-kmod || { on 'dmesg | grep -iE "x509|MOK|zfs|module"'; fail "ZFS does not load with the key"; }
on 'mokutil --sb-state; mokutil --list-enrolled | grep Subject:; cat /sys/kernel/security/lockdown; cat /proc/keys | grep -iE "machine|platform|SnakeDen"; systemctl --failed --no-pager' | tee "$answers/secureboot-enrolled.txt"
result "Proof 7, ZFS loads with Secure Boot after the key was enrolled" yes

say "An app and its network work under lockdown"
on docker run --detach --name web --publish 8080:8080 mirror.gcr.io/library/busybox:1.37@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028 sh -c '"echo works > /index.html; httpd -f -p 8080 -h /"'
on docker run --detach --name periphery --volume /var/run/docker.sock:/var/run/docker.sock --volume /proc:/proc \
  ghcr.io/moghtech/komodo-periphery:2.4.0@sha256:f7bc1821f469c3e689411467685d210a785e6a76cc51337113dbced26a5ddef3
sleep 5
on truncate -s 1G /var/tmp/test.raw
{
  on curl -fsS http://127.0.0.1:8080/index.html &&
  on docker exec web nslookup mirror.gcr.io &&
  on docker exec periphery docker ps --format '{{.Names}}' &&
  on 'systemctl is-active tailscaled && ip -details link show tailscale0' &&
  on 'zpool create -R /mnt -o cachefile=none test /var/tmp/test.raw && zpool list && zpool destroy test' &&
  on 'dmesg | grep -i lockdown'
} 2>&1 | tee "$answers/secureboot-lockdown.txt" || fail "Something does not work under lockdown"
result "Docker, Periphery, the device of Tailscale and a pool work with Secure Boot" yes

say "An update that is signed with the same key needs nobody"
allow_test_registry
tag signed-second
old="$(on uname -r)"
on bootc upgrade 2>&1 | tail -2
vm_reboot
[ "$(on uname -r)" != "$old" ] || fail "The kernel is the same"
on zfs version | grep zfs-kmod || fail "ZFS does not load after the update"
result "Proof 7, an update signed with the same key needs nobody" yes

say "Ask from another system on the same machine, before the installation"
# The request is in the memory of the mainboard and not on the disk, so any Linux
# on the machine can make it, such as the installer. This key is also of the plain
# kind that openssl makes without options.
sudo podman run --rm "$REGISTRY/$NAME:second" cat /usr/share/snakeden/module-signing.der > "$WORK/second.der"
on 'cat > /run/second.der' < "$WORK/second.der"
ask_to_enroll /run/second.der
vm_stop
install_disk second "$WORK/again.raw"
seen_until=0
start_safe "$WORK/again.raw"
enroll_on_console
vm_wait
on zfs version | grep zfs-kmod || fail "ZFS does not load at the first start"
on 'mokutil --list-enrolled | grep Subject:; dmesg | grep -i x509; keyctl list %:.machine; keyctl list %:.platform; systemctl --failed --no-pager' | tee "$answers/secureboot-before-installing.txt" || true
result "Proof 7, a key that was asked for before the installation works from the first start" yes

say "An update that is signed with another key goes back by itself"
good="$(on bootc status --json | jq -r .status.booted.image.imageDigest)"
allow_test_registry
tag first # Nobody has enrolled the key of this one.
on bootc upgrade 2>&1 | tail -2
start=$SECONDS
on systemctl reboot || true
sleep 20
until [ "$(on bootc status --json 2> /dev/null | jq -r .status.booted.image.imageDigest)" = "$good" ] && on systemctl is-active --quiet greenboot-healthcheck.service; do
  [ $((SECONDS - start)) -lt 600 ] || { cat "$answers/secureboot-other-key.txt"; fail "It does not go back"; }
  on 'cat /proc/sys/kernel/random/boot_id; /usr/libexec/snakeden/version; journalctl -b -u greenboot-healthcheck -o cat --no-pager; grub2-editenv - list' >> "$answers/secureboot-other-key.txt" 2> /dev/null || true
  sleep 5
done
on zfs version | grep zfs-kmod
on 'journalctl --no-pager | grep -iE "greenboot|key was rejected|unavailable key|not permitted"' >> "$answers/secureboot-other-key.txt" || true
result "Proof 7, an update signed with another key goes back by itself" "yes, after $((SECONDS - start)) seconds"
vm_stop
