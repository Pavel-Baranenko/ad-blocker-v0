const $ = (id) => document.getElementById(id);
const siteToggle = $('site-toggle');
const globalToggle = $('global-toggle');

let tab = null;
let state = null;

function send(msg) {
  return chrome.runtime.sendMessage(msg).then((res) => {
    if (res?.error) throw new Error(res.error);
    return res;
  });
}

function render() {
  const { enabled, site, siteEnabled } = state;
  const active = Boolean(site && enabled && siteEnabled);

  globalToggle.checked = enabled;
  globalToggle.disabled = false;

  siteToggle.checked = Boolean(site && siteEnabled);
  siteToggle.disabled = !site || !enabled;
  $('site-row').classList.toggle('disabled', siteToggle.disabled);
  $('site-name').textContent = site || 'Недоступно на этой странице';

  const status = $('status');
  status.classList.toggle('active', active);
  status.textContent = !enabled
    ? 'Защита выключена'
    : !site
      ? 'Страница не поддерживается'
      : siteEnabled
        ? 'Реклама на сайте блокируется'
        : 'На этом сайте блокировка отключена';
  $('logo').src = `../icons/${active ? 'on' : 'off'}-32.png`;
}

async function refresh() {
  state = await send({ type: 'getState', url: tab?.url ?? '' });
  render();
}

async function apply(msg) {
  siteToggle.disabled = globalToggle.disabled = true;
  try {
    await send(msg);
    // Правила применяются к новым загрузкам, поэтому перезагружаем страницу.
    if (tab?.id !== undefined && state.site) chrome.tabs.reload(tab.id);
  } finally {
    await refresh();
  }
}

siteToggle.addEventListener('change', () =>
  apply({ type: 'setSite', site: state.site, enabled: siteToggle.checked }),
);
globalToggle.addEventListener('change', () =>
  apply({ type: 'setGlobal', enabled: globalToggle.checked }),
);

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await refresh();
})();
