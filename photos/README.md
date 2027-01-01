# Photos

Browse photos and videos from your devices in one timeline. Pick a month, narrow the view to a device or folder, or open a photo to see where and when you took it. Photos leaves your originals in place and never edits, moves or deletes them. Copies on different devices appear separately.

## Choose folders

Open **Photo folders** with the gear button. Pick a device, select a folder in the tree or enter its full path, then choose **Add folder**. You can add a folder and one of its subfolders. Each file appears in both folder views and only once in the combined timeline on that device. Both views share one thumbnail. **Remove** clears the folder’s index and any thumbnails no other folder uses.

Turn on System access on each device holding photos. Sign in as admin here to browse remote libraries. An offline device can rejoin the timeline when it reconnects.

## Browse and view

The timeline groups items by the date on the camera clock, newest first. Photos uses EXIF DateTimeOriginal when available and the file modification time otherwise. A time without a zone stays exactly as recorded. Coordinates appear as numbers in **Photo details**. No map or internet connection is needed.

Use **Download** in the viewer to save the original photo or video. Click the current month to return to its beginning. Use the arrow keys to move between items, the wheel to zoom under the pointer and drag to pan. Click the zoom percentage to fit the image again. Use the full-screen button to expand the viewer. Esc exits browser full screen or returns from the viewer to the timeline.

- JPG, JPEG, PNG, GIF, WebP, BMP, AVIF and HEIC have image previews. Thumbnails show a still frame. If the browser cannot display an AVIF or HEIC original, the device renders a JPEG for viewing.
- MP4, M4V, WebM, MOV and MKV appear with a play icon. Opening a video starts playback if the browser allows it. Playback depends on the browser and the codecs in the file.
- If Photos can’t decode an image, it keeps a placeholder on the timeline. Open it to try the original in your browser. Images over 100 million pixels appear as icons and are never decoded.

## Scanning and storage

Opening Photos or choosing **Scan now** checks the configured folders on each available device. The timeline updates after each folder. Scanning skips links and subfolders whose names start with a dot. To include such a folder, add it yourself. It runs at reduced priority with at most two image jobs at once. An unchanged file keeps its previous result unless a thumbnail needs rebuilding.

On Windows, scanning OneDrive and other cloud files may cause the sync provider to download them. If the panel can’t open a cloud photo, Photos can show a JPEG preview from the device. Cloud videos still require the panel to read the original.

**Stop** finishes work already in progress and saves partial results. Closing the window cancels its scan too. The next scan picks up any remaining files.

Each device keeps its folder selection in Nodi’s local plugin storage. The index and thumbnails live in the plugin’s data directory under Nodi. They survive updates and are deleted when you remove Photos and choose to delete its data. They are never synchronized. You can clear this cache and scan again to rebuild it. The window requests month counts first, pages through the index and streams visible thumbnails in batches. Only the viewer requests file URLs for originals.

## Dependencies

The native backend uses the Nodi Go SDK, Go image packages and [golang.org/x/image](https://pkg.go.dev/golang.org/x/image). [gav1d](https://github.com/gen2brain/gav1d/tree/v0.4.1) provides AVIF decoding under BSD-2-Clause. [h265](https://github.com/gen2brain/h265/tree/v0.3.4) provides HEIC decoding under MIT. Both are Go implementations with no bundled C libraries. See `licenses/` for the original notices and the AV1 patent terms. The HEVC implementation does not grant patent rights.

## Build

Run the following from the plugin repository root with Docker available.

```sh
photos/.build/build.sh
nodi plugin pack photos -o nodihq-photos.zip
```

The script uses `golang:1.26`, the pinned Nodi SDK and the `nodi-gomod` and `nodi-gobuild` Docker volumes. It builds stripped, CGO-free binaries in `photos/native/` for Linux and macOS on amd64 and arm64, plus Windows on amd64. The build sources and native binaries stay out of the panel package.
