# Editor

Open text files from Files or choose a device and browse its folders in Editor. Keep several files open in tabs, edit them side by side in separate windows, and search a whole folder without copying it to your computer.

Drop text files on the desktop or window to edit them. **Save** asks for a device and folder the first time, while **Download** saves the current contents in your browser.

- Type an absolute path in the toolbar, use the folder menu for Home and drive roots, or right-click a folder and choose **Open as root folder**. The sidebar remembers the last folder and expanded directories on each device.
- Press **Enter** to open a file, **F2** to rename it, or **Delete** to remove it. Only empty folders can be deleted. Use **+** to create a file in the selected folder.
- **Ctrl+F** finds text in the current file. **Ctrl+H** opens Replace. **Ctrl+Shift+F** searches files on disk. Use **Aa** for case-sensitive matching and `.*` for Go regular expressions. Select a result to jump to the first match on that line.
- **Ctrl+S** saves the active tab. If the file size or modification time changed, choose **Overwrite**, **Reload**, or **Cancel**. Reload discards local edits. A deleted file can be recreated. Failed saves keep the edited text.

## Files and privacy

Editor reads UTF-8 files up to 20 MB. It keeps the byte order mark and original line endings. In mixed files, new line breaks use the first line ending. Files with zero bytes in their contents or invalid UTF-8 cannot be opened. Folder search skips these files, files over 2 MB, symbolic links and folders named `.git` or `node_modules`. It stops at 1,000 matching lines.

Device information supplies the device picker. Reading and editing files requires administrator login and system access on the destination. File contents travel over private two-way calls to a sandboxed Go backend. Search reads one file at a time. Editor needs no internet access.

Folder choices and expanded paths sync across devices. Open tabs and any unsaved text that fits in the 256 KiB window session stay in this browser tab. Save before reloading to keep larger edits. For dropped files without a save location, only the file name survives a reload.

## Build

Use Node.js with npm and Docker. From the plugins repository, run the following commands.

```sh
editor/.build/build.sh
nodi plugin pack editor -o nodihq-editor.zip
```

The script builds Monaco 0.58.0 with esbuild, embeds its icons in CSS and its worker in a JavaScript string module, and builds `main.wasm` with Go 1.26 and the pinned Nodi SDK. The generated browser files and licenses are tracked. The Wasm binary stays local.

The bundle includes common syntax highlighters and Find/Replace. It omits the JSON, CSS, HTML and TypeScript language services to keep the download small. The worker runs from a local Blob URL. The build adapts Monaco's edit and find inputs to the window focus rules.
