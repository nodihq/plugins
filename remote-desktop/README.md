# Remote Desktop

View and control remote computers over VNC and RDP through your Nodi devices. Choose any online device in your Nodi network to reach a VNC or RDP server running on that device (`localhost`) or on another computer in its local network.

## Connect

1. Click **New connection** and enter a name, the protocol, the Nodi device to connect through, the target address (default `localhost`) and port (default `5900` for VNC and `3389` for RDP), and an optional username. For a Windows domain account, enter `DOMAIN\user`.
2. Saved connections sync across your devices. Passwords are never saved; you are prompted when connecting.
3. Click a connection to open the remote display. The display scales automatically to fit the window.
4. On the first connection to a server that provides a verifiable identity key, Remote Desktop shows its SHA-256 fingerprint for confirmation and warns you if it changes later. RDP servers always provide one, and your password is sent only to the server you confirmed.

## Controls and clipboard

- **Ctrl+Alt+Del** sends that key sequence to the remote computer.
- **Clipboard** lets you paste or type text (including UTF-8 text when a VNC server supports RFB Extended Clipboard) to send to the remote clipboard, or copy text received from the remote desktop.
- **Resolution** makes the remote desktop follow the size of the window, or gives it a fixed size. The choice is saved with the connection. VNC connections keep the resolution of the remote desktop unless you choose another one, and offer no other if the server does not allow changes, as is usual for servers that share a physical screen.
- **Fullscreen** fills the screen with the remote display. Point at the middle of the top edge to show the toolbar.
- **Disconnect** ends the session and closes the underlying TCP connection immediately.

## Permissions and licenses

The native Go backend opens raw TCP connections from the selected device and forwards bytes through Nodi’s flow-controlled two-way stream. For RDP it also sets up TLS with the server and checks its certificate. Turn on System access on the target device and sign in as admin to connect.

The `licenses` directory contains the notices for Go and noVNC (`@novnc/novnc` v1.7.0, MPL-2.0, including pako under MIT and BSD notices), and IronRDP (`@devolutions/iron-remote-desktop-rdp` v0.9.0, MIT or Apache-2.0).

## Build

From the repository root, run the following commands with Node.js, Docker and the Nodi packer available.

```sh
remote-desktop/.build/build.sh
nodi plugin pack remote-desktop -o remote-desktop.zip
```
