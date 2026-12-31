import nodi, { ErrorCode } from 'nodi';

nodi.on('subtitles', async ({ device, path }, call) => {
  if (!/\.(srt|vtt)$/i.test(path)) throw new Error('Expected a subtitle file');
  let file;
  try {
    file = await nodi.files.read({ device, path }, call);
  } catch (error) {
    if (error.code !== ErrorCode.SYSTEM_ACCESS_OFF) throw error;
    await call.write(new Uint8Array([1]));
    return;
  }
  try {
    await call.write(new Uint8Array([0]));
    for (;;) {
      const bytes = await file.read();
      if (bytes === null) break;
      await call.write(bytes);
    }
  } finally {
    await file.close();
  }
});
