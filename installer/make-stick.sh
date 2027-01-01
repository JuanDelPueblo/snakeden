#!/bin/bash
# Makes a USB stick that installs Debian without a screen or a keyboard, with Docker, Tailscale and SnakeDen.
# docs/unattended-install.md explains it.
set -euo pipefail

usage() {
  cat <<'TEXT'
Usage: make-stick.sh --name NAME --user NAME --ssh-key FILE [options] IMAGE

Writes the content of the USB stick to the file IMAGE.

  --name NAME           the name of the server
  --user NAME           your account on the server. It gets the number 1000 and may use sudo
  --ssh-key FILE        your public SSH key, such as ~/.ssh/id_ed25519.pub
  --password-file FILE  a file with the password of the account. Without it, this asks for one
  --disk SERIAL         the serial number of the disk that gets Debian. It loses its content.
                        Without it, the server must have only one disk
  --address ADDRESS     a fixed address, such as 192.168.1.10/24. Without it, the server asks DHCP for one
  --gateway ADDRESS     with --address: the router, such as 192.168.1.1
  --dns "ADDRESSES"     with --address: the DNS servers. Without it, the router
  --snakeden VERSION    the version of SnakeDen, such as 0.1.461, or "none". Without it, the newest one
  --tailscale-key FILE  a file with an auth key, which adds the server to your Tailscale network
  --time-zone ZONE      such as Europe/Berlin. Without it, UTC
  --kernel OPTIONS      for Linux, such as console=ttyS0,115200n8 for a server with a serial port
  --include FOLDER      files that the server gets in /var/lib/first-start/extra. The program
                        first-start.sh in there runs at the end of the first start
  --wait                only install when somebody chooses it in the menu of the stick
  --debian FILE         the "netinst" image of Debian, when you have it already
TEXT
}
fail() { echo "$*" >&2; exit 1; }

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
name='' user='' ssh_key='' password_file='' serial='' snakeden=newest tailscale_key='' zone=Etc/UTC
address='' gateway='' dns=''
kernel='' include='' start=install debian='' image=''
while [ $# -gt 0 ]; do
  case "$1" in
    --help | -h) usage; exit ;;
    --wait) start=disk; shift; continue ;;
    --*) [ $# -ge 2 ] || fail "$1 needs a value." ;;
    *) [ -z "$image" ] || fail "There are two names for the image: $image and $1"; image="$1"; shift; continue ;;
  esac
  case "$1" in
    --name) name="$2" ;;
    --user) user="$2" ;;
    --ssh-key) ssh_key="$2" ;;
    --password-file) password_file="$2" ;;
    --disk) serial="$2" ;;
    --address) address="$2" ;;
    --gateway) gateway="$2" ;;
    --dns) dns="$2" ;;
    --snakeden) snakeden="$2" ;;
    --tailscale-key) tailscale_key="$2" ;;
    --time-zone) zone="$2" ;;
    --kernel) kernel="$2" ;;
    --include) include="$2" ;;
    --debian) debian="$2" ;;
    *) fail "Unknown option: $1" ;;
  esac
  shift 2
done
if [ -z "$image" ] || [ -z "$name" ] || [ -z "$user" ] || [ -z "$ssh_key" ]; then usage >&2; exit 2; fi

