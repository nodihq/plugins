# Uptime

Check a website or TCP port from any device with System access turned on. See how fast it responds, when it went down and how often it was up over the last 30 days. Get alerts in Nodi even when the Uptime window is closed.

## Checks

Choose **New check**, give it a name and pick a device and interval. Uptime can reach services on that device’s local network. System access must be on there. Sign in as admin here to manage checks on another device.

- HTTP and HTTPS checks follow redirects and accept status codes 200–399 by default. You can enter one code, a range or a comma-separated list. Required text is case-sensitive and must appear within the first MiB of the response. HTTPS uses the system trust store.
- TCP checks open a connection to the selected port and close it immediately.
- Checks time out after 10 seconds. Each device runs up to eight checks at once. A first failure schedules a retry after 30 seconds. A retry that waits for another check to finish still counts toward the same outage. A second consecutive failure opens an outage dated from the first failure.

Choose a check to see response times for 24 hours, 7 days or 30 days. Red dots mark confirmed outages. Pause and resume from that view. Editing the address, method or port starts a fresh history. Moving a check saves it on the new device before deleting the original and its history. Both devices must be online.

## Alerts

By default, Uptime sends a Nodi notification for each confirmed outage and recovery, including the outage duration. Open the notification to see Uptime. Uptime also warns once when the first HTTPS certificate in the redirect chain has 14 days or less left. A new certificate resets the warning.

For phone or email alerts, install Notify on the checking device and set up a channel. In **Edit**, choose that channel under **Alerts** to use it instead of Nodi notifications, or choose **Off** to stop alerts. Channels belong to one device, so a check that used one goes back to **Nodi notifications** when you move it.

A failed delivery appears on the check. Uptime tries again at subsequent checks, up to three attempts in total. If a delivery succeeded but the reply was lost, a retry may deliver a duplicate.

## History and connectivity

Uptime stores settings, including the full address, and compressed measurements in Nodi’s local storage on the checking device. Addresses stay out of logs and alerts. Avoid putting secrets in check names. Each device uses one timer for the next checks. Missed intervals stay blank.

Uptime is the percentage of observed checks outside confirmed outages. A single failure followed by success counts as up. Pauses, missed checks and periods marked **No network** contribute no samples. Gaps are measured from the scheduled time to the start of the check.

On the first round and whenever none of the due targets respond, Uptime tries TCP port 443 at 1.1.1.1, 8.8.8.8, 223.5.5.5 and 2606:4700:4700::1111. Each device remembers whether it has ever reached any of these addresses. If it has, and all targets and probes now fail to respond, Uptime records **No network** and skips alerts. On devices that have never reached a probe address, the usual outage alerts still apply.

Measurements are kept for 30 days. After the first day, Uptime combines continuous samples into ten-minute averages. After a week, it uses hourly averages. Each group retains the number of checks and failures used to calculate uptime.

## Build

From the plugin directory, run `./.build/build.sh` with Docker installed. The script uses Go 1.26 and the pinned Nodi SDK to build Linux and macOS programs for amd64 and arm64, plus Windows amd64. It writes binaries under `native/`. From the repository root, run `nodi plugin pack uptime` to create the package.
