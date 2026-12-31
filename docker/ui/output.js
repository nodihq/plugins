const limit = 1_000_000;
const encoder = new TextEncoder();

// Keep incomplete control sequences on their own pipe until the next read.
function stripColors() {
  let pending = '';
  return chunk => {
    const text = pending + chunk;
    const partial = text.match(/(?:\x1b|\x1b\[[0-?]*[ -/]*|\x9b[0-?]*[ -/]*)$/);
    pending = partial?.[0] || '';
    if (pending.length > 256) pending = '';
    return text.slice(0, text.length - pending.length)
      .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
      .replace(/\r\n/g, '\n');
  };
}

function span(stderr) {
  const element = document.createElement('span');
  if (stderr) element.className = 'stderr';
  return element;
}

export function createOutput(element, copy, download) {
  let parts, bytes, clean, query, follow, frame, rebuild;
  let pending, suffix, matched;

  function beginLine() {
    pending = [];
    suffix = '';
    matched = false;
  }

  function reset() {
    cancelAnimationFrame(frame);
    frame = bytes = 0;
    parts = [];
    clean = [stripColors(), stripColors()];
    query = '';
    follow = true;
    rebuild = false;
    beginLine();
    element.replaceChildren();
    copy.disabled = download.disabled = true;
  }
  reset();

  function show(part, text) {
    if (part.node.firstChild) part.node.firstChild.appendData(text);
    else {
      part.node.append(text);
      element.append(part.node);
    }
  }

  // Only the unfinished line can gain a match. Keep its original spans and
  // compare just the suffix that can overlap the next read, even across pipes.
  function render(part, text) {
    if (!query) return show(part, text);
    let visible = '';
    for (let start = 0; start < text.length;) {
      const newline = text.indexOf('\n', start);
      const end = newline < 0 ? text.length : newline + 1;
      const piece = text.slice(start, end);
      if (!matched) {
        const candidate = suffix + piece.toLowerCase();
        matched = candidate.includes(query);
        if (matched) {
          for (const previous of pending) show(previous.part, previous.text);
          pending = [];
        } else if (newline < 0) {
          const last = pending.at(-1);
          if (last?.part === part) last.text += piece;
          else pending.push({ part, text: piece });
          suffix = candidate.slice(Math.max(0, candidate.length - query.length + 1));
        }
      }
      if (matched) visible += piece;
      if (newline >= 0) beginLine();
      start = end;
    }
    if (visible) show(part, visible);
  }

  function draw() {
    frame = 0;
    const oldTop = element.scrollTop;
    if (rebuild) {
      beginLine();
      element.replaceChildren();
      for (const part of parts) {
        part.node.replaceChildren();
        render(part, part.text);
      }
      rebuild = false;
    }
    copy.disabled = download.disabled = !element.firstChild;
    element.scrollTop = follow ? element.scrollHeight : oldTop;
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  return {
    reset,
    append(text, stderr) {
      text = clean[Number(stderr)](text);
      if (!text) return;
      const size = encoder.encode(text).length;
      let part = parts.at(-1);
      if (!part || part.stderr !== stderr || part.size + size > 16384) {
        part = { stderr, size: 0, text: '', node: span(stderr) };
        parts.push(part);
      }
      part.text += text;
      part.size += size;
      bytes += size;
      while (bytes > limit) {
        const removed = parts.shift();
        bytes -= removed.size;
        removed.node.remove();
        if (pending[0]?.part === removed) pending.shift();
      }
      if (!rebuild) render(part, text);
      schedule();
    },
    filter(value) {
      const next = value.toLowerCase();
      if (query === next) return;
      query = next;
      rebuild = true;
      schedule();
    },
    follow(value) {
      follow = value;
      if (follow) schedule();
    },
    copy() {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(element);
      selection.removeAllRanges();
      selection.addRange(range);
      try {
        return document.execCommand('copy');
      } finally {
        selection.removeAllRanges();
      }
    },
  };
}
