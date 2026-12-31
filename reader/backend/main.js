import nodi, { ErrorCode } from 'nodi';

nodi.on('range', async ({ device, path, offset, length }, call) => {
  let file;
  try {
    file = await nodi.files.read({ device, path, offset, length }, call);
  } catch (error) {
    if (error.code !== ErrorCode.SYSTEM_ACCESS_OFF) throw error;
    return call.write(new Uint8Array([1]));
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
