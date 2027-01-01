import { build } from 'esbuild';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

const vendorDir = resolve('../ui/vendor');
const licensesDir = resolve('../licenses');

await rm(vendorDir, { recursive: true, force: true });
await mkdir(vendorDir, { recursive: true });
await mkdir(licensesDir, { recursive: true });

await build({
  entryPoints: [resolve('node_modules/@novnc/novnc/core/rfb.js')],
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'esnext',
  legalComments: 'none',
  outfile: resolve(vendorDir, 'rfb.js'),
});

await copyFile(
  resolve('node_modules/@devolutions/iron-remote-desktop-rdp/iron-remote-desktop-rdp.js'),
  resolve(vendorDir, 'iron-remote-desktop-rdp.js'),
);

const licenseFiles = {
  'novnc.txt': 'node_modules/@novnc/novnc/LICENSE.txt',
  'novnc-mpl-2.0.txt': 'node_modules/@novnc/novnc/docs/LICENSE.MPL-2.0',
  'novnc-bsd-2-clause.txt': 'node_modules/@novnc/novnc/docs/LICENSE.BSD-2-Clause',
  'novnc-bsd-3-clause.txt': 'node_modules/@novnc/novnc/docs/LICENSE.BSD-3-Clause',
  'pako.txt': 'node_modules/@novnc/novnc/vendor/pako/LICENSE',
};

for (const [target, source] of Object.entries(licenseFiles)) {
  await copyFile(resolve(source), resolve(licensesDir, target));
}
