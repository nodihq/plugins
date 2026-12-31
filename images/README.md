# Images

Browse the pictures in a folder on any device in your Nodi network. Zoom in,
drag to see details, rotate the view, or switch to full screen. Images never
changes your files.

Open one picture from Files to browse the rest of its folder. Open several
together to stay within that selection. From the launcher, choose a device,
open Home or a drive, then choose a folder and click **View images**.

Drop pictures on the desktop or the window to browse them together. Use **Download** for the current picture from a device.

- Use the left and right arrows or click a thumbnail to change pictures.
- Use the wheel or **+** and **−** to zoom. **1:1** shows the original size.
  Each new picture starts fitted to the window.
- Toggle **Thumbnails** to make more room. Press **Esc** to leave full screen.

Images opens PNG, JPG, JPEG, GIF, WebP, SVG, AVIF, BMP and ICO files that
your browser can display. Thumbnails use the original images. Only visible
previews load, up to four at a time. Files larger than 20 MB show an icon
instead and can still be opened at full size.

The device list lets you choose where to browse. Images needs an admin login
and system access on the selected device to list folders, check file sizes
and read images.

## Build and package

No build step or backend is required. Use a Nodi version with file opening
and window file URLs. Run this command from the repository root.

```sh
nodi plugin pack images -o nodihq-images.zip
```
