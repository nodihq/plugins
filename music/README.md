# Music

Play songs from any of your Nodi devices or listen to live audio from Recorder. Open one or more songs in Files to play them in a separate window. Drag songs from Files or Recorder into Music to add them to the end of the queue without interrupting playback. Neither action adds files to your library.

Drop local songs on the desktop or window to play them in this browser only. Ctrl-click (⌘-click on Mac) or Shift-click to select songs, then right-click and choose **Download** for one download per device.

Choose **Library → Add folder** to browse a device and scan a folder, including its subfolders. You can add folders from different devices. Use **Scan library** to pick up changes or build the index on another device. Stopping a scan keeps the last complete index for the folder in progress. Removing a folder from the library leaves its files on the device.

Browse **Artists**, **Albums**, **Folders** or **Songs** and search by name or path. Select a song to play from that point in the list. Use its menu to add it to the queue or a playlist. Drag the handle next to a playlist entry to move it. The playlist menu lets you rename or delete the playlist.

Space toggles playback. Left and Right seek five seconds. Up and Down adjust volume. The repeat button cycles through off, all and one. Media keys work where the browser supports Media Session.

## Choose where to listen

Music plays in **This browser** by default. Browser playback continues when minimized and stops when you close the window. Starting another song in this browser pauses other Music windows playing here.

To play through a device’s speakers, install **Recorder** and turn on System access on the playback device. Music checks each online device for Recorder outputs. Recorder can play from devices with System access on without an admin login. Choose the device and output next to the volume slider. Playback moves with you, and the same controls now operate the device. Choose **This browser** to bring it back. For very long queues, Music sends as many songs as fit starting at the current song.

The device keeps playing when you close Music. Reopen Music on the same panel host to reconnect to the most recent playback. If another window on this page already controls it, a new window starts in **This browser**. Reloading restores the window’s own selection without starting a new playback. If the connection drops, Music reconnects automatically.

## Listen live

Connect Recorder’s source to **Source** on Music. Check the source name and choose where to listen. Press **Play** to start listening, or **Play live** if a song is selected. Pause stops capture. Changing the source stops the old one and waits for you to press Play again.

Your queue stays in place. Select a song to return to music. Disconnecting the source stops live audio and leaves the queue paused.

## Files and storage

Music opens MP3, M4A, AAC, OGG, OGA, Opus, FLAC, WAV and WEBA files. Playback depends on the browser's codecs and requires access to the device holding the file. The queue skips unavailable or unsupported songs and stops after three consecutive failures or one failed pass through a shorter queue.

The sandboxed backend reads small ranges for ID3, FLAC, Vorbis and Opus comments, MP4, WAV and WebM metadata. It skips audio payloads and records the locations of embedded pictures. Tag reads have a 512 KiB budget per file. Unrecognized or incomplete tags fall back to the filename, Unknown artist and Unknown album. Visible artwork streams on demand, up to 16 MiB per embedded picture. Music also looks for cover.jpg, folder.jpg and front.jpg in the song's folder.

Folder choices and playlists sync through `nodi.data`. Each playlist stores device and path references in one record, subject to Nodi's 256 KiB per value and 1 MiB total. Each device keeps its own paged index in `nodi.local`. Scans reuse entries with matching file size and modification time. The plugin needs the device list and read access to files while an admin is logged in.

## Build and pack

The window and backend use JavaScript modules directly. No dependencies or compilation are required. Use a Nodi build that supports file associations, range reads, media URLs and the shared UI controls.

```sh
nodi plugin pack music -o nodihq-music.zip
```
