# Reader

Open a PDF or EPUB from Files, or browse a device from Reader. Open several documents in tabs and pick up where you left off on another device. Reader remembers up to 200 recent documents, including their device, path and reading position.

Drop PDFs or EPUBs on the desktop or window to read them without adding them to Recent. Choose **Download** to save the current document from a device.

Use the contents list or press Ctrl+F to search. Matches appear as Reader works through the book. Select a result to jump to it. Left and Right change pages or chapters. Up and Down scroll. Page Up, Page Down and Space move by a screen. Home and End go to the beginning and end of the book.

Fit a PDF to the window or its width, zoom, rotate or enter a page number. In an EPUB, use **Aa** to change the type size and line spacing. Reader uses the theme colors and remembers the text near the top of the chapter after reflow.

## Access and privacy

Reader needs the device list and an admin login for read access. Turn on System access on the device holding the book. The local JavaScript backend streams byte ranges, and the window requests only the parts it needs. Searching the whole book can read every page. Reading positions sync through Nodi after a short pause.

PDF forms are read-only. Reader keeps no passwords, runs no document scripts and opens no external links. Hover over an external link to see its address. DRM-protected books cannot be opened. EPUB uses a restricted set of text styles, embedded images and fonts. Complex fixed layouts and obfuscated fonts may look different.

## Components

- PDF.js 6.5.438 supplies PDF parsing and rendering. Reader modifies the worker to store ranges in independent chunks and trim the cache between operations. Reader clears shared PDF resources after two seconds of inactivity. JPEG 2000 and JBIG2 use bundled JavaScript decoders. Worker rendering, WebAssembly and network loading are disabled. Character maps and standard fonts are separate modules loaded on demand. Liberation Sans 2.1.5 replaces the older font files in the distribution.
- Foliate JS 1.0.1 parses EPUB package and navigation metadata. zip.js 2.29.0 reads individual archive entries using browser decompression. Reader rebuilds each chapter inside a shadow tree.

Third-party licenses are in `licenses/`.

## Build

The browser bundles are checked in. To regenerate them on Linux, install Node.js 24 or newer, npm, curl, sha256sum and dpkg-deb. Run from the repository root.

```sh
reader/.build/build.sh
nodi plugin pack reader -o nodihq-reader.zip
```
