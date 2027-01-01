# Unattended installation of Debian

A USB stick can install Debian 13 on a server without a screen or a keyboard. The server then has Btrfs on its system disk, an SSH server that knows your key, Docker, Tailscale and SnakeDen.

## Before you begin

You need:

1. **A server with an `amd64` processor that starts with UEFI.** Its system disk loses its content. Other disks aren't touched.
2. **A network cable** between the server and your network. Without DHCP, use `--address`. The installer doesn't ask for the password of a wireless network.
3. **A USB stick** with at least 2 GB, which also loses its content.
4. **A computer with Linux** to make the stick. On Debian and Ubuntu, this installs the programs for it:

   ```bash
   sudo apt install cpio curl dosfstools fdisk git mtools openssl
   ```

5. **An SSH key.** `ssh-keygen -t ed25519` makes one.

## Make the stick

1. Find the serial number of the system disk of the server. It's on the label of the disk, or in the list that this command shows on the server:

   ```bash
   lsblk --nodeps -o NAME,SIZE,MODEL,SERIAL
   ```

   You can leave out the serial number when the server has only one disk.

2. Get SnakeDen's files:

   ```bash
   git clone --depth 1 https://github.com/JuanDelPueblo/snakeden
   cd snakeden
   ```

3. Make the image of the stick. Put in your own names and the serial number:

   ```bash
   installer/make-stick.sh --name home-server --user sam --ssh-key ~/.ssh/id_ed25519.pub --disk S3RIAL123 stick.img
   ```

   The command asks for a password for your account on the server, and downloads Debian. The last line starts with `stick.img is ready`.

4. Plug in the stick and find its name, such as `sdx`:

   ```bash
   lsblk -o NAME,SIZE,MODEL,TRAN
   ```

5. Write the image to the stick. Compare the name twice, because this erases the disk that you name:

   ```bash
   sudo dd if=stick.img of=/dev/sdx bs=4M conv=fsync status=progress
   rm stick.img
   ```

## Options

| Option                                                        | What it does                                                                                                                                                                                                                   |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--name NAME`                                                 | The name of the server.                                                                                                                                                                                                        |
| `--user NAME`                                                 | Your account on the server. It gets the number 1000 and may use `sudo`.                                                                                                                                                        |
| `--ssh-key FILE`                                              | Your public SSH key.                                                                                                                                                                                                           |
| `--password-file FILE`                                        | Reads the password of the account from a file instead of asking for it.                                                                                                                                                        |
| `--disk SERIAL`                                               | The disk that gets Debian. If the server doesn't have exactly one disk with this serial number, nothing is erased.                                                                                                             |
| `--address ADDRESS`, `--gateway ADDRESS`, `--dns "ADDRESSES"` | A fixed address such as `192.168.1.10/24`, the address of the router, and one or more DNS servers. Without `--dns`, the router is the DNS server. Without all three, the server asks DHCP.                                     |
| `--snakeden VERSION`                                          | A version of SnakeDen, such as `0.1.461`, or `none`. Without this option, the server gets the newest version.                                                                                                                  |
| `--tailscale-key FILE`                                        | A file with an [auth key](https://tailscale.com/kb/1085/auth-keys) of Tailscale. The server then joins your network. Use a key that works only once, because anyone with the stick can read it.                                |
| `--time-zone ZONE`                                            | Such as `Europe/Berlin`. Without this option, the server uses UTC.                                                                                                                                                             |
| `--kernel OPTIONS`                                            | Options for Linux, such as `console=ttyS0,115200n8` for a server with a serial port. Debian keeps them after the installation.                                                                                                 |
| `--include FOLDER`                                            | Copies a folder to `/var/lib/first-start/extra` on the server. If it has a program `first-start.sh`, that runs as root at the end of the first start. It runs again after 30 seconds when it fails, unless its exit code is 3. |
| `--wait`                                                      | The stick only installs Debian when you choose that in its menu. Otherwise, the server starts from its disk.                                                                                                                   |
| `--debian FILE`                                               | Uses an image of Debian that you have already, instead of downloading it. It has to be the "netinst" image of Debian 13.                                                                                                       |

## Install Debian

1. Turn the server off and plug in the stick.
2. Turn the server on. If it starts its old system, choose the stick in the boot menu of the firmware.
3. Wait until you can sign in. The installation takes 5 to 15 minutes, depending on your internet connection, and the server restarts once:

   ```bash
   ssh sam@home-server
   ```

   If the name isn't known in your network, use the address that your router shows.

4. Docker, Tailscale and SnakeDen come after the restart. Wait for the line `The first start is complete.`:

   ```bash
   sudo journalctl -fu first-start
   ```

   Your SSH session can end once meanwhile, because your home folder moves to its own part of the disk. Sign in again then.

5. Remove the stick and erase it. It contains the hash of your password. The stick doesn't install Debian a second time if you forget it in the server.
6. If you didn't use `--tailscale-key`, connect the server to Tailscale with `sudo tailscale up`.

Then [add the server to your den](debian.md#add-a-machine-to-your-den), or run `sudo snakeden setup` to [make it the first machine](debian.md#make-it-the-first-machine). To replace the system of a machine that is in SnakeDen already, [give it its keys from before](debian.md#install-debian-anew-on-a-machine).

## How it works

The first partition of the stick has a boot menu, the answers for Debian's installer and the files for the first start. The second one is Debian's own image, unchanged. The programs that start the stick come from that image and are signed, so Secure Boot can stay on for the installation.

Before the installer erases the disk, it changes the default of the boot menu to "Start from the disk". For this reason, the stick works once. To use it again, choose "Install Debian, which erases the disk" in the menu.

The file `disk-serial` on the first partition has the serial number of the disk. You can change it with any text editor, for example to use the stick for another server.

The service `first-start` installs the rest and turns itself off when everything has worked. Until then, it tries again every 30 seconds, also after a restart. Its files are in `/var/lib/first-start`, with the log of Debian's installer in `installer.log`. Debian's installer runs without a desktop, and adds only the SSH server and the standard system utilities.

## Troubleshooting

| Problem                                                      | Solution                                                                                                                                                                |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The server starts its old system                             | Choose the stick in the boot menu of the firmware. If it isn't there, turn on UEFI and starting from USB.                                                               |
| "There isn't exactly one disk with the serial number"        | Nothing was erased. Make the stick again with the serial number that `lsblk` shows on the server.                                                                       |
| "This server doesn't have exactly one disk"                  | Make the stick again with `--disk`.                                                                                                                                     |
| A question appears on the screen, for example about firmware | The installer needs something that the stick doesn't have, often for a wireless card. Choose "No" or connect a cable.                                                   |
| Docker or SnakeDen isn't there after the first start         | `sudo journalctl -u first-start` shows the reason. The service tries again by default. After exit code 3 of your own program, run `sudo systemctl restart first-start`. |

## Next steps

- [Settings for Debian](debian.md#settings-for-debian)
- [Older systems](debian.md#older-systems), which need Btrfs
