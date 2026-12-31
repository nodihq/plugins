export function refreshEachMinute(nodi, render) {
  let timer;

  function refresh() {
    clearTimeout(timer);
    render();
    // Refresh Today and overdue labels just after the minute changes.
    timer = setTimeout(refresh, 60000 - Date.now() % 60000 + 20);
  }

  nodi.window.subscribe(refresh);
  refresh();
}
