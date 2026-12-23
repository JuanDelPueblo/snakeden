#!/bin/bash
# A virtual machine runs next to an app, over a restart of the machine. Its disk
# is the clone of a disk that existed before, as when it moves from elsewhere.
cd "$(dirname "$0")"; . ./lib.sh; . ./app.sh; . ./lan.sh; . ./shares.sh
answers="$WORK/answers"; mkdir -p "$answers"
sudo apt-get install -q -y --no-install-recommends smbclient > /dev/null
debian=https://cloud.debian.org/images/cloud/trixie/20261217-2695/debian-13-genericcloud-amd64-20261217-2695.qcow2
sum=95353a3ba8480eb3560ccbb6cff82738d9d0fb066cc30fff9ce8d6978468f8cb82d5b935b8f150d3f481f33dba62be6b2236e7a79111e33569762269867a2e42
curl -fsSL --retry 5 -o "$WORK/debian.qcow2" "$debian"
echo "$sum  $WORK/debian.qcow2" | sha512sum --check
printf '#cloud-config\ndisable_root: false\nssh_authorized_keys:\n  - %s\n' "$(cat "$WORK/key.pub")" > "$WORK/user-data"
cloud-localds "$WORK/seed.img" "$WORK/user-data"

lan_start
tag second
install_disk second "$WORK/system.raw"
truncate -s 16G "$WORK/one.raw" "$WORK/two.raw"
export VM_MEMORY=9216
# shellcheck disable=SC2086
vm_start den $system $data
vm_wait
allow_test_registry
in_guest() { VM_HOST="$guest" on "$@"; }
guest_answers() {
  local limit=$((SECONDS + ${1:-420}))
  until in_guest true 2> /dev/null; do
    [ "$SECONDS" -lt "$limit" ] || {
      on 'incus list; incus info --show-log devbox; incus config show --expanded devbox; journalctl -b -u incus --no-pager | tail -50; tail -c 3000 /var/log/incus/devbox/console.log; ip -br address; bridge link; nft list ruleset; iptables -S FORWARD; iptables -S DOCKER-USER' | tee "$answers/vms-silent.txt" || true
      denials; fail "The virtual machine does not answer"; }
    sleep 2
  done
}

say "Put the network card behind a bridge"
on 'ip -br address; nmcli connection show; ls -l /dev/kvm' | tee "$answers/vms-before-bridge.txt"
on 'cat > /var/tmp/make-bridge && chmod 755 /var/tmp/make-bridge' < ./make-bridge
on systemd-run --quiet --collect --unit make-bridge /bin/bash /var/tmp/make-bridge
sleep 5; vm_wait 90
for _ in $(seq 60); do on systemctl is-active --quiet make-bridge || break; sleep 1; done
on /usr/libexec/snakeden/let-bridge-through
on 'journalctl -b -u make-bridge --no-pager; ip -br address; bridge link; nmcli connection show' | tee "$answers/vms-bridge.txt"
on 'ip -4 -br address show br0' | grep -q "$VM_HOST" || fail "The machine has not kept its address on the bridge"
result "The machine keeps its address behind the bridge br0" yes

make_pool_and_app
make_shares
say "A disk that existed before: a zvol with Debian on it"
on 'zfs create -s -V 12G tank/devbox && udevadm settle && cat > /var/tmp/debian.qcow2' < "$WORK/debian.qcow2"
on 'cat > /var/lib/snakeden/seed.img' < "$WORK/seed.img"
on 'qemu-img convert -n -O raw /var/tmp/debian.qcow2 /dev/zvol/tank/devbox && rm /var/tmp/debian.qcow2 && sync && zpool sync tank
  sha256sum /dev/zvol/tank/devbox > /var/tmp/disk-before; zfs snapshot tank/devbox@try && zfs create tank/vms && zfs clone tank/devbox@try tank/vms/devbox && udevadm settle; zfs list -t all'

say "Start a virtual machine from the clone"
start=$SECONDS
on 'incus admin init --preseed' <<'YAML'
storage_pools:
  - { name: default, driver: dir }
profiles:
  - name: default
    devices:
      root: { type: disk, path: /, pool: default, size: 16MiB }
YAML
on "set -eux
  incus create --empty --vm devbox -c limits.cpu=2 -c limits.memory=1536MiB -c security.secureboot=false -c boot.autostart=true -c boot.host_shutdown_timeout=120
  incus config device add devbox disk disk source=/dev/zvol/tank/vms/devbox boot.priority=10 io.cache=none
  incus config device add devbox seed disk source=/var/lib/snakeden/seed.img readonly=true
  incus config device add devbox network nic nictype=bridged parent=br0 hwaddr=$guest_mac
  incus start devbox" || { on 'incus info --show-log devbox; journalctl -b -u incus --no-pager | tail -60'; denials; fail "The virtual machine does not start"; }
