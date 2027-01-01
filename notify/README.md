# Notify

Send a notification to your phone with Bark, deliver it to a webhook, or email one or more people.
Other plugins can use any channel you set up.

Select a device in the window and turn on System access there. Sign in as admin here to manage
channels on another device. Each device keeps its own settings, credentials and
history. The first channel is the default. Use the channel menu to change it. Deleting the default
selects the first remaining channel.

Choose **Add channel**, save it, then use **Send test** to check delivery.

- **Bark** uses `https://api.day.app` by default. For a self-hosted server, enter the base address
  without `/push`. HTTP sends the device key and message in clear text.
- **Webhook** accepts POST, PUT or GET. For POST and PUT, put `{{title}}`, `{{text}}` and `{{url}}`
  inside JSON strings. Notify escapes the inserted text. GET sends no body. Redirects must keep the
  same scheme, host and port.
- **Email** uses SMTP. Choose TLS for an encrypted connection or STARTTLS to upgrade the connection
  before signing in. Both verify the server certificate. None skips sign-in and sends mail in clear
  text. The sender defaults to the account. Separate recipients with commas.

When editing a channel, leave a saved device key, password, header value or webhook URL blank to keep it.
Enter the complete URL to replace it. Remove a header from the list to delete it. Changing the type
replaces the old settings. Plugins that use the channel then send through the new type.

**History** shows the last 100 deliveries on this device, including tests. It keeps the time, channel,
title, calling plugin and outcome. Message bodies and links are discarded. Success means the server
accepted the message.

## Calling from another plugin

Add this entry to `permissions.capabilities` in the calling plugin’s manifest.

```json
{ "name": "plugin.nodihq.notify", "version": 1, "operations": ["channels", "send"] }
```

Call both operations on the same device. For unattended delivery, call Notify on the device running
the caller. Remote calls require an admin login on the originating device.

```js
const target = { device, capability: 'plugin.nodihq.notify', version: 1 };
const { channels } = await nodi.devices.call({ ...target, operation: 'channels', input: {} }, call);
await nodi.devices.call({
  ...target,
  operation: 'send',
  input: { title: 'Transfer complete', text: 'All files arrived.' },
}, call);
```

`channels` returns an array of entries with `id`, `name`, `type` and `default`. To override the default,
pass the chosen ID as `channel` to `send`. The title must be one line of 1–200 characters. The required
`text` can be empty or contain up to 16,384 characters. An optional HTTP or HTTPS `url` can contain up
to 2,048 characters.

`send` returns `{}` on acceptance. Errors include `INVALID_INPUT`, `NOT_FOUND`, `UNAVAILABLE` and
`FAILED`. Allow the default 30-second call timeout. Notify does not retry. Repeating a request after
a timeout could deliver two copies.

## Build

From the repository root, run the following commands with Docker and the Nodi packer available.

```sh
notify/.build/build.sh
nodi plugin pack notify -o nodihq-notify.zip
```

The script uses Docker with `golang:1.26` and the pinned Nodi SDK.
It builds Linux and macOS binaries for amd64 and arm64 plus Windows for amd64 under
`notify/native/`. The binaries stay out of version control.
