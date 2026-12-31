# Requests

Send an HTTP request from a device you choose. Its localhost, DNS and network are the ones the request uses. Inspect the status, protocol, timing, response headers, redirects and body, or save the full response to a device and folder.

## Working with requests

Choose a sending device, enter the URL and press **Send** or **Ctrl+Enter**. **Cancel** stops the active exchange. Opening a tab, restoring a session or picking a history entry never sends a request. Check the full address below the URL field before sending a shared request.

- Edit the query directly in the address or in **Params**. Clear a row's checkbox to omit it. Use **Body** for JSON, URL-encoded forms, multipart fields and files, text or a single file. Choose a file on the sender or drop one onto the request editor for a single-file body. Saved requests, history and drafts keep only the dropped file’s name, so drop it again after reopening.
- Use **Auth** for Bearer or Basic credentials. **Options** controls redirects, certificate verification and the timeout. By default Requests follows redirects, verifies certificates and waits up to 30 seconds for the final response headers. The timeout stops when those headers arrive. It uses no system proxy or cookie jar. A redirect to another host, port or scheme drops authentication and cookie headers.
- **Save** names and groups a request. Right-click a saved item to manage it. Import parses Bash and Windows cmd quoting and combined curl flags without running anything. **Copy as curl** shows a Bash command with placeholders for credentials. Press **Copy** to put it on the clipboard.
- Select an environment or create one from the menu. The variables button edits the selected environment. Use `{{name}}` in a URL, field, header, body or credential. Secret values appear as dots in the address preview.
- Search the preview, copy its text or expand JSON sections. HTML is shown as source. The preview holds up to 5 MB. Binary responses show a hex sample. **Save as file** writes the full body, up to 1 GB, and skips replacement unless you select it. **Download** saves the same full body in the browser.
- For gzip responses, Requests keeps the server's encoding and length headers and shows both transferred and decompressed body sizes. The preview, saved file and size limits use the decompressed body. Importing `--compressed` adds `Accept-Encoding: gzip` only when the command has no explicit encoding preference.

## Storage and access

Turn on System access on the sending device. Sign in as admin here to use a remote sender or to browse and write files. The native backend makes HTTP connections directly, including to local services.

Saved requests, groups, environment names and ordinary variables sync through Nodi. Shared storage allows 256 KiB per record, 1 MiB overall and 1,000 keys. Use a file for large request bodies. Put private data in Secret variables or dedicated credential fields. Ordinary URLs, query values, headers and body text are shared when saved.

Secret values, Bearer tokens, Basic passwords and the values of Authorization, Cookie and Proxy-Authorization headers are saved only on the selected sender. Switching devices clears private input that has not been saved. Supply missing credentials on the new device. Each sender keeps its last 100 requests with the time, method, address, status and duration. Secret references in history keep their variable names.

Window drafts use the panel's 256 KiB session store and exclude credentials and responses. Very large drafts may not survive a reload. Each temporary response belongs to its open connection. Sending again, closing the tab or window, losing the connection or restarting Nodi releases it. Response headers and bodies appear without masking. The preview and saved file may contain private data reflected by the server.

## Build

With Docker available, run `.build/build.sh` from this directory. The script uses Go 1.26 and the pinned Nodi SDK to build static programs for Linux and macOS on amd64 and arm64, and Windows on amd64. Generated files stay out of Git.

From the repository root, run `nodi plugin pack requests -o nodihq-requests.zip` after building.
