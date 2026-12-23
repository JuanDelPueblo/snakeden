# Recorded answers of bootc

Nothing here was written by hand. The tests make further states out of these, such as a queued rollback, and the errors of bootc in them were written by hand from its source code and that of the program that downloads images.

| File                                       | Source                                                                                                                                                           | Command                                  | Licence           |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ----------------- |
| `booted`                                   | A virtual machine with the system image of SnakeDen and bootc 1.17.1, from `image/test/prove-takeover.sh` in the GitHub workflow "System image"                  | `bootc status --json`                    | Ours              |
| `update-available`, `update-staged`        | The same, from `image/test/prove-life.sh`, before and after `bootc upgrade`                                                                                      | The same                                 | Ours              |
| `check-nothing.txt`, `check-available.txt` | The same                                                                                                                                                         | `bootc upgrade --check`                  | Ours              |
| `not-booted`                               | A container from `quay.io/almalinuxorg/almalinux-bootc` of 2026-12-22 with bootc 1.17.1                                                                          | `bootc status --json --format-version=1` | Ours              |
| `spec-*.yaml`                              | [bootc-dev/bootc](https://github.com/bootc-dev/bootc/tree/main/crates/lib/src/fixtures), unchanged. bootc tests itself with them. The JSON has the same content. | `bootc status`                           | MIT or Apache-2.0 |
