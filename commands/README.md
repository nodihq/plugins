# Commands

Save a shell command once, then run it on one or more devices and watch each device's output as it arrives.

Use **New command** to save a name, a group, one or more lines of shell text and an optional description. Search matches all four fields. Use **Edit** to change a command or the menu to duplicate or delete it.

Select devices and review the full command and the device names beside **Run**. Offline devices are skipped. You can clear a selected device while it is offline. Commands and their last device selections sync across the network, so another device can change them. Nothing runs until you press **Run**.

## Parameters

Write `{{name}}` for a value or `{{name=default}}` to suggest one. For example, `echo "{{message=Hello}}"` opens a message field. Repeated names share a value. The preview updates as you type.

Values are inserted literally, so add any shell quotes and escapes yourself. The window remembers parameter values for the current page only.

## Execution and output

Linux and macOS use `sh -c`. Windows uses PowerShell with `-NoProfile` and UTF-8 output. Choose commands that work in the shells on the selected devices. Standard input is closed at startup.

Each device shows its latest run, with standard error in red, the exit code and elapsed time. Use **Stop** for one device or **Stop all** for every active run. **Copy output** copies the retained text. **Download** saves the same text as a .txt file. **Run again** repeats the original command on that device, even if the saved copy has since changed. A command with parameters asks for their values first.

The window keeps the last 1 MB of output per device in memory. Closing it discards the output and asks before stopping any active commands.

## Permissions and data

Commands reads the device list and uses `system.info` to choose the shell. Running a command uses `system.shell` with an admin login and requires system access on each target.

Each command occupies one `command.<id>` key in `nodi.data`, with its name, group, text, description and selected device IDs. Keep secrets out of saved commands and parameter defaults.

## Build and package

The window uses browser modules and the Nodi SDK directly. No build step or backend is needed. From the repository root, run `nodi plugin pack commands`.