# These values go into a file with its own rules, so only plain ones are allowed.
[[ "$name" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || fail "The name of a server has only small letters, digits and hyphens: $name"
[[ "$user" =~ ^[a-z][a-z0-9-]{0,31}$ && "$user" != root ]] || fail "This can't be the name of an account: $user"
[[ "$serial" =~ ^[A-Za-z0-9._-]*$ ]] || fail "This isn't a serial number: $serial"
ip='[0-9]{1,3}(\.[0-9]{1,3}){3}'
if [ -n "$address$gateway$dns" ]; then
  [[ "$address" =~ ^$ip/([0-9]|[12][0-9]|3[0-2])$ ]] || fail "The address needs the size of the network after it, such as 192.168.1.10/24: $address"
  [[ "$gateway" =~ ^$ip$ ]] || fail "--address also needs --gateway, such as 192.168.1.1."
  [[ "${dns:=$gateway}" =~ ^$ip(\ $ip)*$ ]] || fail "These aren't addresses of DNS servers: $dns"
fi
[[ "$zone" =~ ^[A-Za-z0-9/_+-]+$ ]] || fail "This isn't a time zone: $zone"
[[ "$snakeden" =~ ^(newest|none|[0-9]+\.[0-9]+\.[0-9]+)$ ]] || fail "This isn't a version of SnakeDen: $snakeden"
[[ "$kernel" =~ ^[A-Za-z0-9=,._\ -]*$ ]] || fail "These options contain characters that the menu can't have: $kernel"
key="$(cat "$ssh_key")"
[[ "$key" =~ ^(ssh|ecdsa|sk)-[a-z0-9@.-]+\ [A-Za-z0-9+/=]+(\ [^$'\n']*)?$ ]] || fail "$ssh_key doesn't have one public SSH key."
[ -z "$tailscale_key" ] || [ -s "$tailscale_key" ] || fail "$tailscale_key is empty or missing."
[ -z "$include" ] || [ -d "$include" ] || fail "$include isn't a folder."

PATH="$PATH:/usr/sbin:/sbin"
missing=()
for program in cpio curl mcopy mkfs.vfat openssl sfdisk sha512sum; do command -v "$program" > /dev/null || missing+=("$program"); done
[ "${#missing[@]}" = 0 ] || fail "These programs are missing: ${missing[*]}. On Debian or Ubuntu: sudo apt install cpio curl dosfstools fdisk mtools openssl"

if [ -n "$password_file" ]; then
  password="$(head -n 1 "$password_file")"
else
  read -rsp "Password for $user on the server: " password; echo
  read -rsp "Again: " again; echo
  [ "$password" = "$again" ] || fail "These were two different passwords."
fi
[ "${#password}" -ge 8 ] || fail "The password needs at least 8 characters."

# The image has secrets in it, so only you may read it, and a half one never stays.
umask 077
work="$(mktemp -d "$(dirname "$image")/.make-stick-XXXXXX")"
trap 'rm -rf "$work"' EXIT

if [ -z "$debian" ]; then
  cache="${XDG_CACHE_HOME:-$HOME/.cache}/snakeden"; mkdir -p "$cache"
  folder=https://cdimage.debian.org/debian-cd/current/amd64/iso-cd
  sums="$(curl -fsSL --retry 5 "$folder/SHA512SUMS")"
  read -r sum file < <(grep -E ' debian-13[0-9.]*-amd64-netinst\.iso$' <<< "$sums") || fail "Debian 13 isn't the current version any more. Name its image with --debian."
  debian="$cache/$file"
  if ! echo "$sum  $debian" | sha512sum --check --status 2> /dev/null; then
    echo "Downloading $file"
    curl -fL --retry 5 --progress-bar -o "$debian" "$folder/$file"
    echo "$sum  $debian" | sha512sum --check --quiet || { rm -f "$debian"; fail "The download is damaged. Try again."; }
  fi
fi

# What the server does at its first start, and what the installer leaves for it there.
mkdir -p "$work/first-start"
cp "$here/first-start.sh" "$here/first-start.service" "$work/first-start/"
printf 'snakeden=%s\n' "$snakeden" > "$work/first-start/settings"
[ -z "$tailscale_key" ] || cp "$tailscale_key" "$work/first-start/tailscale-key"
[ -z "$include" ] || cp -rL "$include" "$work/first-start/extra"

# The answers for the installer go next to its own files when it starts.
mkdir -p "$work/answers"
hash="$(openssl passwd -6 -stdin <<< "$password")"
while IFS= read -r line; do
  line="${line//@NAME@/$name}"; line="${line//@USER@/$user}"; line="${line//@ZONE@/$zone}"
  printf '%s\n' "${line//@PASSWORD@/$hash}"
done < "$here/preseed.cfg" > "$work/answers/preseed.cfg"
if [ -n "$address" ]; then
  bits=$((0xffffffff << (32 - ${address#*/}) & 0xffffffff))
  cat >> "$work/answers/preseed.cfg" <<TEXT
d-i netcfg/disable_autoconfig boolean true
d-i netcfg/get_ipaddress string ${address%/*}
d-i netcfg/get_netmask string $((bits >> 24)).$((bits >> 16 & 255)).$((bits >> 8 & 255)).$((bits & 255))
d-i netcfg/get_gateway string $gateway
d-i netcfg/get_nameservers string $dns
d-i netcfg/confirm_static boolean true
TEXT
fi
cp "$here/installer.sh" "$work/answers/stick.sh"
printf '%s\n' "$key" > "$work/answers/stick-key"
(cd "$work/answers" && printf '%s\n' preseed.cfg stick.sh stick-key | cpio --quiet --create --format=newc --owner=0:0) | gzip > "$work/answers.gz"

# The programs that start the stick come from Debian's image, and are signed.
start_of() { sfdisk --json "$1" | tr -d ' \n' | grep -oE '"start":[0-9]+,"size":[0-9]+,"type":"ef"' | grep -oE '[0-9]+' | head -1; }
efi="$(start_of "$debian")" || fail "$debian isn't an image of Debian that starts with UEFI."
mkdir -p "$work/efi"
mcopy -n -i "$debian@@$((efi * 512))" ::/efi/boot/bootx64.efi ::/efi/boot/grubx64.efi "$work/efi/"
printf 'set start=%s\n' "$start" > "$work/start.cfg"
printf '%s\n' "$serial" > "$work/disk-serial"
sed "s|@KERNEL@|$kernel|" "$here/menu.cfg" > "$work/grub.cfg"

# First the partition that starts and that everybody can write to, then Debian's image as it is.
new="$work/stick.img" mib=$((1024 * 1024)) first=512
iso="$(stat -Lc %s "$debian")"
iso_mib=$(((iso + mib - 1) / mib))
truncate -s "$((first + iso_mib + 2))M" "$new"
sfdisk --quiet "$new" <<TABLE
label: gpt
start=1MiB, size=${first}MiB, type=U, name=stick
start=$((first + 1))MiB, size=${iso_mib}MiB, type=L, name=debian
TABLE
truncate -s "${first}M" "$work/first.img"
mkfs.vfat -F 32 -n DEB-INSTALL "$work/first.img" > /dev/null
part=(-i "$work/first.img")
mmd "${part[@]}" ::/EFI ::/EFI/BOOT ::/EFI/debian ::/boot ::/boot/grub
mcopy "${part[@]}" "$work/efi/bootx64.efi" ::/EFI/BOOT/BOOTX64.EFI
mcopy "${part[@]}" "$work/efi/grubx64.efi" ::/EFI/BOOT/grubx64.efi
mcopy "${part[@]}" "$work/grub.cfg" "$work/start.cfg" ::/boot/grub/
# Debian's GRUB looks in this folder first.
printf 'search --no-floppy --file --set=root /answers.gz\nset prefix=($root)/boot/grub\nsource $prefix/grub.cfg\n' > "$work/efi/grub.cfg"
mcopy "${part[@]}" "$work/efi/grub.cfg" ::/EFI/debian/grub.cfg
mcopy "${part[@]}" "$work/answers.gz" "$work/disk-serial" ::/
mcopy -s "${part[@]}" "$work/first-start" ::/
dd if="$work/first.img" of="$new" bs=1M seek=1 conv=notrunc,sparse status=none
dd if="$debian" of="$new" bs=1M seek="$((first + 1))" conv=notrunc status=none
mv -f "$new" "$image"
echo "$image is ready. It contains the password of $user as a hash$([ -z "$tailscale_key" ] || echo ' and the key for Tailscale'), so delete it after you have written it to a stick."
