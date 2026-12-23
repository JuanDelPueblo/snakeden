# Shares of the folder tank/media, which an app uses too. Source this after lib.sh.
smb() { smbclient --max-protocol=SMB3 --user "alice%$smb_password" "//$VM_HOST/media" --command "$1"; }
# For a program of the machine and for a container, whichever it is.
open_port() { on "{ echo 'add rule inet snakeden allowed tcp dport $1 accept'; echo 'add rule inet snakeden published meta l4proto tcp ct original proto-dst $1 accept'; } > /etc/snakeden/firewall.d/$1.nft; systemctl reload snakeden-firewall"; }

make_shares() {
  say "Share a folder that an app uses"
  smb_password="$(openssl rand -hex 12)"
  on 'zfs create tank/media && chown 1000:1000 /mnt/tank/media && echo "from the machine" > /mnt/tank/media/first.txt
    docker run --detach --name web --restart unless-stopped --user 1000:1000 --publish 8080:8080 --volume /mnt/tank/media:/media \
      mirror.gcr.io/library/busybox:1.37@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028 httpd -f -p 8080 -h /media'
  on 'useradd --uid 1000 --no-create-home --shell /sbin/nologin alice && smbpasswd -a -s alice' <<< "$smb_password"$'\n'"$smb_password"
  on 'cat >> /etc/samba/shares.conf' <<'CONF'
[media]
  path = /mnt/tank/media
  read only = no
  valid users = alice
CONF
  on 'echo "/mnt/tank/media 10.0.2.0/24(rw,all_squash,anonuid=1000,anongid=1000)" > /etc/exports.d/snakeden.exports
    testparm -s; systemctl enable --now smb nfs-server && exportfs -v; ss -tlnp' 2>&1 | tee "$answers/shares-made.txt"
  for port in 445 2049; do
    if listens "$VM_HOST" "$port"; then fail "Port $port is open before anybody opened it"; fi
    open_port "$port"
  done
  shares_answer "The first time"
}
shares_answer() {
  local limit=$((SECONDS + 60))
  until smb 'get first.txt -' 2> /dev/null | grep -q 'from the machine'; do
    [ "$SECONDS" -lt "$limit" ] || { smb ls || true; on 'journalctl -b -u smb --no-pager | tail -30; ls -laZ /var/lib/snakeden /var/lib/snakeden/samba /mnt/tank/media'; denials; fail "$1: the share for Windows does not answer"; }
    sleep 1
  done
  listens "$VM_HOST" 2049 || fail "$1: the share for Linux does not answer"
}
