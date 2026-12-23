# Recorded answers of apt

All of them were recorded in unprivileged containers, `.out` is the output and `.err` the errors. They belong to this repository and have its licence. Nothing here was written by hand.

"Kernel" means Debian 13 as of 2025-08-11 with the kernel of that time, looking at the updates of 2026-12-22. "Plain" means the image `debian:trixie-20250811`. `LC_ALL=C` was set.

The command `$PLAN` is `--fix-broken --with-new-pkgs --no-remove -o APT::Get::AutomaticRemove=false upgrade`, and `$UPDATE` is `apt-get -o APT::Update::Error-Mode=any -o Acquire::Retries=1 update`.

| File                 | Machine | Command                                                                                                                                 |
| -------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `waiting`            | Kernel  | `apt-get --simulate $PLAN`                                                                                                              |
| `waiting-held`       | Kernel  | The same, after `apt-mark hold linux-image-amd64 systemd`                                                                               |
| `waiting-malformed`  | Kernel  | The same, with the line `deb htps` in `/etc/apt/sources.list.d/x.list`                                                                  |
| `sizes`              | Kernel  | `apt-get --assume-no -o Debug::NoLocking=1 $PLAN`                                                                                       |
| `kernels`            | Kernel  | `dpkg-query --show '--showformat=${Package}\t${Version}\t${db:Status-Status}\n' 'linux-image-[0-9]*'`, after the new kernel had arrived |
| `update-malformed`   | Kernel  | `$UPDATE`, with the line `deb htps`                                                                                                     |
| `update-dead-source` | Kernel  | `$UPDATE`, with a source on `nothing.example.com`                                                                                       |
| `update-no-release`  | Kernel  | `$UPDATE`, with the release `trixiee`                                                                                                   |
| `update-offline`     | Plain   | `apt-get -o APT::Update::Error-Mode=any update`, without a network                                                                      |
| `update-locked`      | Plain   | `apt-get update`, while a script held `/var/lib/apt/lists/lock`                                                                         |
| `configure-locked`   | Plain   | `dpkg --configure -a`, while a script held the locks of dpkg                                                                            |
| `install-locked`     | Plain   | `apt-get -y -q dist-upgrade`, while a script held the locks of dpkg                                                                     |
| `download-locked`    | Plain   | `apt-get -y -q dist-upgrade`, while a script held `/var/cache/apt/archives/lock`                                                        |
| `download-full`      | Plain   | `apt-get -y -q dist-upgrade`, with 5 MB for `/var/cache/apt/archives`                                                                   |
