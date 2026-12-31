import { ErrorCode } from '/sdk/nodi.js';

// The backend sends newline-delimited records. Never show a partial
// snapshot, even if a connection ends halfway through an update.
export async function readSnapshots(connection, view, publish) {
  const decoder = new TextDecoder();
  let pending = '';
  let part = '';
  let rows = [];
  let previous = new Map();
  for (;;) {
    const chunk = await connection.read();
    if (chunk === null) throw { code: ErrorCode.UNAVAILABLE };
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const row = JSON.parse(line);
      if (row.done) {
        publish(rows, row.os, row.warning);
        previous = new Map(rows.map(record => [record.id, record]));
        rows = [];
      } else if (row.part != null) {
        part += row.part;
      } else {
        if (view === 'processes') {
          row.id = row.pid + ':' + row.started;
          row.command = part + (row.command ?? previous.get(row.id)?.command ?? '');
          row.search = [row.name, row.pid, row.command].join('\n').toLowerCase();
        } else {
          row.id = row.scope + ':' + row.name;
          row.description = part + row.description;
          row.search = [row.name, row.description].join('\n').toLowerCase();
        }
        rows.push(row);
        part = '';
      }
    }
  }
}
