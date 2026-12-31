# Archives

Browse archives without extracting them. Search files, select whole folders or individual items, and extract them on the same device or send them directly to another device. Create ZIP and tar.gz archives from files and folders on one device.

## Open and browse

Open a file from Files, or choose **Open archive** in Archives. The device holding the archive needs System access. To open an archive on another device, sign in as admin on this device. The window receives pages of names, sizes and dates. The archive stays on its device. Choose **Download** in the More menu to save the archive itself.

Archives recognizes ZIP, TAR, tar.gz, tar.xz, tar.zst, 7z and RAR by content. A standalone gzip, xz or Zstandard stream appears as one file. For split archives, keep all parts together and open the first RAR volume or the `.7z.001` file from the Archives picker. Volume discovery follows the naming conventions supported by rardecode and sevenzip.

Open a folder to see its contents. Search matches paths across the archive. The checkbox in the heading selects the current page. Selections survive page and folder changes. Sequential archives show entries as they are read. Cancel stops the scan.

For ZIP names without a UTF-8 flag, Auto uses valid UTF-8 first and GBK otherwise. Choose UTF-8, GBK, Big5, Shift_JIS, CP437 or CP850 to change how these names are read. ZIP paths can use forward slashes or backslashes. Global TAR metadata stays out of the file list and extraction results.

Archives prompts when protected entries or headers need a password. It supports ZipCrypto and AES ZIP entries using Store or Deflate, plus encrypted 7z and RAR archives supported by the readers. Passwords stay in memory for the open archive. Closing it clears the window’s copy.

## Extract

Choose **Extract all** or **Extract selected**. The default destination is beside the archive, in a subfolder named after it unless the archive has just one top-level folder. Change the folder or device before extracting. Replace, Skip and Keep both apply to all file conflicts in one extraction. Existing folders are merged.

Completed files remain if extraction stops. Open **Details** to see skipped and failed entries. Archives rejects unsafe paths, skips special files and creates local links last. It skips links on other devices. Local extraction restores modification times and file execute bits without restoring ownership or special permission bits.

For another device, sign in as admin where required and enable system access on the destination. The source backend sends each file through Nodi’s streaming writer, which manages temporary files and commits on completion. This API does not expose modification times or executable bits. Existing remote directories are checked using the parent listing. The remote API cannot lock a directory against concurrent changes, so avoid moving or replacing destination folders during extraction.

## Create

Choose **New archive**, select files or folders on one device and choose **Add**. Set the name, format and destination folder. Links are stored as links. Archives chooses a new name if the requested one is taken. It does not update existing archives or create encrypted or split archives.

On Windows, Archives treats OneDrive and other Windows cloud files as ordinary files. Windows may download online-only content when Archives reads it.

## Dependencies

The native backend uses Go’s archive and compression packages, yeka/zip, bodgit/sevenzip, nwaples/rardecode, ulikunitz/xz, klauspost/compress and Go text encodings. Versions and checksums are in `.build/go.mod` and `.build/go.sum`. The original licenses are in `licenses/`. Source for the unmodified MPL 2.0 dependency is available at [golang-lru v2.0.7](https://github.com/hashicorp/golang-lru/tree/v2.0.7).

## Build

From the plugin directory, run `.build/build.sh` with Docker available. It fetches the pinned Nodi SDK, disables the process-wide 7z credential cache in a private build copy and cross-compiles with Go 1.26 and cgo disabled. The executables in `native/` target Linux and macOS on amd64 and arm64, and Windows on amd64. Package the plugin directory after the build.
