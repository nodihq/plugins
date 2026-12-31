export const clamp = (value, max) => Math.max(0, Math.min(value, max));

export function link(element, address, jump) {
  if (jump) {
    element.tabIndex = 0;
    element.setAttribute('role', 'link');
    element.addEventListener('click', jump);
    element.addEventListener('keydown', event => {
      if (event.key === 'Enter') jump();
    });
  } else if (address && !/^\s*(?:javascript|data|vbscript):/i.test(address)) {
    element.title = address;
    element.setAttribute('aria-disabled', 'true');
  }
}

// Character positions refer to the same text used for search and rendering.
// Layout changes only affect the conversion between an offset and a rectangle.
export function textMap(root) {
  const nodes = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let text = '';
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.localName === 'br') text += ' ';
      continue;
    }
    if (!node.length) continue;
    nodes.push({ node, start: text.length });
    text += node.data;
  }

  function point(offset) {
    const item = nodes.findLast(item => item.start <= offset) ?? nodes[0];
    return [item.node, clamp(offset - item.start, item.node.length)];
  }
  function range(start, end) {
    const result = new Range();
    result.setStart(...point(start));
    result.setEnd(...point(end));
    return result;
  }
  function firstVisible(top) {
    const item = nodes.find(({ node }) => {
      if (!node.data.trim()) return false;
      const bounds = new Range();
      bounds.selectNodeContents(node);
      return bounds.getBoundingClientRect().bottom > top;
    });
    if (!item) return 0;
    let low = item.start, high = low + item.node.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (range(mid, mid + 1).getBoundingClientRect().bottom <= top) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  return { text, firstVisible, range, hasText: !!nodes.length };
}

export function reveal(view, map, target) {
  if (target.match && map.hasText) {
    const { start, end } = target.match;
    const range = map.range(start, end);
    CSS.highlights.set('found', new Highlight(range));
    const rect = range.getBoundingClientRect();
    const box = view.getBoundingClientRect();
    view.scrollBy(rect.left - box.left - view.clientWidth / 3, rect.top - box.top - view.clientHeight / 3);
  } else {
    view.scrollTop = target.bottom ? view.scrollHeight : (target.y || 0) * view.scrollHeight;
    view.scrollLeft = (target.x || 0) * view.scrollWidth;
  }
}

export function position(view) {
  return {
    x: clamp(view.scrollLeft / (view.scrollWidth || 1), 1),
    y: clamp(view.scrollTop / (view.scrollHeight || 1), 1),
  };
}
