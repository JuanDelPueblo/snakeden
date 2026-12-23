# Recorded answers

These files are what real programs said, as the tests for the helper use them. Serial numbers, WWNs and names of machines are made up. Files that end in `.out` are recordings on one line. **Everything in a `by-hand` folder was written by hand**, from the source code or the manual that is named here, because no recording with a free licence was found.

"VM" means a virtual machine with Debian 13, smartmontools 7.4, util-linux 2.41 and OpenZFS 2.3.2, which was made for these recordings. Its disks are pretend ones of QEMU. Those files belong to this repository and have its licence.

## smartctl

Command for the VM, unless something else is said: `smartctl --json=c -n standby -i -H -c -A -l selftest -l scttempsts <disk>`

| File                                                                  | Source                                                                                                                                                           | Command                                | Licence    |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ---------- |
| `ata-hdd`, `ata-ssd`, `ata-reallocated`, `nvme`, `nvme-backup-failed` | [prometheus-community/smartctl_exporter](https://github.com/prometheus-community/smartctl_exporter/tree/master/testdata)                                         | As in `smartctl.argv` in each file     | Apache-2.0 |
| `sas`                                                                 | The same                                                                                                                                                         | The same                               | Apache-2.0 |
| `ata-testing`, `raid-controller`                                      | [AnalogJ/scrutiny](https://github.com/AnalogJ/scrutiny/tree/master/webapp/backend/pkg/models/testdata), `smart-ata.json` and `smart-raid.json`                   | The same                               | MIT        |
| `ata-failing-sectors`, `ata-broken`                                   | [KDE/plasma-disks](https://github.com/KDE/plasma-disks/tree/master/autotests/fixtures), `failing-sectors-passing-status.json` and `broken.json`                  | The same                               | CC0-1.0    |
| `sas-tested`                                                          | [influxdata/telegraf](https://github.com/influxdata/telegraf/tree/master/plugins/inputs/smartctl/testcases_device/scsi_extended), whose authors changed the name | The same                               | MIT        |
| `vm-*`                                                                | VM                                                                                                                                                               | See above                              | Ours       |
| `vm-test-started`, `vm-test-refused`                                  | VM                                                                                                                                                               | `smartctl --json=c -t short <disk>`    | Ours       |
| `vm-asleep`                                                           | VM. QEMU has no disks that sleep, so a small library gave smartctl the answer that such a disk gives to CHECK POWER MODE.                                        | `smartctl --json -n standby -a <disk>` | Ours       |
| `by-hand/nvme-*`                                                      | By hand, from `nvmeprint.cpp` in smartmontools 7.4 and 7.5                                                                                                       |                                        | Ours       |
| `by-hand/sas-failing`                                                 | By hand, from `scsiprint.cpp` and `scsicmds.cpp` in smartmontools 7.4                                                                                            |                                        | Ours       |

## lsblk

| File                  | Source                                             | Command                                                                         |
| --------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------- |
| `vm`                  | VM, with a ZFS pool                                | `lsblk --json --bytes --output NAME,KNAME,TYPE,SIZE,ROTA,MODEL,SERIAL,WWN,TRAN` |
| `vm-volumes`          | VM, also with a RAID, LVM, LUKS and Btrfs          | `lsblk --json --bytes -o NAME,KNAME,TYPE,SIZE,ROTA,RM,RO,MODEL,SERIAL,WWN,TRAN` |
| `by-hand/odd-devices` | By hand, from `lsblk.c` in util-linux and lsblk(8) |                                                                                 |

## findmnt

What `findmnt` reads itself.

| File            | Source                                                                                     | Command                    |
| --------------- | ------------------------------------------------------------------------------------------ | -------------------------- |
| `vm`            | VM, with ext4, XFS, Btrfs subvolumes, bind mounts, mounts that hide others, and ZFS        | `cat /proc/self/mountinfo` |
| `by-hand/image` | By hand, from proc_pid_mountinfo(5) and the documentation of ostree about its file systems |                            |

## zfs

All from the VM.

| File                     | Command                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status-*`               | `zpool status --json --json-int`, in the state that the name says                                                                                                   |
| `list-tank`              | `zfs list --json --json-int -r -t filesystem,volume -o name,type,used,available,usedbydataset,usedbychildren,usedbysnapshots,usedbyrefreservation,reservation tank` |
| `links`, `links-volumes` | `readlink -f` for each link in `/dev/disk/by-id` and `/dev/mapper`, at the time of `lsblk/vm` and `lsblk/vm-volumes`                                                |

`status-tank` and `status-tank-offline` belong to `lsblk/vm`, and `status-luks` to `lsblk/vm-volumes`.
