import { editor, languages } from './monaco.js';
import worker from './worker.js';
import { $, nodi, nameOf } from './files.js';

globalThis.MonacoEnvironment = {
  getWorker() {
    const url = URL.createObjectURL(new Blob([worker], { type: 'text/javascript' }));
    // Browsers refuse module workers from a blob in a sandboxed page.
    const instance = new Worker(url);
    URL.revokeObjectURL(url);
    return instance;
  },
  canFocus() {
    return nodi.window.selected && document.hasFocus();
  },
  focus(element) {
    if (this.canFocus()) nodi.window.focus(element);
  },
};

function theme(mode) {
  const probe = document.createElement('span');
  document.body.append(probe);
  function color(value) {
    probe.style.color = value;
    return '#' + getComputedStyle(probe).color.match(/\d+/g).slice(0, 3)
      .map(n => Number(n).toString(16).padStart(2, '0')).join('');
  }
  const base = mode === 'dark' ? 'vs-dark' : 'vs';
  const accent = color('var(--accent)');
  editor.defineTheme('nodi', {
    base, inherit: true, rules: [],
    colors: {
      'editor.background': color('var(--surface)'),
      'editor.foreground': color('var(--text)'),
      'editorLineNumber.foreground': color('var(--text-secondary)'),
      'editor.selectionBackground': accent + '50',
      'editor.inactiveSelectionBackground': accent + '30',
      'editor.lineHighlightBackground': accent + '0c',
      'editorCursor.foreground': accent,
      'editorWidget.background': color('var(--surface-subtle)'),
      'focusBorder': color('var(--focus)'),
    },
  });
  probe.remove();
  editor.setTheme('nodi');
}

theme(nodi.theme.mode);
nodi.theme.subscribe(theme);

const host = $('#editor');
export const view = editor.create(host, {
  model: null, theme: 'nodi', autoDetectHighContrast: false, automaticLayout: true,
  fontFamily: getComputedStyle(document.body).getPropertyValue('--font-mono'),
  fontSize: 13, lineHeight: 20, padding: { top: 8, bottom: 8 },
  lineNumbersMinChars: 3, lineDecorationsWidth: 10, scrollBeyondLastLine: false,
  minimap: { enabled: false }, stickyScroll: { enabled: false },
  wordWrap: 'on', contextmenu: false, editContext: false,
  find: { addExtraSpaceOnTop: false, globalFindClipboard: false },
  ariaLabel: 'File contents',
});

export function language(path) {
  const name = nameOf(path).toLowerCase();
  const ext = '.' + name.split('.').at(-1);
  const definition = languages.getLanguages().find(item =>
    item.extensions?.includes(ext) || item.filenames?.some(file => file.toLowerCase() === name));
  if (definition) return definition.id;
  if (['.toml', '.conf', '.cfg', '.env'].includes(ext)) return 'ini';
  if (['.bashrc', '.zshrc', '.zsh'].includes(ext)) return 'shell';
  if (['.vue', '.svelte'].includes(ext)) return 'html';
  return 'plaintext';
}

// Monaco stores a single line ending per model. Keep an extra character per
// break only for mixed files, updating offsets in descending edit order.
export function documentModel(path, text) {
  const model = editor.createModel(text, language(path));
  const eol = text.match(/\r\n?|\n/)?.[0] || '\n';
  const uniform = eol === '\n' ? !text.includes('\r') :
    eol === '\r' ? !text.includes('\n') : !/\r(?!\n)|(?<!\r)\n/.test(text);
  let endings = uniform ? null : text.replace(/\r\n|[^\r\n]+/g, part => part === '\r\n' ? 'd' : '');
  if (endings !== null) {
    model.onDidChangeContent(({ changes }) => {
      for (const { range, text } of changes) {
        const start = range.startLineNumber - 1;
        const end = range.endLineNumber - 1;
        const count = text.match(/\r\n?|\n/g)?.length || 0;
        if (count === end - start) continue;
        const added = (eol === '\r\n' ? 'd' : eol).repeat(count);
        endings = endings.slice(0, start) + added + endings.slice(end);
      }
    });
  }
  return {
    model,
    format: (text.startsWith('\uFEFF') ? 'UTF-8 BOM' : 'UTF-8') + ' · ' +
      (uniform ? ({ '\r': 'CR', '\n': 'LF', '\r\n': 'CRLF' })[eol] : 'Mixed'),
    contents() {
      const raw = model.getValue(editor.EndOfLinePreference.TextDefined, true);
      if (endings === null) return eol === '\r' ? raw.replace(/\r\n?/g, '\r') : raw;
      let index = 0;
      return raw.replace(/\r\n?|\n/g, () => {
        const code = endings[index++];
        return code === 'd' ? '\r\n' : code || eol;
      });
    },
  };
}

// The native text menu would act on Monaco's hidden input, which holds only
// a fragment of the document. Apply the panel's choice to the actual range.
host.addEventListener('contextmenu', async event => {
  if (event.target.closest('.find-widget')) return;
  event.preventDefault();
  const model = view.getModel();
  if (!model) return;
  const range = view.getSelection();
  const version = model.getVersionId();
  const result = await nodi.menu.openText({
    x: event.clientX, y: event.clientY, text: model.getValueInRange(range), editable: true,
  }).catch(() => null);
  if (!result || result.denied || view.getModel() !== model || model.getVersionId() !== version) return;
  if (result.action === 'selectAll') view.setSelection(model.getFullModelRange());
  if (result.action === 'cut' || result.action === 'paste') {
    view.pushUndoStop();
    view.executeEdits('menu', [{ range, text: result.text ?? '', forceMoveMarkers: true }]);
    view.pushUndoStop();
  }
  nodi.window.focus(view);
}, true);
