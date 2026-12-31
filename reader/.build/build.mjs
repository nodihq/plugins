import { build, transform } from 'esbuild';
import { resolve } from 'node:path';
import { mkdir, readFile, readdir, writeFile, copyFile, rm } from 'node:fs/promises';

const dist = 'node_modules/pdfjs-dist';
const vendor = '../ui/vendor';
const fonts = 'node_modules/fonts/usr/share';
const read = file => readFile(file, 'utf8');
const options = { minify: true, format: 'esm', target: 'esnext', legalComments: 'none' };
await rm(vendor, { recursive: true, force: true });
await mkdir(vendor);
await mkdir('../licenses', { recursive: true });

const licenses = {
  'pdfjs': 'pdfjs-dist/LICENSE',
  'cmaps': 'pdfjs-dist/cmaps/LICENSE',
  'foxit': 'pdfjs-dist/standard_fonts/LICENSE_FOXIT',
  'foliate-js': 'foliate-js/LICENSE',
  'zip-js': '@zip.js/zip.js/LICENSE',
};
for (const name of ['JBIG2', 'OPENJPEG', 'PDFJS_JBIG2', 'PDFJS_OPENJPEG', 'PDFJS_QCMS', 'QCMS']) {
  licenses[name.toLowerCase()] = 'pdfjs-dist/wasm/LICENSE_' + name;
}
for (const [name, file] of Object.entries(licenses)) {
  await copyFile('node_modules/' + file, '../licenses/' + name + '.txt');
}
const copyright = await read(fonts + '/doc/fonts-liberation2/copyright');
await writeFile('../licenses/liberation.txt', copyright.split('Files: debian/')[0]);

// Never interpolate a PDF-supplied filename into a module specifier.
let imports = 'const resources = new Map([\n';
for (const folder of ['cmaps', 'standard_fonts']) {
  await mkdir(vendor + '/' + folder);
  for (const file of (await readdir(dist + '/' + folder)).sort()) {
    if (!/\.(bcmap|ttf|pfb)$/.test(file)) continue;
    const source = file.endsWith('.ttf') ? fonts + '/fonts/truetype/liberation2/' + file
      : dist + '/' + folder + '/' + file;
    const output = folder + '/' + file + '.js';
    const data = (await readFile(source)).toString('base64');
    await writeFile(vendor + '/' + output, "export default '" + data + "';\n");
    imports += "  ['" + file + "', () => import('./" + output + "')],\n";
  }
}
await writeFile(vendor + '/resources.js', imports + ']);\nexport default resources;\n');

const display = await read(dist + '/build/pdf.mjs');
await writeFile(vendor + '/pdf.js', (await transform(display, options)).code);

let worker = await read(dist + '/build/pdf.worker.mjs');
function replace(pattern, replacement) {
  const changed = worker.replace(pattern, replacement);
  if (changed === worker) throw Error('Unexpected PDF.js source at ' + pattern);
  worker = changed;
}
// Bind the two upstream JavaScript image decoders statically inside the blob.
replace(/const \{\s*default: instantiate\s*\} = await import\([^;]+\);/,
  'const instantiate = this._filename === "jbig2.wasm" ? fax : jpeg;');
worker = "import fax from './wasm/jbig2_nowasm_fallback.js';\n" +
  "import jpeg from './wasm/openjpeg_nowasm_fallback.js';\n" +
  await read('sparse.js') + worker;

// Keep PDF.js's missing-range protocol, including its substream checks. The
// one direct read of an uncompressed ToUnicode stream also needs range checks.
replace('super(new Uint8Array(length), 0, length, null);',
  'super(new Uint8Array(0), 0, length, null); this.bytes = new SparseBytes(length, chunkSize, this._loadedChunks);');
replace('chunk > this.numChunks || chunk === this._lastSuccessfulEnsureByteChunk', 'chunk >= this.numChunks');
replace('return this.bytes[this.pos++];', 'return this.bytes.at(this.pos++);');
replace('new Uint8Array(stream.bytes.buffer, stream.start, stream.end - stream.start)',
  'stream.getByteRange(stream.start, stream.end)');
// Never recover a damaged large file by downloading it in its entirety.
replace('if (!(reason instanceof XRefParseException)) {',
  'if (!(reason instanceof XRefParseException) || pdfManager.streamManager?.length > 16777216) {');
replace('await this.xref.stream.manager.requestAllChunks();', 'throw ex;');
const bundled = await build({
  ...options, format: 'iife', banner: { js: '"use strict";' }, bundle: true, write: false,
  stdin: { contents: worker, resolveDir: resolve(dist), sourcefile: 'reader-worker.mjs' },
});
const code = bundled.outputFiles[0].text;
if (/\bimport\s*\(/.test(code)) throw Error('Unexpected dynamic import in worker');
await writeFile(vendor + '/worker.js', 'export default ' + JSON.stringify(code) + ';\n');

// Use native DecompressionStream, with neither a second worker nor a WASM codec.
await build({
  ...options, bundle: true, outfile: vendor + '/epub.js',
  stdin: {
    resolveDir: resolve('.'),
    contents: `
      export { EPUB } from 'foliate-js/epub.js';
      export { Reader, ZipReader, Uint8ArrayWriter, configure }
        from './node_modules/@zip.js/zip.js/lib/zip-core-base.js';
    `,
  },
});