guest_answers
result "A virtual machine from the clone of an existing disk answers in the network, Incus $(on incus version | tail -1)" "yes, after $((SECONDS - start)) seconds"
on 'incus list; incus config show devbox; ps -eo user,label,args | grep [q]emu-kvm; ps -eo label,args | grep [i]ncusd; free -m' | tee "$answers/vms-running.txt"
# O_DIRECT: what a virtual machine has saved is on the pool, also when the power goes.
on 'pid="$(pgrep -x qemu-kvm)"; for fd in /proc/$pid/fd/*; do case "$(readlink "$fd")" in /dev/zd*) awk "/^flags/ { print \$2 }" "/proc/$pid/fdinfo/${fd##*/}" ;; esac; done; ls -l "/proc/$pid/fd" >&2' | tee "$answers/vms-disk-flags.txt"
flags="$(tail -1 "$answers/vms-disk-flags.txt")"
[ -n "$flags" ] && [ $((8#$flags & 8#40000)) != 0 ] || fail "The virtual machine writes to its disk through a cache"
in_guest 'cloud-init status --wait > /dev/null; ip -br address; ip -br link; mokutil --sb-state 2>&1; lsblk; cat /proc/cmdline' | tee "$answers/vms-guest.txt"

connected() {
  in_guest "ping -c 2 -W 2 10.0.2.2 > /dev/null && ping -c 2 -W 2 $VM_HOST > /dev/null && timeout 20 bash -c 'exec 3<>/dev/tcp/deb.debian.org/80'" || fail "$1: the virtual machine reaches nothing"
  on ping -c 2 -W 2 "$guest" > /dev/null || fail "$1: the machine does not reach its virtual machine"
  listens "$guest" 22 || fail "$1: nobody reaches the virtual machine"
  app_is_back "$2"
  listens "$VM_HOST" 5432 || fail "$1: nobody reaches the app"
  shares_answer "$1"
}
open_port 5432
connected "The first start" 1

say "Docker's rules, when bridges go through them"
on 'iptables -S FORWARD; iptables -S DOCKER-USER; lsmod | grep br_netfilter; modprobe br_netfilter; sysctl -w net.bridge.bridge-nf-call-iptables=1 net.bridge.bridge-nf-call-ip6tables=1' | tee "$answers/vms-rules.txt" || true
connected "With br_netfilter" 1
on 'iptables -D DOCKER-USER -i br0 -o br0 -j ACCEPT'
if listens "$guest" 22; then result "With br_netfilter and without the rule for br0" "still connected"
else result "With br_netfilter and without the rule for br0" "Docker cuts the virtual machine off"; fi
on /usr/libexec/snakeden/let-bridge-through
connected "With the rule again" 1
result "A virtual machine, an app and shares work next to each other, with Docker's rules and the firewall" yes

say "Restart the machine"
write_note
in_guest 'echo "written before the restart" > /root/file'
result "Restart with a virtual machine until SSH answers" "$(vm_reboot 600)"
start=$SECONDS
guest_answers
result "The virtual machine is back by itself" "yes, $((SECONDS - start)) seconds after the machine"
[ "$(in_guest cat /root/file)" = "written before the restart" ] || fail "The virtual machine has lost a file"
in_guest 'journalctl --list-boots --no-pager; journalctl -b -1 -o short-precise --no-pager | tail -15' | tee "$answers/vms-guest-stopped.txt"
grep -qE 'Reached target.*(poweroff|Power-Off|shutdown|Power Off)|Powering off|System is powering down|Journal stopped' "$answers/vms-guest-stopped.txt" || fail "The virtual machine was cut off"
on 'journalctl -b -1 -o short-precise --no-pager | grep -E "incus|docker.service|zfs|virtual machines|pools|unmount" | tail -40' | tee "$answers/vms-shutdown-order.txt"
result "The virtual machine was shut down cleanly with the machine" yes
connected "After the restart" 2
healthy 2
[ "$(on getenforce)" = Enforcing ] || fail "SELinux is not on"

say "The old disk"
on 'zfs get -Hp -o value written@try tank/devbox; sha256sum --check /var/tmp/disk-before' > "$answers/vms-old-disk.txt"
grep -q "OK$" "$answers/vms-old-disk.txt" || fail "The old disk has changed"
result "The disk that the clone was made from is untouched" yes

say "Without the virtual machine's Incus"
on 'systemctl restart incus; sleep 3; incus list' | tee -a "$answers/vms-running.txt"
listens "$guest" 22 || fail "Restarting Incus stops the virtual machine"
result "The virtual machine goes on while Incus restarts" yes

say "Virtual machines that SELinux keeps apart"
on 'mkdir -p /etc/systemd/system/incus.service.d; printf "[Service]\nEnvironment=INCUS_SECURITY_SELINUX=true\n" > /etc/systemd/system/incus.service.d/selinux.conf
  systemctl daemon-reload; incus stop devbox --timeout 90; systemctl restart incus; incus start devbox; sleep 5; incus list; ps -eo label,user,comm | grep qemu; ls -laZ /dev/zd* /var/lib/snakeden/seed.img; journalctl -b -u incus --no-pager -o cat | tail -15' 2>&1 | tee "$answers/vms-svirt.txt" || true
started=no; for _ in $(seq 120); do if in_guest true 2> /dev/null; then started=yes; break; fi; sleep 2; done
result "With INCUS_SECURITY_SELINUX, the virtual machine starts" "$started, as $(on 'ps -eo label,comm | grep qemu-kvm | cut -d" " -f1')"
denials
on 'systemctl --failed --no-pager; journalctl -b -p err --no-pager | tail -40' | tee "$answers/vms-errors.txt"
vm_stop
