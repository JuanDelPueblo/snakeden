# The system in the virtual machines of the machine, three machines deep. Source
# this after lib.sh.
debian=https://cloud.debian.org/images/cloud/trixie/20261217-2695/debian-13-genericcloud-amd64-20261217-2695.qcow2
sum=95353a3ba8480eb3560ccbb6cff82738d9d0fb066cc30fff9ce8d6978468f8cb82d5b935b8f150d3f481f33dba62be6b2236e7a79111e33569762269867a2e42

# make_guest [COMMAND...]: a Debian that the key of lib.sh opens, as
# $WORK/guest.qcow2. The command can change it before: it runs with the folder of
# its files as the last word.
make_guest() {
  local loop files="$WORK/debian/var/lib/cloud/seed/nocloud"
  curl -fsSL --retry 5 -o "$WORK/debian.qcow2" "$debian"
  echo "$sum  $WORK/debian.qcow2" | sha512sum --check
  qemu-img convert -O raw "$WORK/debian.qcow2" "$WORK/debian.raw"
  loop="$(sudo losetup --find --show --partscan "$WORK/debian.raw")"; sleep 2
  mkdir -p "$WORK/debian"; sudo mount "${loop}p1" "$WORK/debian"
  sudo mkdir -p "$files"
  echo 'instance-id: guest' | sudo tee "$files/meta-data" > /dev/null
  printf '#cloud-config\ndisable_root: false\nssh_authorized_keys:\n  - %s\n' "$(cat "$WORK/key.pub")" | sudo tee "$files/user-data" > /dev/null
  # Each letter on the serial console stops all three machines for a moment. Some
  # computers of GitHub took more than ten minutes for a start because of that.
  sudo sed -i -E '/vmlinuz/ s/ (console=ttyS0|earlyprintk=)[^ ]*//g; /vmlinuz/ s/$/ quiet/' "$WORK/debian/boot/grub/grub.cfg"
  if sudo grep -E 'vmlinuz.*ttyS0' "$WORK/debian/boot/grub/grub.cfg"; then fail "The guest still writes to the serial console"; fi
  if [ $# -gt 0 ]; then "$@" "$WORK/debian"; fi
  sudo umount "$WORK/debian"; sudo losetup --detach "$loop"
  qemu-img convert -c -O qcow2 "$WORK/debian.raw" "$WORK/guest.qcow2"; rm "$WORK/debian.raw" "$WORK/debian.qcow2"
}
in_guest() { VM_HOST="$guest" on "$@"; }
# guest_answers WHEN: waits until SSH in the virtual machine answers.
guest_answers() {
  local limit=$((SECONDS + 700))
  until in_guest true 2> /dev/null; do
    [ "$SECONDS" -lt "$limit" ] || {
      on 'incus list; ip -br address; bridge link; iptables -S DOCKER-USER; top -b -n 1 | head -12; journalctl -b -u incus --no-pager | tail -20
        for vm in $(incus list --format csv --columns n); do echo "--- $vm"; incus info --show-log "$vm" | tail -30; incus console "$vm" --show-log | tail -c 2000; done' || true
      denials; fail "$1: the virtual machine does not answer"; }
    sleep 2
  done
}
