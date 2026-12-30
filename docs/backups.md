# Backups

Each machine runs its scheduled backups even when the den is offline. Use the main den to change what gets backed up or restore a virtual machine (VM). SnakeDen saves your choices in the machine's `machine.toml` file in the config repo and stores credentials in encrypted files next to it.

## What is in a backup

| What                                           | When                                                                          |
| ---------------------------------------------- | ----------------------------------------------------------------------------- |
| The data of an app (`APP_DATA`)                | Always, also for a new app. `backup = false` in its `app.toml` leaves it out. |
| Folders of pools                               | Select folders and destinations in Backups (`[[backup.folder]]`)              |
| Disks of VMs                                   | Select a second pool for each disk in Backups (`[[backup.vm]]`)               |
| The keys that connect the machine with the den | Always                                                                        |

A backup never has the caches of apps (`APP_CACHE`), decrypted secrets, images, or the age key of the machine. Keep these in your password manager, because no backup helps without them:

- The age key of the machine. It opens the secrets in the config repo.
- `BACKUP_PASSWORD`. It opens the backups. Nobody can replace it.
- What rclone shows after you have signed in, for each online storage. It leads to the backups. The machine has it encrypted in Git too, but without its age key nobody can read that one.

## Setting it up in the app

Open **Storage**, then **Backups**. For app data or folders, choose **Set up backups** or **Add place** on the machine. For VM disks alone, go straight to [Choose folders and VMs](#choose-folders-and-vms).

Choose a destination for your file backups.

- **Google Drive**, or another online storage. Paste what [rclone](#google-drive) shows after you have signed in.
- **Another pool** in the same machine. It helps when a disk fails, but not when the whole machine is gone.
- **A USB disk** that you plug in from time to time. SnakeDen reminds you of it.

Save the backup password in your password manager. SnakeDen shows it once. For your first online backup, select "Copy both" and save the full text. Paste the password and sign-in together to confirm that you saved both. If the machine already has a backup password, save and paste only the new sign-in.

SnakeDen sends the credentials to the machine, which encrypts them and commits the encrypted files and the changes to `machine.toml`. The first backup starts automatically.

A completed backup covers only the data selected for that destination. Check "Apps and data" for the latest copy of each item. In the table, "Not included" means the destination excludes that item. "No backup yet" means the destination includes it but has no recorded successful copy.

Several targets can be in different accounts, although rclone calls each of them `drive` at first. The machine then adds a number to the name of the new one, such as `drive-2`. It never replaces a sign-in that is there. To renew one, [replace the file in Git](#google-drive).

## Choose folders and VMs

Connect the machine to the main den and configure its Git repository. Open the pools you want to use. For folders, set up at least one file backup destination first.

1. In **Storage**, open **Backups** and choose **Choose folders and VMs** on the machine.
2. For a folder, select a suggested path or enter its full path under `/mnt`. Choose **Add folder** and check each destination. Plug in a disconnected USB disk to start a backup to it.
3. For a VM, select a different pool on the same machine. Only ZFS volumes support disk copies. A new selection defaults to 4 AM on the machine and retains seven copies. Edit `schedule` and `keep` in `machine.toml` to change those defaults.
4. Choose **Save selection** and review which backups will start or stop. Confirm the changes to save them in Git.
5. Check **Apps and data** after the next backup. A VM has a separate schedule from your file backups. Wait for a successful copy before relying on the new destination.

Removing a folder or choosing **Don't back up** for a VM stops future copies. To see saved copies again, add the folder with its previous destination or select the same pool for the VM. If you customized the VM's backup dataset or schedule in Git, restore the previous `[[backup.vm]]` entry from Git history instead. Choosing a pool again uses the default settings for that disk.

## Settings

```toml
# home/machine.toml
pools = ["tank", "vault"]

[[backup.target]]
name = "Vault"
kind = "folder"
path = "/mnt/vault/backups/home"
schedule = "0 2 * * *"

[[backup.target]]
name = "Google Drive"
kind = "rclone"
path = "drive:backups/home"
schedule = "0 3 * * *"
upload_limit = 2000 # KiB per second
keep = { daily = 7, weekly = 5, monthly = 12 }

[[backup.target]]
name = "USB disk"
kind = "disk"
uuid = "0b2a7a52-5d0c-4a5e-9f0e-0e6d3a3c1b7a"
every = "30d"

[[backup.folder]]
path = "/mnt/tank/photos"
to = ["Vault", "USB disk"]

[[backup.vm]]
name = "dev"
to = "vault/vms"
schedule = "30 3 * * *"
keep = 7
```

A `[[backup.target]]` has these settings:

| Setting        | Meaning                                                                                                                                                                             |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`         | What people call it. The machine remembers a target by its name.                                                                                                                    |
| `kind`         | `folder` for a folder on another pool, `rclone` for a service such as Google Drive, `rest` for a server that speaks the REST protocol of restic, `disk` for a disk that you plug in |
| `path`         | A folder below `/mnt`, a remote of rclone with a folder, or the address of the server. For a disk, a folder on it. Without it, that is `snakeden/<machine>`.                        |
| `schedule`     | Five fields of cron, in the time zone of the machine. Not for a disk.                                                                                                               |
| `uuid`         | Only for a disk: the UUID of its file system. `lsblk --fs` shows it.                                                                                                                |
| `every`        | Only for a disk: after how many days it should come again. Default `30d`.                                                                                                           |
| `keep`         | How many of the last days, weeks and months keep a backup. The one in the example is the default.                                                                                   |
| `apps`         | A list of apps, when not all of them should go there                                                                                                                                |
| `upload_limit` | In KiB per second                                                                                                                                                                   |

A `[[backup.folder]]` names its targets in `to`, because a large folder would fill a small target. A `[[backup.vm]]` needs a VM whose disk is a ZFS volume, and a dataset in another pool.

Give each machine its own path. Two machines must never share one.

## Passwords

Put `backup.env` next to `machine.toml`:

```
BACKUP_PASSWORD=...
```

Choose a long password, and save it in your password manager before the first backup. A target of the kind `rest` also takes `BACKUP_REST_USER` and `BACKUP_REST_PASSWORD`. Encrypt the file with `sops encrypt --in-place home/backup.env`. The rule for the machine in `.sops.yaml` has to fit this file too, as the one in [The config repo](config-repo.md#a-small-example) does.

If you change the password later, the machine can't open its backups any more, and says so. Put the old one back, or add the new one on the machine with `restic key add`.

## Google Drive

rclone does the work for Google Drive. The machine also takes remotes of the types `dropbox`, `onedrive`, `box`, `pcloud`, `b2`, `s3`, `webdav` and `sftp`. It refuses others, and settings that could start a program or read files of the machine, because rclone runs as root.

1. Create an OAuth client of your own in the Google Cloud console, and publish it. The one that all users of rclone share is slow, and the sign-in of an unpublished client ends after a week. The scope `drive.file` is enough. rclone then only sees what it has made itself.
2. [Sign in](#sign-in) on a computer with a browser. The remote name, such as `drive`, must match the part before the colon in `path`.
3. For setup in the app, paste the saved section when prompted. If you manage the files in Git, [encrypt the configuration](#save-a-new-remote-in-git) before committing it.

### Sign in

Install rclone. Use a temporary file so you can copy the backup credentials without including any other accounts. Run these commands in the same terminal.

```bash
backup_config=$(mktemp -d) && rclone --config "$backup_config/rclone.conf" config
```

Create a remote named `drive` of type `drive`. Enter the OAuth client ID and secret, choose the `drive.file` scope and complete the sign-in. Display just this remote.

```bash
rclone --config "${backup_config:?}/rclone.conf" config show drive
```

The first line should be `[drive]`. Save the complete section in your password manager. Anyone with these credentials can access the files stored by this remote. You'll also need the backup password to restore their contents.

### Save a new remote in Git

For a first backup to Google Drive on the machine named `home`, run these commands from the configuration repository. SOPS uses the rule for `home/backup/rclone.conf`. The command refuses to overwrite an existing configuration. If you already have other remotes in that file, add the new destination through the app.

```bash
(
  set -eC
  encrypted=$(sops encrypt --filename-override home/backup/rclone.conf --input-type binary --output-type binary \
    < "${backup_config:?}/rclone.conf")
  mkdir -p home/backup
  printf '%s\n' "$encrypted" > home/backup/rclone.conf
)
```

Run the [configuration checks](config-repo.md#checks) before committing.

### Remove the temporary file

Once you've saved and verified your sign-in, remove the temporary file, whether you used Git or the app.

```bash
rm -- "${backup_config:?}/rclone.conf" && rmdir -- "$backup_config" && unset backup_config
```

The service can give rclone a new sign-in from time to time. The machine keeps that one in `/var/lib/snakeden/backup/rclone` and goes on with it. The file in Git is only the beginning. When you replace the file in Git, the machine begins with the new one.

SnakeDen sends at most ten requests per second to Google Drive, and deletes old files there for good instead of moving them to the trash.

## How a backup goes

A backup of a target takes one thing after the other:

1. It makes a snapshot of the data, which takes a moment. The app goes on to run. Databases handle this like a power failure. While an app is being updated, the backup waits.
2. It writes down next to the data which version of the app it belongs to, how many files there are, and how large they are.
3. restic saves the snapshot. It encrypts everything, and it only reads files that have changed since the last time. Then the snapshot goes away.
4. At the end it checks that the target has every file that it should have. Only then does the backup count as good.

Once a week, it also removes backups that are too old and reads a part of the data again. After about two months, it has read everything. The first good backup and then one each month is followed by a test: something chosen at random is restored to a place where nobody uses it, compared, and thrown away. When it's too large for the disk of the machine, only 20 files of it are.

While a backup runs, **Apps and data** and the page of each app show where each item is in that target. The time of the last good copy stays next to it.

| State                     | Meaning                                               |
| ------------------------- | ----------------------------------------------------- |
| Waiting                   | Its turn hasn't come, or it gets a second try         |
| Backing up                | restic is saving it                                   |
| Uploaded, not checked yet | It's saved, but the check of step 4 hasn't passed yet |
| Couldn't back up          | It failed, and this run doesn't try it again          |

The states go away when the run ends. They are also left out while the den can't hear from the machine. A machine with an older version of SnakeDen doesn't report them.

If a backup fails, the next try comes after ten minutes, then after an hour, then every six hours or at the next scheduled time. SnakeDen raises an alert when it fails twice in a row, when the last good backup is older than two intervals for another reason, when a test or a check finds something wrong, when a restore test is overdue or has not completed yet, and when a disk stays away for too long.

An interruption is harmless at any moment. The next backup goes on with what has already arrived.

### A disk that you plug in

A disk with exFAT, ext4 or XFS works as it is. Most disks for USB are sold with exFAT. SnakeDen never formats a disk, and other files on it stay as they are. The backups only use the folder `snakeden/<machine>`, or the one in `path`. Owners, rights, links and all names of files are stored in the files of restic, so they also come back from exFAT, which can't hold them itself.

Plug the disk in. The machine mounts it, backs up, and unmounts it. Take it away when SnakeDen says so. If you take it away too early, plug it in again, and the backup starts again. Now and then, the disk has errors then, and needs [a repair](#repairing-a-disk) first. That happened after about 3 of 100 pulls in the middle of a backup in [a test](#how-often-a-pull-leaves-errors).

A disk that has only backups on it and ext4 as its format is the safest choice. exFAT has no journal, which is a list of the changes that a disk is in the middle of. When you take such a disk away too early, or the power fails, files on it can be lost, and not only those that were being written. SnakeDen writes next to your other files there. So keep another copy of every file on it that exists nowhere else.

Before SnakeDen writes to an exFAT disk for the first time after you have plugged it in, it checks the disk. It copies what the disk knows about its files, tries a repair on the copy, and compares the two. On a disk with very many files, this takes minutes. If a repair would change anything, SnakeDen writes nothing to the disk, and asks you to [repair it](#repairing-a-disk). It never repairs a disk itself, because a repair can shorten or delete files. It also doesn't write to a disk that is mounted anywhere else on the machine.

To look into the backups or to restore from them, SnakeDen opens the disk only for reading. That also works with a disk that has errors, and changes nothing on exFAT.

Another format, such as NTFS, FAT32 or ext2, needs a change first. You can still restore from FAT32 and ext2, if there are backups on it already. There are three ways:

- Use another disk.
- Keep the files on the disk, and add a partition with exFAT next to them. On Windows, open Disk Management, choose "Shrink Volume" for the partition that is there, and then "New Simple Volume" with exFAT in the space that this frees.
- Copy the files to another place, format the disk with exFAT, and copy them back. This deletes everything that is still on the disk.

### Repairing a disk

A disk with exFAT can have errors after it was taken away too early.

1. Copy the files that matter to you from the disk to another place. A repair can shorten or delete files that are damaged.
2. Let another computer repair it:
   - On Windows, right-click the disk in File Explorer, choose "Properties", then "Tools" and "Check". Or run `chkdsk X: /f`, with the letter of the disk for `X`.
   - On a Mac, open Disk Utility, choose the disk, and then "First Aid".
   - On Linux, run `lsblk --fs` to find the disk. Run `sudo umount /dev/sdX1` and then `sudo fsck.exfat -p /dev/sdX1`, with its name.
3. Plug the disk into the machine again. The backup starts by itself.
4. If SnakeDen then says that some backups are damaged, choose "Repair backups" there. This only concerns the backups, and brings back what is still on the machine.

On Windows, this also gives back space that an interrupted backup has left taken without a file.

### How a disk with exFAT is checked

`src/agent/backups/exfat.ts` does it. The answer of `fsck.exfat -n` isn't enough: it says "clean" when the end of the top folder counts as free space, and the next new folder would then empty that part. A repair of the disk itself is out of the question, because `fsck.exfat -p` can empty a file that shares its space with a damaged one. So the check works on a copy:

1. `exfat2img` copies the tables and the folders of the disk to `/var/lib/snakeden/backup/tmp`, without the content of files. This takes about 140 MB for a disk of 4 TB.
2. `fsck.exfat -p` repairs the copy.
3. The copy may not differ from what it was before, except for the note that nobody has closed the disk. Everything that one of the programs reports is an error too.

Four oddities that other systems leave on healthy disks are allowed, as long as the table and the list of free space stay the same: an empty file with a wrong flag, a name with a character that isn't allowed, records of TexFAT or Windows CE in the top folder, and an addition of a vendor without its number.

A disk whose table of capital letters isn't compressed and has the full 128 KB counts as one with errors, although it's healthy. `fsck.exfat` can't read such a table, up to version 1.3.0, because it keeps the size in 16 bits. If a repair finds nothing and SnakeDen still refuses the disk, this can be the reason. Then format the disk anew after you have copied its files, or use another one.

The check runs before the first write after the disk was plugged in or the agent was started, after a backup that failed, and when Linux has counted writes that weren't from SnakeDen.

#### How often a pull leaves errors

In December 2026, a virtual disk was pulled out in the middle of a backup, at random moments, on the kernel 6.12 of the system image. As slow as a hard disk, it had errors after 4 of 150 pulls. On a fast one, it was 1 of 140, because the dangerous moments are shorter there. A real disk wasn't measured. All errors were in the files that restic was writing.

The proof of the image measures it anew with 60 pulls of a fast disk (`src/agent/backups/usb-pulls.test.ts`), prints the number, and fails when it is 5 or more. It doesn't use the slow one, a throttle group of QEMU with 300 accesses and 80 MB per second, because the whole virtual machine hung with it in 2 of 7 runs.

The disk is mounted with `dirsync`. Without it, each of eight disks had errors. What is left comes from two short moments for each file, which the driver decides about:

- When restic asks for a file to be saved, the driver writes the content first, then the record of the file, and only then the list of free space. In between, the space of the file counts as free. All 4 errors were of this kind.
- When the file then gets its final name, the record doesn't fit its own checksum for a moment.

Larger restic pack files reduce the number of files created during a backup. A separate experiment also flushed the block device every 100 milliseconds with `fdatasync`. With a virtual disk limited to 300 operations and 80 MB per second, the standard settings left errors after 4 of 150 pulls. Flushing left errors after 3 of 150. Flushing with 64 MB packs instead of 16 MB left none in 150 attempts. That sample cannot establish that a pull is safe.

The larger packs took 10.6 seconds for 120 MB in the original experiment, compared with 4.6 seconds for the standard settings. Repeating the test with the same rate limit showed why. The larger packs issued between 1,723 and 2,211 writes, compared with 501 to 1,083 for the smaller packs, for the same amount of data. Without the limit, both sizes took about 1.1 to 1.3 seconds. The extra flushes did not explain the difference.

SnakeDen uses the standard pack size and lets the file system manage writes. The larger packs can slow down disks that accept few requests per second. Flushing the device outside the file system adds complexity without a demonstrated benefit on physical disks. Wait for the completion message before unplugging a disk.

### Disks of VMs

ZFS copies the disk to another pool. After the first copy, it sends only the blocks that have changed. Leave the backup volume and its snapshots under SnakeDen's control. Other writes or snapshots can prevent the next incremental copy.

### Restore a VM to a new disk

Use the main den with both pools available. The pool for the VM needs space for a separate disk. If you replaced a failed pool, open the replacement under the original pool name first.

1. Open the VM and choose **View disk copies**, or select the VM under **Apps and data** in Backups. After a reinstall, the machine might have no record of earlier backup runs. Open the list to check for existing copies on the backup pool.
2. Choose a copy by date and time, including seconds. Check the current disk and the name of the new disk.
3. Choose **Restore to new disk** and review the destination for future copies. Confirm the restore. A running VM restarts when SnakeDen switches disks. A stopped VM remains stopped.
4. Start the VM if needed. Check its files and services before making new changes.
5. Check for a successful backup of the new disk after the next scheduled run. Its copies use a separate dataset. The original disk and its copies remain available if their pools are intact.

To return to the previous disk, open **View disk copies** and choose **Switch back**. Changes on the restored disk won't transfer. The restored disk remains on the pool. If backups are enabled, the original backup dataset becomes active again. Only the most recent switch has a **Switch back** action. An earlier disk requires a manual change in Git.

If a switch fails, check the active disk on the VM page and review **Config changes** before retrying. A completed copy can remain on the pool even if the switch failed. Each retry uses a new disk name. Don't remove a disk until you've verified which one is active and which one you need for rollback.

### Recover a VM without the den

Use a terminal on the machine with both pools open. Stop the VM before switching its disk. For example, list the available snapshots for `dev` and send one to an unused volume. Substitute the snapshot name from the list and a new destination name.

```bash
zfs list -t snapshot -r vault/vms/dev
zfs send vault/vms/dev@snakeden-copy-20260105T033000Z | zfs receive tank/vms/dev-restored
```

Verify the restored volume before changing `disk` in `machine.toml`. Remove disk creation and installation settings such as `from`, `size`, `image`, `login`, `ssh_keys` and `iso`. Set `to` in `[[backup.vm]]` to a fresh dataset on the backup pool. Apply the changes and check the VM before retiring the original disk.

## Restoring

Open an app and choose **Restore data**, or select an item under **Apps and data** in Backups. Check the machine and the date of the copy. Choose **Browse files** to find a single file or **Restore** to restore the app. You can also [restore from the command line](command-line.md#backups).

Nothing that you restore replaces something without a way back:

- **A file or a folder** comes back next to where it was, as `<name>.restored-<date>`. If its folder is gone, it lands in the last one on the way that is still there. Files that were one file with several names are separate files afterwards.
- **An app** stops, gets a snapshot, and starts with the old data. If it doesn't work with that, everything goes back to the state before. You can also undo a restore that worked. You choose whether it runs the version of now or the one that has written the data.
- **A whole machine** gets the newest backup of each app that the config repo has for it. Apps that run already stay as they are, so you can start it again after an interruption. Apps without a backup are only named.
- For an **incomplete backup**, check the warning and the source in the confirmation. Choose **Restore incomplete backup** only if the missing files are acceptable. Restoring app data replaces the current files, including newer files that the backup lacks. The result and the entry in **Activity** under **Changes** repeat the warning after the restore.

Folders of pools aren't part of the last one. Restore them one by one.

## When the date was wrong

A backup that was made with a wrong date can seem to be from the future. SnakeDen prefers all others to it and shows an alert. Check the date of the machine. If it's right, delete those backups. Until then, SnakeDen removes no old backups, because the newest could look like the oldest.

## When a target is damaged

A disk that fails or a file that somebody deleted can damage old backups. New backups refer to files that are there already, so they can't be trusted either, and SnakeDen doesn't count them as good until the target is repaired.

First look for the cause, such as a disk with errors. If something was only missing for a while, put it back and check the target again. Otherwise let SnakeDen repair it: it reads everything, takes out what is damaged, and backs up again. What is still on the machine also comes back into the old backups. Files that are only in old backups lose the damaged part.

If the backups are gone altogether, SnakeDen doesn't make new ones in the same place without a word. Give the target a new name when you want to begin anew.

## Restore without SnakeDen

Use a Linux computer with [restic](https://restic.net), access to the repository and the backup password. Run these commands as root to preserve file ownership. To start the app afterward, you also need the configuration repository, the machine key, SOPS and Docker Compose.

1. Choose a file system with enough free space for the restore. Create a private directory there, outside any Git checkout.

   ```bash
   umask 077
   recovery=$(mktemp -d "$PWD/recovery.XXXXXXXX")
   ```

2. Set the repository address. For a removable disk, use the mounted path.

   ```bash
   export RESTIC_REPOSITORY=/media/disk/snakeden/home
   ```

   For Google Drive, install rclone. Use the saved `rclone.conf` or change to your configuration checkout and decrypt it. Replace `key.txt` with the path to the machine key.

   ```bash
   export SOPS_AGE_KEY_FILE="$PWD/key.txt"
   export RCLONE_CONFIG="$recovery/rclone.conf"
   sops decrypt --input-type binary --output-type binary home/backup/rclone.conf > "$RCLONE_CONFIG"
   export RESTIC_REPOSITORY=rclone:drive:backups/home
   ```

3. List the snapshots. Restic asks for the backup password. Choose a complete snapshot with the tag `app:photos` for the example below. Other tags identify a folder (`folder:<path>`) or machine state (`machine`). Skip snapshots tagged `incomplete` when a complete copy is available.

   ```bash
   restic snapshots --group-by tags
   read -rp "Snapshot ID: " snapshot
   restic ls "$snapshot"
   ```

4. Restore that snapshot into a new directory. The `--verify` option checks the restored contents. Exclude the SELinux label so the destination system assigns it. Otherwise restic can fail with `security.selinux: permission denied` when restoring a snapshot from a different file system.

   ```bash
   test -n "$snapshot" && restic restore "$snapshot" --verify --exclude-xattr security.selinux --target "$recovery/photos"
   ```

   Stop if verification fails. Inspect `data` for the files and `snakeden.json` for the configuration commit and image versions.

5. To run the recovered app, change to the root of a separate checkout of that commit. Set `SOPS_AGE_KEY_FILE` to the absolute path of the machine key. Stop if `/srv/photos` already exists. Adapt the variables and networks to the app's Compose file. This example uses an external network named `proxy` and a `secrets.env` file.

   ```bash
   (
     set -eu
     test ! -e /srv/photos
     cp -a "$recovery/photos/data" /srv/photos
     cd home/photos
     sops decrypt secrets.env > "$recovery/photos.env"
     docker network inspect proxy >/dev/null 2>&1 || docker network create proxy
     APP_DATA=/srv/photos APP_CACHE=/srv/photos-cache docker compose --env-file "$recovery/photos.env" up -d
   )
   ```

   Check the app and its data before directing traffic to it. Remove the temporary credentials and restored files once you have verified the copy.

If restic reports a lock, confirm no other process is using the repository before running `restic unlock`. Recover the files you need before running `restic prune` or `restic repair`.
