# Disk Usage

Find out which folders take up the most space, see how much room is left on a disk and review the 200 largest files on a device.

Choose a device and open a disk or folder, or enter an absolute folder path. Use `~` for the home folder on that device or `~/` followed by a path inside it. Select **Scan** to start. The window shows the current folder, file count and space used. You can cancel at any time. Select **Skipped** in the results to see what the device could not read.

- **Folders** shows each item's size and share of its parent. Select a folder in the tree or the map to look inside. Use the up arrow to go back. Hover over a tile for its name and size. Small tiles share a block.
- **Largest files** shows each file's folder, modification time and size. Select an item and choose **Copy path** to copy its full path.
- Right-click a file or folder and choose **Download**. Folders download as ZIP files.
- **Delete** permanently removes a file or a folder and its contents. Check the device, path, size and file count before confirming. Deletion bypasses the Trash and Recycle Bin. The scanned folder and disk roots are protected. Links inside deleted folders are removed without following them. If anything remains, the window lists the paths and reasons.

## What the numbers mean

The scan stays on the selected file system. On macOS, scanning `/` includes the startup disk’s Data volume. Folders such as `/Users` and `/Applications` appear under their usual paths and count only once, even when also accessible under `/System/Volumes/Data`.

Linux and macOS use allocated blocks. Windows uses the allocation size when available and falls back to the file length. Symbolic links, Windows junctions and other reparse points are skipped. Hard links count once, under the first name encountered. Removing a name may leave the data on disk if another link exists. System data, directory metadata, shared blocks and unreadable folders can make the sum differ from the disk's reported usage.

The device scans one folder at a time in small batches. It keeps totals for each folder and shows up to 16 of its largest files individually, grouping the rest under **Other files**. The global list has a separate reserve of large files. Deletion updates the cached totals without rescanning. After extensive deletions, only retained files can move into the largest files list. Scan again for a fresh ranking or to include outside changes.

## Access and privacy

Turn on System access on the device you want to scan. Remote scans and file browsing require an admin login on this device. The window reads the device list, disk metrics and folder listings to choose a location. Scanning runs on that device and sends progress and requested pages of results to the window. File contents stay on the device.

Only the latest scan on each device stays in memory. Starting another scan on that device replaces it. Canceling, closing the window or leaving the results releases it.

## Build and pack

From the plugins repository root, run the following commands with Docker and the Nodi packer available.

```sh
disk-usage/.build/build.sh
nodi plugin pack disk-usage -o nodihq-disk-usage.zip
```

The script uses `golang:1.26` and the pinned Nodi SDK to build Linux and macOS binaries for amd64 and arm64, plus Windows amd64. The generated programs under `native/` are excluded from version control.
