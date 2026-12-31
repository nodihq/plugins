import { nodi, problem } from './common.js';

// Page values outlive closed windows. Ask for a fresh answer before deciding
// that another window still controls this session.
export function playbackMemory(current) {
  nodi.page.subscribe(({ key, value }) => {
    const target = current();
    if (key === 'controller' && target && target.device === value?.device && target.session === value.session) {
      nodi.page.set(value.reply, true).catch(() => {});
    }
  });
  async function taken({ device, session }) {
    const reply = 'reply.' + nodi.window.id.slice(-48);
    await nodi.page.set(reply, null);
    await nodi.page.set('controller', { device, session, reply, time: Date.now() });
    await new Promise(resolve => setTimeout(resolve, 250));
    const yes = await nodi.page.get(reply);
    await nodi.page.set(reply, null);
    return yes;
  }

  async function recent() {
    const last = await nodi.call('recent', {}, { prompt: false });
    if (!last.device || !last.output || (last.session && await taken(last))) return null;
    return last;
  }

  function save(output, session, options) {
    const entry = { device: output.device, output: output.output, ...options };
    if (session) entry.session = session;
    nodi.call('remember', entry).catch(error => problem(error));
  }
  return { recent, save };
}
