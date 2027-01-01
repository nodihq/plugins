# Backup

Back up a folder to another device or a separate folder on the same device. Run a backup on demand or on a schedule. Deleting a source file leaves the backup in place. You can restore current files or browse older versions by date.

## Set up a task

Backup can use every device with System access turned on without an admin login. Turn it on for both the source and the backup device.

Choose **New backup**, pick existing folders and set a schedule. The folder picker opens at the home folder. You can also enter a full path. Use a dedicated backup folder. Backup treats an existing file with the same relative name as an earlier copy. Source and backup folders on one device must be separate, with no links in either path. Network shares and paths with non-UTF-8 names are unsupported.

The backup device owns the task, timer, file index and run history in local storage. Open Backup on any device to see tasks on reachable devices. To move a task to a different backup device, create a task there and delete the old task. Deleting a task leaves all its files and versions on disk.

- Choose manual, hourly on the hour, daily or weekly. Schedules use the time zone of the window that created the task. A missed schedule runs once when the backup device wakes. If the source is offline, a scheduled task records the failure and retries when it reconnects.
- **Back up now** and **Restore** queue work on the backup device. Closing the window leaves it running. Each backup device processes one task and one file at a time. Stop cancels transfers and lets a rename or rollback finish.
- **Recent runs** keeps the latest 20 results per task, with up to 500 failures and 500 skipped items per run. A failed rollback shows the path of the saved copy. After an interruption, check any reported recovery path before starting another run.

When you choose **Back up now** or **Restore**, Backup notifies you of success or failure even if you close the window. For scheduled backups and automatic retries, you get a notification only on the first failure and the next success. You won't get a notification if you choose **Stop**.

## Files and versions

Backup reads only names, metadata and content from the source. It checks the source folder before writing. Unreadable subfolders appear in the results. Links, special files, transfer temporaries and `.nodi-versions` are skipped. A file that changes size or modification time during a read fails and can be copied on the next run.

The index records source size and modification time together with the backup file's modification time. Backup checks that the destination file still exists and has the expected size. If the index is missing or a destination timestamp differs, Backup compares equal-sized files by streaming SHA-256 and rebuilds the index. A change that preserves both size and modification time can go undetected.

Backup streams a file into a temporary sibling, checks its size, moves the old copy to `.nodi-versions/<UTC time>/<relative path>` and renames the temporary file into place. Renames never overwrite files. If installation fails, Backup attempts to move the old copy back. A version folder contains only the files replaced during that run. The default retention is 30 days. Cleanup follows every backup that reaches the end, even if some files failed. It considers only real directories with exact UTC timestamps in `YYYYMMDDTHHmmss.fffffffffZ` format recorded by that task. Folders from interrupted runs or failed rollbacks are left for recovery.

Avoid changing the destination or its parent directories while a job is running. Nodi exposes path-based file operations. A concurrent directory replacement or a filesystem alias such as a bind mount cannot be ruled out by path checks.

## Restore

Select **Restore**, choose current files or an earlier time, then select files or folders. Each selected item copies directly into the chosen folder. Pick a folder separate from the backup, on a device with system access allowed. **Keep both** adds a number to a conflicting name and can also restore into the source folder. Later backups include those copies. **Replace files and merge folders** replaces conflicting files and leaves unrelated files in place.

## Build

From the plugins repository root, run the following commands with Docker and the Nodi packer available.

```sh
backup/.build/build.sh
nodi plugin pack backup -o backup.zip
```

The build uses Docker with Go 1.26, the pinned Nodi SDK and the `nodi-gomod` and `nodi-gobuild` cache volumes. The generated WebAssembly binary is excluded from version control.
