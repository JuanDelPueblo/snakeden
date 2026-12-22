#!/usr/bin/env bash
# Boots a clean Debian 13 cloud image in QEMU for tests. See README.md.
set -euo pipefail

BUILD=20261217-2695
IMAGE_NAME=debian-13-genericcloud-amd64-$BUILD.qcow2
IMAGE_URL=https://cloud.debian.org/images/cloud/trixie/$BUILD

usage() {
  cat <<'EOF'
Usage: vm.sh <command>
  up [name]                    create and boot a VM, wait until it is ready
  ssh [name] [-- command...]   run a command as root, or open a shell
  copy [name] <from> <to>      copy a file or folder into the VM
  restart [name]               reboot the VM and wait until it is ready
  log [name]                   print the serial console log
  down [name]                  stop the VM and delete its disk
The default name is "default". The settings are in scripts/vm/README.md.
EOF
}

die() {
  echo "vm.sh: $*" >&2
  exit 1
}

select_vm() {
  name=$1
  [[ $name =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] || die "invalid name: $name"
  dir=${VM_STATE:-${TMPDIR:-/tmp}/snakeden-vm}/$name
}

vm_exists() { [[ -f $dir/disk.qcow2 ]]; }

# A pid can be reused after a crash, so the command line must name this VM's disk.
vm_running() {
  [[ -s $dir/pid ]] || return 1
  pid=$(<"$dir/pid")
  grep -qzF "file=$dir/disk.qcow2," "/proc/$pid/cmdline" 2>/dev/null
}

need_running() {
  vm_running || die "the VM \"$name\" is not running"
}

set_ssh_options() {
  ssh_options=(-F /dev/null -i "$dir/key" -o IdentitiesOnly=yes -o BatchMode=yes
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR
    -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=8)
}

vm_ssh() {
  set_ssh_options
  ssh "${ssh_options[@]}" -p "$(<"$dir/ssh-port")" root@127.0.0.1 "$@"
}

check_tools() {
  local missing=() entry
  for entry in qemu-system-x86_64:qemu-system-x86 qemu-img:qemu-utils xorriso:xorriso \
    ssh:openssh-client curl:curl; do
    command -v "${entry%%:*}" >/dev/null || missing+=("${entry#*:}")
  done
  if [[ ${VM_FIRMWARE:-bios} == uefi && ! -f /usr/share/OVMF/OVMF_CODE_4M.fd ]]; then
    missing+=(ovmf)
  fi
  ((${#missing[@]} == 0)) ||
    die "missing tools, install them with: sudo apt-get install -y --no-install-recommends ${missing[*]}"
}

find_image() {
  if [[ -n ${VM_IMAGE:-} ]]; then
    [[ -f $VM_IMAGE ]] || die "no such image: $VM_IMAGE"
    image=$(realpath "$VM_IMAGE")
    return
  fi
  local cache=${VM_CACHE:-$HOME/.cache/snakeden-vm} part expected actual
  mkdir -p "$cache"
  image=$(realpath "$cache")/$IMAGE_NAME
  [[ ! -f $image ]] || return 0
  echo "Downloading $IMAGE_URL/$IMAGE_NAME"
  part=$image.$$.part
  if ! curl -fsSL --retry 3 -o "$part" "$IMAGE_URL/$IMAGE_NAME"; then
    rm -f "$part"
    die "the download failed"
  fi
  expected=$(curl -fsSL --retry 3 "$IMAGE_URL/SHA512SUMS" | awk -v f="$IMAGE_NAME" '$2 == f { print $1 }') || true
  actual=$(sha512sum "$part" | cut -d' ' -f1)
  if [[ -z $expected || $actual != "$expected" ]]; then
    rm -f "$part"
    die "the image does not match SHA512SUMS"
  fi
  mv "$part" "$image"
}

create_disk() {
  local info format size wanted
  info=$(qemu-img info "$image")
  format=$(sed -n 's/^file format: //p' <<<"$info")
  size=$(sed -n 's/^virtual size: .*(\([0-9]*\) bytes)$/\1/p' <<<"$info")
  [[ $format == qcow2 || $format == raw ]] || die "unsupported image format: $format"
  wanted=$(numfmt --from=iec "${VM_DISK:-20G}")
  # An overlay smaller than its image would cut off the end of the image.
  ((wanted >= size)) || wanted=$size
  qemu-img create -q -f qcow2 -F "$format" -b "$image" "$dir/disk.qcow2" "$wanted"
}

# The login is in the meta-data and vendor-data, so it stays when VM_USER_DATA replaces the user-data.
create_seed() {
  ssh-keygen -q -t ed25519 -N '' -C snakeden-vm -f "$dir/key"
  mkdir "$dir/seed"
  cat >"$dir/seed/meta-data" <<EOF
instance-id: $name-$(date +%s)
local-hostname: ${name//_/-}
public-keys:
  - $(<"$dir/key.pub")
EOF
  printf '#cloud-config\ndisable_root: false\n' >"$dir/seed/vendor-data"
  if [[ -n ${VM_USER_DATA:-} ]]; then
    cp "$VM_USER_DATA" "$dir/seed/user-data"
  else
    printf '#cloud-config\n{}\n' >"$dir/seed/user-data"
  fi
  xorriso -as genisoimage -quiet -volid cidata -joliet -rock -o "$dir/seed.iso" "$dir/seed" 2>"$dir/seed.log" ||
    die "could not create the seed image: $(<"$dir/seed.log")"
}

port_is_open() { (: <"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

free_port() {
  local port
  while port=$((RANDOM % 10000 + 20000)); port_is_open "$port"; do :; done
  echo "$port"
}

kvm_usable() { [[ -r /dev/kvm && -w /dev/kvm ]]; }

wait_seconds() {
  if [[ -n ${VM_WAIT:-} ]]; then
    echo "$VM_WAIT"
  elif kvm_usable; then
    echo 300
  else
    echo 1200
  fi
}

boot_failed() {
  echo "--- end of the console log of \"$name\" ---" >&2
  tail -n 60 "$dir/console.log" >&2 || true
  echo "---" >&2
  die "$1. The state is in $dir; \"vm.sh down $name\" removes it"
}

# Waits for ssh in a boot other than $1, then for the end of cloud-init.
wait_ready() {
  local old_boot=$1 limit boot='' status
  limit=$(wait_seconds)
  local deadline=$((SECONDS + limit))
  while :; do
    vm_running || boot_failed "QEMU stopped"
    ((SECONDS < deadline)) || boot_failed "no ssh after $limit seconds"
    boot=$(vm_ssh -n cat /proc/sys/kernel/random/boot_id 2>/dev/null) || boot=''
    [[ -z $boot || $boot == "$old_boot" ]] || break
    sleep 2
  done
  while :; do
    vm_running || boot_failed "QEMU stopped"
    ((SECONDS < deadline)) || boot_failed "cloud-init did not finish in $limit seconds"
    status=0
    set_ssh_options
    timeout $((deadline - SECONDS)) ssh "${ssh_options[@]}" -n -p "$(<"$dir/ssh-port")" root@127.0.0.1 \
      'command -v cloud-init >/dev/null || exit 0; cloud-init status --wait --long' \
      >"$dir/cloud-init.log" 2>&1 || status=$?
    case $status in
      0) break ;;
      2)
        echo "cloud-init finished with warnings:" >&2
        cat "$dir/cloud-init.log" >&2
        break
        ;;
      124 | 255) sleep 2 ;;
      *)
        cat "$dir/cloud-init.log" >&2
        boot_failed "cloud-init failed"
        ;;
    esac
  done
}

up() {
  local port network forward args
  check_tools
  [[ ! -e $dir ]] || die "$dir exists already; run \"vm.sh down $name\" first"
  [[ -z ${VM_USER_DATA:-} || -f $VM_USER_DATA ]] || die "no such file: $VM_USER_DATA"
  case ${VM_FIRMWARE:-bios} in bios | uefi) ;; *) die "VM_FIRMWARE must be bios or uefi" ;; esac

  port=$(free_port)
  network=user,id=net,hostfwd=tcp:127.0.0.1:$port-:22
  for forward in ${VM_FORWARD:-}; do
    [[ $forward =~ ^[0-9]+:[0-9]+$ ]] || die "invalid VM_FORWARD entry: $forward (expected host:guest)"
    network+=,hostfwd=tcp:127.0.0.1:${forward%:*}-:${forward#*:}
  done
  find_image

  (umask 077 && mkdir -p "$(dirname "$dir")" && mkdir "$dir")
  dir=$(realpath "$dir")
  trap 'rm -rf "$dir"' EXIT
  create_disk
  create_seed

  args=(-name "$name" -machine q35 -smp "${VM_CPUS:-2}" -m "${VM_MEMORY:-4096}"
    -drive "file=$dir/disk.qcow2,if=virtio,format=qcow2,cache=unsafe"
    -drive "file=$dir/seed.iso,if=virtio,format=raw,readonly=on"
    -netdev "$network" -device "virtio-net-pci,netdev=net"
    -device virtio-rng-pci
    -display none -monitor none -serial "file:$dir/console.log"
    -daemonize -pidfile "$dir/pid")
  if kvm_usable; then
    args+=(-accel kvm -cpu host)
  else
    echo "/dev/kvm is not usable; the VM runs in software emulation, which is much slower" >&2
    args+=(-accel "tcg,thread=multi" -cpu max)
  fi
  if [[ ${VM_FIRMWARE:-bios} == uefi ]]; then
    cp /usr/share/OVMF/OVMF_VARS_4M.fd "$dir/efivars.fd"
    args+=(-drive "if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd"
      -drive "if=pflash,format=raw,file=$dir/efivars.fd")
  fi
  qemu-system-x86_64 "${args[@]}" || die "QEMU did not start"
  echo "$port" >"$dir/ssh-port"
  trap - EXIT

  echo "Waiting for \"$name\" (ssh on 127.0.0.1:$port)"
  wait_ready ''
  echo "\"$name\" is ready after $SECONDS seconds"
}

restart() {
  local boot
  need_running
  boot=$(vm_ssh -n cat /proc/sys/kernel/random/boot_id)
  # The connection can end before the command returns.
  vm_ssh -n systemctl reboot || true
  wait_ready "$boot"
  echo "\"$name\" is ready after $SECONDS seconds"
}

down() {
  vm_exists || die "there is no VM \"$name\" in $dir"
  if vm_running; then
    kill "$pid"
    for _ in {1..50}; do
      vm_running || break
      sleep 0.2
    done
    ! vm_running || kill -KILL "$pid"
  fi
  rm -rf "$dir"
}

command=${1:-}
shift || true
case $command in
  up | down | restart | log)
    (($# <= 1)) || die "$command takes only a name"
    select_vm "${1:-default}"
    ;;
esac
case $command in
  up) up ;;
  down) down ;;
  restart) restart ;;
  log)
    vm_exists || die "there is no VM \"$name\" in $dir"
    cat "$dir/console.log"
    ;;
  ssh)
    if (($# > 0)) && [[ $1 != -- ]]; then
      select_vm "$1"
      shift
    else
      select_vm default
    fi
    if (($# > 0)); then
      [[ $1 == -- ]] || die "put -- before the command"
      shift
    fi
    need_running
    vm_ssh "$@"
    ;;
  copy)
    case $# in
      2) select_vm default ;;
      3)
        select_vm "$1"
        shift
        ;;
      *) die "usage: vm.sh copy [name] <from> <to>" ;;
    esac
    need_running
    set_ssh_options
    scp -q -r "${ssh_options[@]}" -P "$(<"$dir/ssh-port")" -- "$1" "root@127.0.0.1:$2"
    ;;
  -h | --help | help) usage ;;
  *)
    usage >&2
    exit 2
    ;;
esac
