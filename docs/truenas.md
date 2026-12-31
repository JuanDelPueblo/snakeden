# SnakeDen on TrueNAS

SnakeDen can run the apps of a TrueNAS server, while TrueNAS keeps its pools, shares, snapshots, virtual machines and updates. SnakeDen's program is then a custom app in TrueNAS that controls Docker. Nothing is erased.

A program can't be installed next to TrueNAS itself, because each update of TrueNAS takes it away. A custom app and its dataset stay.

## Before you begin

You need:

1. **TrueNAS 25.10 or later**, with a pool chosen for apps.
2. **A den that runs somewhere else**, for example [on a server with Debian](debian.md). TrueNAS can't be the first machine.
3. **A way from TrueNAS to the den.** If the den is only open over Tailscale, install the Tailscale app of TrueNAS first, with "Userspace" off.

## 1. Make a dataset

The dataset gets the data of all apps, so put it on a fast pool.

1. In TrueNAS, open **Datasets** and choose the place for it, for example `tank/apps`.
2. Press **Add Dataset**, name it `snakeden`, and take the preset **Generic**.
3. Remember its path, such as `/mnt/tank/apps/snakeden`.

## 2. Install the custom app

1. Copy [`agent/truenas.yaml`](../agent/truenas.yaml).
2. Replace `/mnt/tank/apps/snakeden` in all three places with the path of your dataset. The path has to be the same on the machine and in the container: Docker looks for the folders of the apps on the machine.
3. Replace the version of the image with the one of your den. In SnakeDen, open "Apps" and then "SnakeDen" to see it.
4. In TrueNAS, open **Apps > Discover Apps**, open the menu next to **Custom App**, and choose **Install via YAML**.
5. Name it `snakeden`, paste the text, and press **Save**.

The log of the app then says that this machine hasn't joined a den.

## 3. Join the den

1. In SnakeDen, open "Machines", choose "Add machine", and give the machine a name.
2. Copy the command. In TrueNAS, open **System > Shell**, and run it with root rights:

   ```bash
   sudo -i
   ```

   Then paste the command. It finds the custom app by itself, and ends with:

   ```
   Joined. This machine is connected.
   ```

3. Save the line that starts with `AGE-SECRET-KEY-1` in your password manager.

## What is different from SnakeDen's own system

SnakeDen only runs the apps, and the settings for pools, shares, VMs and the network in `machine.toml` do nothing. Ports of apps and the way to Tailscale work [as on Debian](debian.md#what-is-different-from-snakedens-own-system). These parts are different again:

| Part                   | On TrueNAS                                                                                                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Data of the apps       | In `apps/<app>` in your dataset, instead of `/var/lib/snakeden/apps/<app>`. The same goes for all other folders. Files in the config repo stay as they are, also the one for Traefik.                                          |
| Copies before a change | ZFS can share the blocks of the copy with the original, so most copies should take little time and space. That needs a pool whose feature `block_cloning` is on, and TrueNAS 25.10.7 or later. Otherwise every file is copied. |
| Disks and pools        | SnakeDen shows only how full the dataset is. TrueNAS tells about the health of the disks, so set up [its alerts](https://www.truenas.com/docs/scale/25.10/scaletutorials/systemsettings/alertsettings/).                       |
| Backups                | Backups of apps go to another machine, a server or a cloud. Folders and disks of TrueNAS aren't in the container, so TrueNAS has to back them up.                                                                              |
| Restarting             | Restart the machine in TrueNAS.                                                                                                                                                                                                |
| Right after a restart  | Docker starts apps a moment before SnakeDen's program. A port that only Tailscale should reach is open to your home network for these seconds.                                                                                 |
| Updating SnakeDen      | Open the custom app, press **Edit**, change the version of the image, and save. The page of the machine in SnakeDen says which version to take. The apps go on meanwhile.                                                      |

## Use the command line

`snakeden` runs in the container:

```bash
sudo docker exec -it ix-snakeden-agent-1 snakeden apps
```

## Take SnakeDen off the machine

1. Run `sudo docker exec ix-snakeden-agent-1 snakeden leave`. The apps go on as ordinary containers.
2. Delete the custom app in TrueNAS. The dataset stays until you delete it.

## Troubleshooting

| What you see                                             | What to do                                                                                                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install SnakeDen's custom app in TrueNAS first           | The app isn't running. Look at its state and its log under **Apps**.                                                                                    |
| The folder … must have the same path …                   | One of the three paths in the YAML is different. Correct it with **Edit**.                                                                              |
| bind source path does not exist                          | The dataset isn't there, or its pool is locked.                                                                                                         |
| Couldn't connect to the den                              | Check that the Tailscale app runs, and that `curl -I https://den.example.com` answers in the shell of TrueNAS.                                          |
| All apps are gone after another pool was chosen for apps | TrueNAS has begun with an empty Docker. The data is still in your dataset. Install the custom app again. SnakeDen then starts all apps with their data. |

## Next steps

- [Install an app](installing.md)
- [Set up backups](backups.md)
