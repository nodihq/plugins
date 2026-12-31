# Processes

Find out what’s using CPU or memory on a device, end a process, or start,
stop and restart services. Choose a device at the top of the window. Sign in
as admin here to manage processes on another device.

## Processes

Search by name, PID or command line. Select a column heading to sort and
select a row to read its command line. The list updates every two seconds
while visible.

CPU shows the change in user and system CPU time between two readings.
100% means one fully occupied logical core. A process using multiple cores
can exceed 100%. The first reading is blank. Memory is resident memory
(working set on Windows). On Linux, User shows the numeric UID when the
account name is unavailable.

**End** asks the process to quit. On Windows it sends a close request to
each top-level window. A process without windows can only be ended with
**Force end**, which stops it immediately and can lose unsaved work.
Processes checks the start time before acting, in case another process now
has the same PID.

## Services

The list updates every ten seconds while visible. Use **Refresh services**
to check immediately. Startup is read-only.

- Linux shows system and user services from systemd. Static units can be
  started by other units. The user list needs a running user manager.
- Windows shows services from Service Control Manager. Startup shows
  whether the service starts automatically, including delayed starts.
- macOS shows loaded launchd jobs and jobs stopped here with a readable
  plist. Startup reflects readable RunAtLoad,
  KeepAlive and disabled settings at boot or login. Conditional jobs depend
  on their launch conditions. **Stop** unloads a job with `launchctl bootout`.
  Processes keeps its plist path on that device so **Start** can reload
  the job with `launchctl bootstrap`. Jobs without a readable plist cannot
  be reloaded here. **Restart** uses `launchctl kickstart -k` for loaded jobs.

Processes runs with Nodi’s permissions. System access must be on. Fields
that the account can’t read are blank. The plugin stores no process history.

## Build

From the plugins repository root, run these commands with Docker available.

```sh
processes/.build/build.sh
nodi plugin pack processes -o nodihq-processes.zip
```

The script uses Go 1.26 and the pinned Nodi SDK to build Linux and macOS
for amd64 and arm64, plus Windows for amd64, with cgo off. It uses a
temporary Go workspace to remove the Windows debug privilege request from
a private build copy of gopsutil. Output goes under `processes/native/`.

Dependency versions are pinned in `.build/go.mod`. The original license
texts in `licenses/` cover gopsutil, go-sysconf, x/sys, Go and plist (BSD),
purego and numcpus (Apache 2.0), and wmi and go-ole (MIT).
