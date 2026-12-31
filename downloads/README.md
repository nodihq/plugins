# Downloads

Send links or torrents to a device and close the control panel. That device keeps downloading while Nodi is running and System access is on. Sign in as admin here to manage a remote queue. After a restart it resumes unfinished transfers and leaves paused downloads paused.

Choose **New download**, select a device and browse to a folder. Each device remembers its last destination. Paste HTTP, HTTPS or magnet links, one per line, or choose torrent files. For magnets, use **Review files** to get the list from peers. Opening a torrent from Files also lets you choose what to keep. You can also drop torrent files on the desktop or window to review them. Nothing enters the queue until you click **Download**.

**All devices** shows the queues together. Pause, resume or retry individual downloads. Choose **Download** on a completed task to save the file or top-level folder in your browser. **Delete** removes a task from the queue. Select **Also delete the files** to remove its saved files too. You get a notification when a download finishes or fails, even if the window is closed. Click it to open the queue.

## Transfers and storage

- Each device starts with three simultaneous downloads, unlimited download speed and a shared upload limit of 1 MB/s. Change these in **Settings**. Uploads stop when the selected torrent data has been verified.
- HTTP transfers use a temporary `.part` file. When the server cannot confirm that a partial download still matches the original file, Downloads starts over. A lost connection is retried three times.
- Torrents stage the pieces needed for the selected files and verify them again on resume. Allow space for both the staging file and the selected files during export. Torrent paths stay inside the destination. Existing files keep their names and new copies get a numbered suffix.
- Queues, links, torrent metadata and settings stay in Nodi's local storage on the download device. Links may contain private access tokens. BitTorrent contacts peers and trackers, which can see the network address of that device.

## Dependencies

The backend uses `github.com/anacrolix/torrent` v1.61.0 under MPL-2.0. With cgo disabled the build uses `github.com/anacrolix/utp` in place of libutp. The plugin supplies its own piece storage. The license texts and links to the exact module sources are in [Third-party.txt](licenses/Third-party.txt).

## Build

From the repository root, run these commands with Docker and the Nodi packer available.

```sh
downloads/.build/build.sh
nodi plugin pack downloads -o nodihq-downloads.zip
```

The script uses Docker with Go 1.26 and the pinned Nodi SDK to build Linux and macOS on amd64 and arm64, plus Windows on amd64. Binaries are written under `downloads/native/` and are excluded from Git.
