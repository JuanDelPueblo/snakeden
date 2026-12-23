# Answers of bootc

These are real answers of bootc 1.17.1 from the machine in `image/test/`, for tests of the agent. The JSON files come from `bootc status --json`. Only their formatting was changed. The registry `10.0.2.2:5000` belongs to the test.

| File                                 | When                                                                                                                                         |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `installed.json`                     | Right after the installation. There is no version to go back to.                                                                             |
| `check-nothing.txt`                  | What `bootc upgrade --check` says when there is no update                                                                                    |
| `check-available.txt`                | What `bootc upgrade --check` says when there is one                                                                                          |
| `update-available.json`              | After that check. `booted.cachedUpdate` describes the update.                                                                                |
| `update-staged.json`                 | After `bootc upgrade`. `staged` runs after the next restart.                                                                                 |
| `updated.json`                       | After the restart. `rollback` is the version before.                                                                                         |
| `rollback-queued.json`               | After `bootc rollback`. `rollbackQueued` is true until the next restart.                                                                     |
| `rolled-back.json`                   | After that restart. The two versions have changed places.                                                                                    |
| `back-from-broken-zfs.json`          | After an update without ZFS. The machine went back by itself, and `rollback` is the broken version.                                          |
| `back-from-broken-start.json`        | The same after an update whose kernel could not start                                                                                        |
| `downloaded-only.json`               | After `bootc upgrade --download-only`. `staged.downloadOnly` is true, and a restart doesn't start it.                                        |
| `restarted-after-download-only.json` | After a restart in that state. The same version runs, and nothing is staged any more. The next `bootc upgrade` has nothing left to download. |
| `switched-to-digest.json`            | After `bootc switch REPO@sha256:...` and a restart. The image has the digest in its name.                                                    |
