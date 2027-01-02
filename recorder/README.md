# Recorder

Record a microphone or system audio, or listen to it in the browser or through the speakers of any device.

Choose where the sound comes from in **From** and where it goes in **To**, then press **Start**. To record and listen at once, start a recording with **To** set to **File**, then choose a speaker and press **Start** again. Each one is listed below the button and stops separately.

## Sources and destinations

- **From: This browser** uses your browser’s microphone. Press Start to request access. Recording requires System access on this device. Reloading or closing the window ends browser capture and saves the recording so far.
- **From: a device** uses its audio hardware. Recording continues if you close the window or go offline. Open Recorder on any computer to see the elapsed time and stop a recording.
- **To: File** saves a recording on the computer collecting the audio.
- **To: This browser** plays the sound here until you stop it or close the window.
- **To: a device** plays it directly on the chosen speakers. Playback continues after you close the window. Reloading the window never starts capture. Restarting Nodi ends all sessions.
- Connect **Source** to an app that accepts live audio. A browser input is available only while the microphone is in use.

Linux uses PulseAudio or PipeWire’s PulseAudio service. Windows uses WASAPI, including loopback for system audio. macOS uses Core Audio for microphone input and playback. System audio capture is unavailable on macOS. Give the host process microphone access in system settings.

## Recordings

Recordings go to the Recordings folder in the home directory on the computer collecting the audio. For browser capture this is the local device. With **To** set to **File**, choose **Change…** to save future recordings in another folder. Previous files stay where they are.

Open the **Recordings** tab and choose a device to browse its FLAC and WAV files. Right-click a recording to rename it, copy its path, download it once it finishes, delete it or save a copy on another device. Drag a finished recording into Music or Files. Hold Shift to move it within one device.

Recorder writes lossless FLAC frames as sound arrives. The encoder compares constant, fixed-prediction and uncompressed subframes. Each complete frame is written immediately and the file is synced every three seconds. The sample count is filled in on close. After an interruption, complete frames remain playable even if duration is unknown.

## Playback for other apps

Version 1 of `plugin.nodihq.recorder` provides `devices`, `capture`, `play`, `control`, `items` and `watch`. The output port type is `nodihq.recorder/source`. Capture uses signed interleaved 16-bit little-endian PCM. Playback mixes sessions per output with a separate volume for each session.

File playback supports MP3, FLAC, PCM and floating-point WAV, Ogg Vorbis and mono or stereo Ogg Opus. AAC and M4A are unsupported. Seeking in MP3 files without a seek table uses a bitrate estimate. Recorder can use all devices with System access turned on without an admin login. Enable it on both the playback device and the device holding the file.

## Build

Run `recorder/.build/build.sh` from the repository root with Docker available. The script uses Go 1.26 and the pinned Nodi SDK to build Linux and macOS for amd64 and arm64 and Windows for amd64, with cgo disabled.

Dependencies are pinned in `.build/go.mod` and their license texts are in `licenses/`.

Package the generated programs and UI with `nodi plugin pack recorder`.
