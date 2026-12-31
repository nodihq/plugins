import { build } from 'esbuild';
import { copyFile, readFile, writeFile } from 'node:fs/promises';

const vs = './node_modules/monaco-editor/esm/vs';
const common = {
  bundle: true, format: 'esm', minify: true, target: 'es2022',
  legalComments: 'none', loader: { '.ttf': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' },
};

const worker = await build({
  ...common, format: 'iife', banner: { js: '"use strict";' }, entryPoints: [vs + '/editor/editor.worker.js'], write: false,
});
await writeFile('../ui/worker.js', 'export default ' + JSON.stringify(worker.outputFiles[0].text) + ';\n');

// Monaco reclaims focus during a model switch and when updating the selection
// in a Firefox iframe. Route its DOM calls through the same gate as our UI.
// This adapter is scoped to the pinned editor, leaving SDK elements untouched.
const focus = {
  name: 'nodi-focus',
  setup(builder) {
    builder.onLoad({ filter: /\/(textAreaEditContextInput|nativeEditContext|nativeEditContextUtils|inputBox|findWidget)\.js$/ }, async ({ path }) => {
      const source = await readFile(path, 'utf8');
      const contents = source
        .replace(/\b(textArea|this\.(?:input|_?domNode|_imeTextArea))\.focus\(\);/g, 'globalThis.MonacoEnvironment.focus($1);')
        .replaceAll('this.input.select();', 'if (globalThis.MonacoEnvironment.canFocus()) this.input.select();');
      return { contents };
    });
  },
};

await build({
  ...common, entryPoints: ['monaco.js'], outfile: '../ui/monaco.js', plugins: [focus],
});

// Compile the application graph together while shipping its readable modules.
await build({
  ...common, entryPoints: ['../ui/main.js'], external: ['/sdk/*', '../ui/monaco.js', '../ui/worker.js'],
  write: false,
});

for (const [source, name] of [
  ['monaco-editor/LICENSE', 'monaco'],
  ['monaco-editor/ThirdPartyNotices.txt', 'monaco-notices'],
  ['dompurify/LICENSE', 'dompurify'],
  ['marked/LICENSE.md', 'marked'],
  ['@vscode/diff/LICENSE', 'vscode-diff'],
]) {
  await copyFile('node_modules/' + source, '../licenses/' + name + '.txt');
}
