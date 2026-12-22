# Test VM

`vm.sh` boots a clean Debian 13 cloud image in QEMU. Use it to test programs that change a whole system, such as an installer. Each VM starts from the same image, and `down` deletes everything that happened in it.

## Requirements

The script runs on Debian and Ubuntu on amd64. Install the tools:

```sh
sudo apt-get update
sudo apt-get install -y --no-install-recommends qemu-system-x86 qemu-utils xorriso openssh-client curl
```

UEFI boot also needs the package `ovmf`.

The VM uses KVM when the current user can read and write `/dev/kvm`. Otherwise it runs in software emulation, where a boot takes minutes instead of seconds. On your own machine, add your user to the group `kvm` and log in again:

```sh
sudo usermod -aG kvm "$USER"
```

On a GitHub runner, a new group does not apply to the running job. Open the device in a step before the VM starts:

```yaml
- run: sudo chmod 0666 /dev/kvm
```

## Use

```sh
scripts/vm/vm.sh up test
scripts/vm/vm.sh copy test ./dist /root/dist
scripts/vm/vm.sh ssh test -- 'cd /root/dist && ls -l'
scripts/vm/vm.sh restart test
scripts/vm/vm.sh log test
scripts/vm/vm.sh down test
```

The name is optional and defaults to `default`. Several VMs can run at the same time under different names.

- `up` returns when ssh answers and cloud-init has finished. If that fails, it prints the end of the console log and leaves the VM in place until you run `down`.
- `ssh` runs the command as root and returns its exit code. As with plain `ssh`, a shell in the VM reads the command, so put one with several parts in single quotes. Without a command, it opens a shell.
- `restart` reboots the system in the VM. The disk stays.
- `down` stops the VM without a clean shutdown and deletes its disk.

## Settings

Set these environment variables for `up`:

| Variable       | Default                        | Meaning                                                         |
| -------------- | ------------------------------ | --------------------------------------------------------------- |
| `VM_IMAGE`     | The Debian build in the script | A local qcow2 or raw image. The script does not change the file |
| `VM_FIRMWARE`  | `bios`                         | `uefi` boots with OVMF, without Secure Boot                     |
| `VM_DISK`      | `20G`                          | The size of the disk. It is never smaller than the image        |
| `VM_MEMORY`    | `4096`                         | The memory in MiB                                               |
| `VM_CPUS`      | `2`                            | The number of processors                                        |
| `VM_FORWARD`   | None                           | More ports as `host:guest`, such as `"8443:443 8080:80"`        |
| `VM_USER_DATA` | None                           | A cloud-init user-data file. The root login works with any file |
| `VM_CACHE`     | `~/.cache/snakeden-vm`         | The folder for the downloaded image                             |

Set these for every command, or for none:

| Variable   | Default                       | Meaning                                      |
| ---------- | ----------------------------- | -------------------------------------------- |
| `VM_STATE` | `${TMPDIR:-/tmp}/snakeden-vm` | The folder that holds one folder for each VM |
| `VM_WAIT`  | `300`, or `1200` without KVM  | How many seconds `up` and `restart` wait     |

All ports are open on `127.0.0.1` only. In the VM, `10.0.2.2` is the host, including services that listen only on its loopback address.

An image in `VM_IMAGE` must run an ssh server and cloud-init, because cloud-init installs the key for the login. For a useful `log`, it must write its console to `ttyS0`.

## Update the Debian image

`BUILD` in `vm.sh` names one dated build, so every run tests the same system. To update it, choose a newer folder from <https://cloud.debian.org/images/cloud/trixie/>. The script checks the download against the `SHA512SUMS` file in that folder.
