# Videos

Play a video from any device in your Nodi network and pick up where you left off on another device. Open a video in Files, or launch Videos and choose a device and folder. The folder view shows file sizes and how far you’ve watched.

Drop videos on the desktop or window to play the first supported one without saving progress. **Download** saves the current video from a device.

Use the previous and next buttons to move through videos in the same folder. If you open several files together, playback starts with the first supported video. The arrow at the top returns to its folder. If your browser blocks automatic playback, press Play.

Videos streams MP4, M4V, WebM, OGV, MOV and MKV files directly. Seeking uses HTTP byte ranges. Playback depends on your browser’s support for the container and codecs, especially for MOV and MKV. Videos does no transcoding.

## Watch history

Videos saves your position every five seconds during playback and when you pause or switch videos. Choose **Start over** to skip the saved position. Reaching the last 5% marks a video as watched and starts it from the beginning next time.

Nodi syncs the source device ID, file path, playback position and duration for up to 200 recent videos. Moving or renaming the file gives it a new history entry.

## Subtitles

Keep SRT or WebVTT files in the video’s folder. For `film.mp4`, Videos looks for an exact match such as `film.srt` first, then a tagged name such as `film.en.srt` or `film.zh.vtt`. Use **Subtitles** to choose another file in the folder or turn subtitles off. **Earlier** and **Later** adjust timing by 0.1 seconds per click.

Supported encodings are UTF-8, GB18030 and UTF-16 with a byte order mark. Bold and italic formatting are preserved.

## Shortcuts

| Key | Action |
| --- | --- |
| Space or K | Play or pause |
| Left or Right | Seek 5 seconds |
| J or L | Seek 10 seconds |
| Up or Down | Adjust volume |
| M | Mute or unmute |
| F or double-click | Toggle full screen |
| < or > | Adjust speed between 0.5× and 2× |
| 0 through 9 | Jump to 0% through 90% |

## Access

Videos needs the device list and an admin login. Enable system access on the device holding the files. Videos only browses folders, checks file details and reads videos and subtitles. A local JavaScript backend passes subtitle bytes to the player for decoding.

## Build

No build step or third-party dependencies are needed. From the repository root, run `nodi plugin pack videos -o nodihq-videos.zip` with a version of Nodi that supports `opens`.
