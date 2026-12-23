# Installing, undoing and removing apps

This page explains how the den installs an app, takes an update back and removes an app, and why it does so in this order. [Writing a template](templates.md) is the guide for adding an app to the catalog. Everything here needs the setup from [New versions from Git](architecture.md#new-versions-from-git). Without it, none of it appears.

## The parts

| Part                                   | What it does                                                              |
| -------------------------------------- | ------------------------------------------------------------------------- |
| `templates/<id>`                       | One app of the catalog: its Compose file and the questions it needs       |
| `src/features/apps/install`            | Templates, the plan of an install, the order of the steps, undo, removal  |
| `AppInstalls` in `src/core/drivers.ts` | What Komodo does: secrets, making and removing the app, work with folders |
| `DataDriver` in the same file          | What TrueNAS does: the data of each app apart, and snapshots of it        |
| `UpdatesDriver.commit`                 | One commit with several files on GitHub                                   |

The features decide the order and remember what was made. Drivers only do single things, and each of those can be repeated: it looks first and continues from what it finds.

## What the den remembers

The table `app_records` has one entry for each app that the den installed. It holds the folder of the data and its mark, the names of the secrets, the files in Git, and how far the install has come. It never holds the value of a secret. The table `app_undo` has the last updates of each app with the old and the new images, and the table `blocked_versions` has what nothing may install again.

The entry is written before anything is made, so nothing that the den makes is ever without an entry. A second entry for the same app is refused.

If the den loses its database, it goes on from the backup of the last day. An install that was unfinished then may be done by now, and "Try again" finds everything in its place. An app that was installed since then is one that the den didn't install, so its data is never deleted here. What the den knows of copies and blocked versions is also a day old. It looks for a copy before it uses one, and never deletes one that it doesn't remember.

## Installing

1. The browser asks for the plan of an install. The den checks the answers and says what it would write: the files, the folder of the data, the names of the secrets and the address. The plan has an id made from all of it.
2. The person confirms, and the browser sends the same answers with the id. The den makes the plan again and refuses if the id is another one by now.
3. The operation runs these steps. A second try runs them all again, and each finds what is there already.

| Step                 | What it does                                                                               | If it fails                                                          |
| -------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| Saving the passwords | Makes random secrets and stores them in Komodo under names such as `PAPERLESS_DB_PASSWORD` | Nothing else exists yet                                              |
| Making the folders   | On TrueNAS a dataset of its own, elsewhere a folder. Then its subfolders and their owner   | The secrets stay and are used by the next try                        |
| Saving it to Git     | One commit with the Compose file and the declaration                                       | Git has either both files or none                                    |
| Starting the app     | Komodo reads the declaration of this one app and starts it                                 | Git has the files, and the next try starts here                      |
| Checking its health  | Waits until every part is healthy                                                          | The app exists, and its page shows the logs                          |
| Checking the address | Asks the address until something answers                                                   | The install is done, and the problem says that the address isn't yet |

The secrets come first because a password that a person chose is only in that one request. The den doesn't write it down, so a later try couldn't continue without it.

An install that stopped is an `Install` in the live state. The page at the address of the app shows it with "Try again" and "Remove app". A den that restarts in the middle shows the same.

Once Git had the files of an install, "Try again" takes them as Git has them by then. Someone may have corrected the settings because the app wasn't healthy.

A new app from the same template that takes the name of one whose data was kept continues with that data and its secrets. The plan says so. For any other app, that name is taken. The den notes which images an app runs. If the kept data was written by a newer version than the one in the catalog, or if nobody can compare the two, the kept images are installed, because an older version can damage newer data. The plan names both versions.

The entry holds the finished Compose file with all answers in it, but no password. If the den restarts before a password that someone chose was stored, continuing asks for it again. Secrets carry the mark of the app in their description, and the den neither uses nor removes one that has another mark.

What `after` in the template says stays on the page of the app until someone presses "Done". The entry remembers that, also while only the data is kept.

Komodo 2.3 writes the value of a new variable into its own history, which only administrators can read. Komodo 2.4 hides it there.

### Where things go in Git

The den looks at how the other apps on the machine are laid out. If their Compose files are in folders of their own with one common parent, such as `home/jellyfin/compose.yaml`, the new app gets a folder next to them. The declaration goes where a resource sync of Komodo reads it. If something is missing, for example a sync that reads this repository, the den says what, and doesn't guess.

A machine that joined has no app in the repository at first, so nothing there shows where its files go. The den then looks at the other machines. If each of them has a folder with its own name, such as `home/jellyfin/compose.yaml` for the machine `home`, the new machine gets one next to those. The name is the id of the machine, or its name in Komodo if the others use that. If the others don't agree, the den asks for a first app by hand. The declaration never goes into the folder of another machine, unless a resource sync there would otherwise delete the new app.

### Machines that come and go

[Machines that join by themselves](machines.md) can get apps once Komodo reaches them. Until then, the page for a new app says what is missing. A machine without Traefik gives its apps a number instead of a name, and data goes to `/srv/apps`.

While an app is being installed, removed or taken back, the den refuses to restart its machine, to update its system or to remove it, and the other way around. Going back to the system before is allowed, because it only counts after a restart. A machine with an unfinished install or removal can be removed only while it's offline, or with "Remove it anyway". Kept data stays on it, and the question before the removal says so. The entry stays in the list, because a machine that joins again under the same name may still have the data. "Remove from list" ends it.

## Data

Each app that the den installs has one folder, and everything that it writes is below it. On a machine with TrueNAS that folder is a dataset, so it has its own snapshots and its own size. Elsewhere it's a folder.

No two apps share such a folder. The den refuses a place that is inside, around or the same as the data of another entry, or as a folder that another app writes to. A folder that holds those of several apps, as a tool for backups opens it, doesn't count as the folder of that tool. The den checks this again right before it deletes or replaces anything. It also doesn't count data as made by an install when something else was there first.

Work with files is done by a job: a container that Komodo starts, that has no network and sees only the folders it needs, and that ends after one piece of work. There are four kinds that a feature can ask for, `make`, `measure`, `copy-back` and `delete`, and three that belong to them:

- `stop-copy` gives up a copy that isn't complete yet.
- `find-users` tells which containers use a folder, also through a link. It can read the names of all folders on the machine, because links can't be followed otherwise, but it can't change anything and answers only with the numbers of the containers.
- `delete-env` deletes the file `.env` that Komodo writes next to the Compose file, because it holds the passwords in plain text and Komodo leaves it behind.

The den writes the whole job. Nothing in it comes from Git or a browser except a checked folder name. A folder has one job at a time. A den that restarts in the middle finds the job that still runs and waits for it. A job that copies back or deletes is refused while a container uses the folder.

### What can delete data

Only these three things delete something:

- `delete` for a folder. The den takes the path from its own record, never from Git, Komodo or the browser. The folder must hold the file `.snakeden` with the mark of the record, a random id from when it was made. The job sees only the parent folder and removes one name in it. It doesn't follow links, refuses a folder with another file system in it, and renames the folder first, so that a second try finds what is left.
- `deleteData` for a dataset. The dataset must carry the same mark as a property.
- `deleteSnapshot`. It deletes only snapshots that the den took and recorded.

The data of an app that the den didn't install is never deleted, because it doesn't know what else is in there. The question before the deletion names the size. The den measures again and refuses if there is clearly more by then.

## Updating with a snapshot

When the data of an app is a dataset of its own, an update takes a snapshot of it. This happens after every check of the update has passed and right before the version goes into Git, because until then the update can still be refused. If the snapshot fails, the update stops and nothing has changed.

The den also notes the images that Git had before. An update that continues after a failure keeps this note. It takes a new snapshot if all containers still run the old images, because people used the app since the first one, and keeps the first snapshot otherwise. Once an update has worked, the den deletes its own snapshots from the updates before it.

An app without containers starts from what Git has, so "Start" can bring another version too. The den then does the same as for an update: it refuses a version from which somebody went back, and takes a snapshot first if the version is another one than the data was last used with.

Without a dataset, or without the right to take snapshots, there is no snapshot. The update runs as before, and going back changes only the version. A TrueNAS that hasn't answered since the den started can't say whether that right is there. If the den has taken a snapshot on that machine before, it refuses the update until TrueNAS answers.

## Taking an update back

The page of the app offers to go back while the note still describes the app: Git has exactly the new images of the note, and the containers run its new or its old ones. After any other update, wherever it was made, the note is void. A new install of the app ends it too.

If every container still runs the old images, the new version never touched the data. Going back then changes only the version, and the page says so.

The den writes down which of these steps is done:

1. **Checked.** The snapshot exists and belongs to the same dataset, nothing else uses that dataset, there is room for a whole copy of the snapshot, no accepted version still waits for an answer from GitHub, Git has no other changes that the person didn't see, and the machine has the old images or can download them. Nothing has been changed until here.
2. **Blocked.** The failed version can't be accepted anymore, and an update that would bring it is refused.
3. **Taken down.** The containers of the app are removed. Stopping them isn't enough, because anything could start them again. From here to step 5, the den refuses to start the app or to apply config. It doesn't begin this step while config is being applied.
4. **Saved.** The den takes another snapshot, of the data as it is now, so that nothing is lost for good. Each try takes a new one, because something else may have started the app since the last one.
5. **Restored.** The old snapshot is opened as a read-only dataset of its own. A job copies all of it into a hidden folder next to the present files, and notes that the copy is complete. Then it swaps the two. A job that was cut off before the note starts over, and one that was cut off after it finishes the swap. Then the opened copy is removed.
6. **Committed.** Git gets the old images in one commit. Only the images change, so settings that were changed since then stay. The den forgets the accepted version.
7. **Done.** Komodo starts the app from that commit, and the den checks its health.

The files come before Git. If the copy fails, the app still has its new files and Git still has the new version, so the two fit together. If Git refuses after the copy, the new version would find old files, as it did at the update.

A second try starts after the last step that is done. Until the files are restored, it takes the app down and takes a snapshot again. It never copies the files again once they are restored, because people may have used the app since then.

Whoever doesn't want to go on can stop going back. The den ends the note, removes the opened copy, allows the app to start and says which data and which version are there now. If Git still has the new version, that one is allowed again. This is refused only between the note that the copy is complete and the end of the swap, because then only going on helps. If the app doesn't exist anymore, nothing is held, and the note ends by itself.

The data comes back only when it is complete: one dataset holds everything that the app writes, except for folders outside of it, such as photos, which the page names. If a part of the app keeps its files in a place that Docker manages, going back changes only the version, because an old configuration with a new database is worse than either.

The dataset is never rolled back, because ZFS deletes every newer snapshot then, and a replication that needs one of them breaks.

The den can't keep other tools from installing a blocked version. If someone merges it on GitHub and deploys it in Komodo, it runs.

## Removing an app

The browser first asks what a removal would take away. The answer has an id, and the den refuses the removal if that has changed. If the den's user in Komodo isn't an admin, the first answer says so already, because Komodo would refuse only the last step. The same goes for an app whose machine doesn't answer. Before the first step, the den writes down the removal and the choice about the data, also for an app that it didn't install. A removal that stops in the middle is an `Install` with the state `removing`, and goes on with the same choice. If the data is still to be deleted, continuing asks again.

1. The app is stopped and its containers are removed.
2. One commit removes its files and its declaration from Git. A declaration in a file with other apps is cut out of the text, and the den checks that everything else in the file reads the same as before.
3. Komodo forgets the app. If a file with its passwords can't be deleted from the machine, the removal still works, and its last step says which file to delete by hand.
4. If the data goes too, it's deleted, and after that the secrets. If the data stays, so do the secrets, because a database can't be opened without its password. Both stay in the list on the Apps page.

A removal that keeps the data is refused while an undo has swapped only half of the files, because the data would stay as a mix. A removal that deletes the data may go on.

A removal never makes anything. If an install stopped before the den learned what TrueNAS had made, the removal only looks for it. Data that can't be deleted here, for example because something else uses it, can be forgotten instead. That ends the entry and touches neither the folder nor the secrets, and the den says where the folder is.

## A later step: folders without jobs

On a machine with SnakeDen's own program, the helper from [Machines that join by themselves](machines.md), the work with folders could be requests to that program instead of jobs that Komodo starts. None of this is built. It would take five new requests, each with an entry of its own in the closed list:

| Request     | What it would do                                                                                                                   |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `make`      | Makes the folder of an app with its mark, the folders in it and their owner. It continues with a folder that has the mark already. |
| `measure`   | Tells how much a folder takes and how much space is free.                                                                          |
| `copy-back` | Replaces the files in a folder with those of a copy. It goes on after it was cut off, and never copies twice for the same request. |
| `stop-copy` | Gives up a copy that isn't complete yet, and says whether the folder still has the files from before.                              |
| `delete`    | Deletes a folder that has the mark of the app.                                                                                     |

They would name the app and its mark. The program would find the folder in a list that it keeps itself, because the protocol allows no request with a path. `make` is the exception: it needs a place for new data, so the machine itself would have to say which places are allowed.

This would improve three things:

- **One look and one lock.** Today, the den asks which containers use a folder, and then starts the job. Something could start in between, and the job can only check once more. The program could ask Docker and begin the work while it holds a lock, and stop if a container opens the folder at the same moment.
- **No downloads.** A job needs an image with the tools for its work. A machine without a connection to the internet can't get it, and the first job on a new machine waits for it. The program is there already.
- **Copies before updates on plain disks.** Today, only a machine with TrueNAS has a copy to go back to. The program could stop the app and copy its folder before an update, or have the file system share the blocks if it can, as Btrfs and XFS do. Going back would then bring the data back on these machines too.

Machines without the program would keep the jobs, so both ways would have to follow the same rules about marks, links and other file systems.

## Requests

| Request                             | What it does                                                                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/install/catalog`          | `{ templates }`, each a `CatalogEntry`                                                                                                                        |
| `GET /api/install/site?machine=`    | An `InstallForm`: the proposed answers for this machine, or why nothing can be installed there                                                                |
| `POST /api/install/plan`            | An `InstallRequest`, answers with an `InstallPlan`. Wrong answers give `{ mistakes }` with status 422                                                         |
| `POST /api/install/start`           | An `InstallRequest` with `plan`, the id of the plan. Answers with the `Operation`                                                                             |
| `POST /api/install/continue`        | `{ id }` of an unfinished install. Answers with the `Operation`                                                                                               |
| `GET /api/apps/removal?id=`         | A `Removal`: what would be removed. It also works for an `Install`                                                                                            |
| `POST /api/apps/remove`             | `{ id, seen, deleteData }`. `seen` is the id of the `Removal`. Answers with the `Operation`                                                                   |
| `POST /api/apps/undo`               | `{ id, undo, otherChanges? }`. `undo` is the id of the `AppUndo` that the person saw. Answers with the `Operation`                                            |
| `POST /api/apps/undo/stop`          | `{ id, undo }`. Stops going back. Answers with `{ text }`, a sentence about the state of the app                                                              |
| `POST /api/install/forget`          | `{ id }`. Ends an entry whose data can't be deleted here, which `Removal.forget` says. Answers with `{ text }` about what stays                               |
| `POST /api/install/first-step-done` | `{ id }`. Removes `App.firstStep` for good                                                                                                                    |
| `POST /api/apps/allow`              | `{ id, update }`, or `{ id, blocked }` with what `App.blocked` said when no proposal shows the version. Lets a version that was taken back be installed again |
