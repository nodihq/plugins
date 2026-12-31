# Recorder

Record a microphone, listen through another device’s speakers, or capture system audio. Listen and Record work independently. You can use both at once.

## Sources and destinations

- **This browser** uses your browser’s microphone. Choose Listen or Record to request access. Recording requires System access on this device. Reloading or closing the window ends browser capture and saves the recording so far.
- **This device** and other computers use their own audio hardware. Recording continues if you close the window or go offline. Open Recorder on any computer to see the elapsed time and stop a recording.
- **Listen** plays in the browser by default. Choose a device output for direct playback between computers. A device-to-device session continues after you close the window. Reloading the window never starts capture. Restarting Nodi ends all sessions.
- Connect **Source** to an app that accepts live audio. A browser input is available only while the microphone is in use.

Linux uses PulseAudio or PipeWire’s PulseAudio service. Windows uses WASAPI, including loopback for system audio. macOS uses Core Audio for microphone input and playback. System audio capture is unavailable on macOS. Give the host process microphone access in system settings.

## Recordings

Recordings go to the Recordings folder in the home directory on the computer collecting the audio. For browser capture this is the local device. Choose **Change…** to save future recordings in another folder. Previous files stay where they are.

Use the device selector to browse FLAC and WAV files. Right-click a recording to rename it, copy its path, download it once it finishes, delete it or save a copy on another device. Drag a finished recording into Music or Files. Hold Shift to move it within one device.

Recorder writes lossless FLAC frames as sound arrives. The encoder compares constant, fixed-prediction and uncompressed subframes. Each complete frame is written immediately and the file is synced every three seconds. The sample count is filled in on close. After an interruption, complete frames remain playable even if duration is unknown.

## Playback for other apps

Version 1 of `plugin.nodihq.recorder` provides `devices`, `capture`, `play`, `control`, `items` and `watch`. The output port type is `nodihq.recorder/source`. Capture uses signed interleaved 16-bit little-endian PCM. Playback mixes sessions per output with a separate volume for each session.

File playback supports MP3, FLAC, PCM and floating-point WAV, Ogg Vorbis and mono or stereo Ogg Opus. AAC and M4A are unsupported. Seeking in MP3 files without a seek table uses a bitrate estimate. Recorder can use all devices with System access turned on without an admin login. Enable it on both the playback device and the device holding the file.

## Build

Run `recorder/.build/build.sh` from the repository root with Docker available. The script uses Go 1.26 and the pinned Nodi SDK to build Linux and macOS for amd64 and arm64 and Windows for amd64, with cgo disabled.

Dependencies are pinned in `.build/go.mod` and their license texts are in `licenses/`.

Package the generated programs and UI with `nodi plugin pack recorder`.
