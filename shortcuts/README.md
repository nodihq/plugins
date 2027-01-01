# Shortcuts

Run commands, copy files, send notifications and wait between steps, all in one shortcut that can use several devices.

Shortcuts can use every device with System access turned on without an admin login. By default, **Send a notification** uses Nodi to show a notice on every device’s control panel. Click it to open Shortcuts.

The Notify plugin is optional. To use a channel, choose **Notify** under **Send with**. Notify sends from the device running the shortcut by default, even while signed out. Choosing another device requires an admin login on the device running the shortcut.

Choose **Runs on** to decide which device stores the shortcut and its run history. That device keeps working after you close the window. Its shortcuts are hidden while it is offline. Moving a shortcut requires both devices to be online and starts a new history on the destination. If the move is interrupted, the new copy stays paused.

## Running a shortcut

Use **Run** at any time to save and run the current steps. Add a daily or weekly schedule, a repeating interval, or a device coming online or going offline. A device change must last 30 seconds. Pause disables automatic triggers. A missed schedule runs once when the device returns.

Daily and weekly schedules use the time zone where you created the schedule. Opening Shortcuts refreshes the next two years of time changes. A repeated hour runs once, and a time inside a skipped hour moves forward by the length of the gap.

Drag the handle on a step or press Alt and the up or down arrow to reorder it. Commands use sh on Linux and macOS and PowerShell on Windows. Copying a folder includes the folder itself. Existing files are skipped unless you choose **Replace**. Links and special files are skipped.

Placeholders work in notification titles and messages. Commands and paths keep the same text as typed. Use `{{shortcut}}` for the name, `{{output}}` for the last 2,000 characters of the previous step’s output and `{{error}}` for the failure reason.

After substitution, Nodi uses the shortcut name for a blank title and combines the title and message on one line as **Title — Message**. It shortens lines over 200 characters with an ellipsis. Nodi notices under **When it fails** appear as errors.

The first failed step ends the main sequence. You can add steps under **When it succeeds** and **When it fails**. Their results appear in history without changing the main result. **Stop** cancels the run and skips any remaining steps. Runs interrupted by a restart stay in history.

Up to four shortcuts run at once on each device. A second trigger for a busy shortcut appears as skipped. **Run history** keeps the latest 50 runs and up to 32 KiB of output per step. Very large runs share the storage limit of 1 MiB per record. A note marks any shortened output.

## Packaging

No build step or additional dependencies are required. From the repository root, run `nodi plugin pack shortcuts`.
