#!/bin/bash
# One folder, three ways in: an app, a share for Windows and one for Linux.
cd "$(dirname "$0")"; . ./lib.sh; . ./app.sh; . ./lan.sh; . ./shares.sh
answers="$WORK/answers"; mkdir -p "$answers"
sudo apt-get install -q -y --no-install-recommends smbclient nfs-common > /dev/null
lan_start
tag second
install_disk second "$WORK/system.raw"
truncate -s 4G "$WORK/one.raw" "$WORK/two.raw"
# shellcheck disable=SC2086
vm_start den $system $data
vm_wait
allow_test_registry
make_pool_and_app
make_shares
result "Ports of shares are closed until a file on the machine opens them" yes
open_port 8080
seen_by_app() { curl -fsS --max-time 10 "http://$VM_HOST:8080/$1"; }

all_ways() {
  say "$1: write one file each way, and read all of them each way"
  echo "over smb $1" > "$WORK/smb.txt"
  smb "put $WORK/smb.txt smb.txt; mkdir folder$2; put $WORK/smb.txt folder$2/deep.txt" || { denials; fail "Cannot write over SMB"; }
  sudo mkdir -p /mnt/media
  sudo mount -t nfs4 -o vers=4.2,soft,timeo=100 "$VM_HOST:/mnt/tank/media" /mnt/media || { on 'journalctl -b -u nfs-server -u nfs-mountd --no-pager | tail -20'; denials; fail "Cannot mount over NFS"; }
  echo "over nfs $1" | sudo tee /mnt/media/nfs.txt > /dev/null || { denials; fail "Cannot write over NFS"; }
  on "docker exec web sh -c 'echo by the app $1 > /media/app.txt'"
  for file in smb nfs app; do
    text="$(sudo cat "/mnt/media/$file.txt")"
    [[ "$text" == *"$1" ]] || fail "NFS reads '$text' from $file.txt"
    [ "$(smb "get $file.txt -" 2> /dev/null | tr -d '\r' | grep -F "$1")" = "$text" ] || fail "SMB does not read $file.txt"
    [ "$(seen_by_app "$file.txt")" = "$text" ] || fail "The app does not see $file.txt"
  done
  smb "del smb.txt" ; if [ -e /mnt/media/smb.txt ]; then sleep 4; fi
  [ "$(on 'stat -c %u:%g /mnt/tank/media/nfs.txt /mnt/tank/media/app.txt /mnt/tank/media/folder*/deep.txt | sort -u')" = 1000:1000 ] || { on ls -lan /mnt/tank/media; fail "Files have the wrong owner"; }
  sudo umount /mnt/media
  on 'ls -lanZ /mnt/tank/media' | tee -a "$answers/shares-files.txt"
}
all_ways "one" 1
result "SMB, NFS and an app read and write the same folder, all as user 1000" yes
if smbclient --user "alice%wrong" "//$VM_HOST/media" --command ls; then fail "A wrong password opens the share"; fi
if smbclient --no-pass --user nobody "//$VM_HOST/media" --command ls; then fail "The share opens without a password"; fi
if smbclient --max-protocol=NT1 --user "alice%$smb_password" "//$VM_HOST/media" --command ls 2> /dev/null; then fail "The share speaks SMB1"; fi
result "The share refuses a wrong password, a guest and SMB1" yes
[ "$(on getenforce)" = Enforcing ] || fail "SELinux is not on"
on 'ls -laZ /var/lib/snakeden/samba; pdbedit -L; getsebool samba_export_all_rw nfs_export_all_rw; exportfs -v; testparm -s 2>&1' | tee "$answers/shares-state.txt"

say "Restart"
vm_reboot
shares_answer "After the restart"
all_ways "two" 2
healthy 1
result "Shares, app and pool are back after a restart, with SELinux" "$(on getenforce)"
denials

say "Install the system again: passwords stay, the shares are the business of the agent"
vm_stop
install_disk second "$WORK/system.raw" --keep
# shellcheck disable=SC2086
vm_start den $system $data
vm_wait
on 'pdbedit -L 2>&1; ls -laZ /var/lib/snakeden/samba; ls /etc/snakeden/firewall.d; useradd --uid 1000 --no-create-home --shell /sbin/nologin alice; pdbedit -L' | tee "$answers/shares-again.txt"
grep -q '^alice:1000' "$answers/shares-again.txt" || fail "The password is gone"
on 'printf "[media]\n  path = /mnt/tank/media\n  read only = no\n  valid users = alice\n" >> /etc/samba/shares.conf; systemctl enable --now smb'
smb 'get first.txt -' | grep -q 'from the machine' || fail "The password is no longer right"
result "Passwords of shares stay when the system is installed again" yes
vm_stop
