# A network that a machine and the virtual machines in it are part of, like at
# home: this computer is the router. Source this file after lib.sh.
# The router has the address 10.0.2.2, where the machines look for the registry.
export VM_HOST=10.0.2.10 VM_PORT=22
den_mac=52:54:00:12:34:10
guest=10.0.2.11; guest_mac=52:54:00:12:34:11

lan_start() {
  sudo apt-get install -q -y --no-install-recommends dnsmasq-base > /dev/null
  sudo ip link add lan0 type bridge
  sudo ip address add 10.0.2.2/24 dev lan0
  sudo ip link set lan0 up
  sudo sysctl -q net.ipv4.ip_forward=1
  sudo iptables -I FORWARD -i lan0 -j ACCEPT
  sudo iptables -I FORWARD -o lan0 -j ACCEPT
  sudo iptables -t nat -A POSTROUTING -s 10.0.2.0/24 ! -d 10.0.2.0/24 -j MASQUERADE
  sudo dnsmasq --pid-file="$WORK/router.pid" --interface=lan0 --bind-interfaces --except-interface=lo --no-hosts --log-facility="$WORK/router.log" \
    --dhcp-range=10.0.2.100,10.0.2.200,1h --dhcp-authoritative \
    --dhcp-host="$den_mac,$VM_HOST" --dhcp-host="$guest_mac,$guest"
}
# The network of a machine for vm_start.
lan=(-netdev "tap,id=net,ifname=den0,script=$WORK/plug,downscript=no" -device "virtio-net-pci,netdev=net,mac=$den_mac")
printf '#!/bin/sh\nip link set "$1" master lan0 up\n' > "$WORK/plug"; chmod +x "$WORK/plug"

in_guest() { VM_HOST="$guest" VM_USER="${guest_user:-root}" on "$@"; }
# guest_answers WHEN: waits until SSH in the virtual machine answers. It's three machines deep, and its console alone
# can take minutes on some computers.
guest_answers() {
  wait_for "$1" 300 guest_signs in_guest true || {
    on 'incus list; ip -br address; bridge link; iptables -S DOCKER-USER; top -b -n 1 | head -12; journalctl -b -u incus --no-pager | tail -20
      ls -lZ /var/lib/snakeden/machine/seeds; for vm in $(incus list --format csv --columns n); do incus info --show-log "$vm" | tail -30; done' || true
    denials; guest_consoles; fail "$1: the virtual machine does not answer"; }
}
# listens ADDRESS PORT: whether something listens there.
listens() { timeout 5 bash -c "exec 3<>/dev/tcp/$1/$2" 2> /dev/null; }
