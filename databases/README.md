# Databases

Browse tables and views, inspect indexes, run SQL and edit rows from any device in your Nodi network. Choose the device that can reach the server or open the SQLite file. The database can stay local to that device.

## Connect

Use **New connection** to choose a device, engine and database. For SQLite, browse to an existing file. For a server, fill in its host, port and credentials. Set TLS to **On** to check the server certificate. **Test connection** checks the settings before you save.

| Database | Driver | Default port |
| --- | --- | --- |
| PostgreSQL | pgx v5.8.0 | 5432 |
| MySQL and MariaDB | go-sql-driver/mysql v1.9.3 | 3306 |
| SQLite | modernc.org/sqlite v1.64.0 | — |
| SQL Server | go-mssqldb v1.9.5 | 1433 |
| Oracle | go-ora v2.9.0 | 1521 |
| ClickHouse | clickhouse-go v2.40.3 | 9000 |

Use the PostgreSQL driver for CockroachDB and the MySQL driver for TiDB. For Oracle, enter the service name in the database field. ClickHouse uses its native protocol and is read-only.

Each connection and its credentials stay in Nodi’s local store on the device you chose. The backend omits passwords from connections sent to the window. Leave the password blank when editing to keep it. Enter it again if you change the server, port or driver.

You can open a .db, .sqlite or .sqlite3 file directly from Files. Databases opens it read-only and includes changes from the write-ahead log. If SQLite cannot open the database or its sidecar files in read-only mode, Databases tries an immutable snapshot of the main file. This fallback may omit recent changes. Choose **Save as connection** to reuse the file on the same device for SQL and editing.

## Browse and edit

Expand a connection, database and schema to see tables and views. Filter by name, select a table to open its data, or open **Structure** to see columns, keys and indexes. Select column headings to sort. Filters combine with AND. Each page contains up to 200 rows. Without a primary key the order can change between pages.

Click a cell to view the full value or edit it. Check **NULL** to set a null value. Leaving the text blank sets an empty string where supported. Binary values use hexadecimal pairs. SQLite date and timestamp text keeps its stored format in the grid and CSV. Oracle dates include hours, minutes and seconds, and timestamps include fractional seconds. SQL Server unique identifiers use standard GUID notation. New rows use database defaults for untouched columns. Select a row by its number to mark it for deletion.

Only tables with a primary key can be edited in the grid. **Undo** reverses the last change. **Save** sends all pending changes on the page in one transaction. Updates and deletes use the original key and must affect exactly one row. A failure rolls back the batch and leaves your edits available. **Cancel** stops a pending save and keeps your edits. Discarding the tab also cancels a pending save. Reloading the browser clears pending edits.

## Run SQL and export

Select a connection or database and choose **New query**. Press **Ctrl+Enter** or **Run** to execute the selection or the whole editor. Each query tab has a separate session for temporary tables and explicit transactions. Execution stops at the first error. Later statements are marked **Not run**. Database errors retain their original wording with the connection password removed. The editor recognizes quoted text, comments, PostgreSQL dollar quoting, SQL Server GO lines and Oracle slash lines.

Results arrive in groups of up to 1,000 rows. **Load more** continues the cursor and **Skip rest** moves on. The window retains up to 10,000 query rows across tabs. Export a large result before skipping it. **Cancel** ends the operation and closes the session. Closing a query tab or leaving the connection idle for five minutes also disconnects it and rolls back open transactions. Running another query reconnects. A statement in progress is never retried automatically.

Tabs and SQL text stay in this browser tab’s Nodi window session, up to 256 KiB. Reloading restores the editor without executing SQL. Query results are temporarily cached on the database device for export and released on the next run or when the tab closes.

**Export CSV** writes the full query result or all saved table rows matching the current filters and sort order. Choose a device, folder and new file name, or enter a name and click **Download** to save the same CSV in your browser. Existing files are preserved. Files use UTF-8 with a byte order mark, CRLF record separators and quoted fields. Null values export as empty fields.

## Permissions and licenses

The native backend connects directly to database servers, including over the internet, and opens local SQLite files. Turn on System access on the database device. Sign in as admin here to use a remote database device. The device list is used for connections and export destinations. File browsing and CSV writes use Nodi system access with admin login.

The licenses directory contains the original notices for Go, the drivers and linked dependencies. The MySQL driver is distributed unmodified under MPL 2.0. Its [source for v1.9.3](https://github.com/go-sql-driver/mysql/tree/v1.9.3) is available from the upstream project. The remaining driver and library notices include Apache 2.0, MIT, BSD and public-domain terms.

## Build

From the repository root, run the following commands with Docker and the Nodi packer available.

```sh
databases/.build/build.sh
nodi plugin pack databases -o databases.zip
```

The script uses Docker with golang:1.26 and the nodi-gomod and nodi-gobuild cache volumes. It fetches the pinned Nodi SDK and cross-compiles with CGO disabled for Linux and macOS on amd64 and arm64, plus Windows on amd64. The native binaries are ignored by Git.
