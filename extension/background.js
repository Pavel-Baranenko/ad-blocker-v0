// Фоновый service worker:
//  - хранит настройки (общий выключатель и список сайтов, где блокировка отключена);
//  - включает/выключает статические наборы правил EasyList;
//  - добавляет динамическое правило allowAllRequests для отключённых сайтов;
//  - вставляет CSS скрытия элементов (косметические фильтры);
//  - красит иконку: красная — на сайте работает блокировка, серая — нет.

const RULESET_IDS = ['easylist', 'cookies'];
const SITE_ALLOW_RULE_ID = 1;
const SITE_ALLOW_PRIORITY = 1000;
const SELECTORS_PER_RULE = 20;
const HIDE = '{display:none!important}';

const ICONS = {
  on: { 16: 'icons/on-16.png', 32: 'icons/on-32.png' },
  off: { 16: 'icons/off-16.png', 32: 'icons/off-32.png' },
};

// ---------- Настройки ----------

async function getSettings() {
  const { enabled = true, disabledSites = [] } = await chrome.storage.local.get(['enabled', 'disabledSites']);
  return { enabled, disabledSites };
}

/** Ключ сайта: имя хоста без «www.». null — для страниц, где расширение не работает. */
function siteFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname.replace(/^www\./, '').toLowerCase() || null;
  } catch {
    return null;
  }
}

/** Сайт отключён, если отключён он сам или его родительский домен. */
function isSiteDisabled(site, disabledSites) {
  return disabledSites.some((d) => site === d || site.endsWith('.' + d));
}

function isActiveFor(url, settings) {
  const site = siteFromUrl(url);
  return Boolean(site && settings.enabled && !isSiteDisabled(site, settings.disabledSites));
}

// ---------- Синхронизация правил ----------

async function syncRulesets(enabled) {
  const current = await chrome.declarativeNetRequest.getEnabledRulesets();
  await chrome.declarativeNetRequest.updateEnabledRulesets(
    enabled
      ? { enableRulesetIds: RULESET_IDS.filter((id) => !current.includes(id)) }
      : { disableRulesetIds: current },
  );
}

async function syncSiteAllowRule(disabledSites) {
  const addRules = disabledSites.length
    ? [
        {
          id: SITE_ALLOW_RULE_ID,
          priority: SITE_ALLOW_PRIORITY,
          action: { type: 'allowAllRequests' },
          condition: { requestDomains: disabledSites, resourceTypes: ['main_frame', 'sub_frame'] },
        },
      ]
    : [];
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [SITE_ALLOW_RULE_ID], addRules });
}

async function syncAll() {
  const settings = await getSettings();
  await Promise.all([syncRulesets(settings.enabled), syncSiteAllowRule(settings.disabledSites)]);
  await updateAllIcons(settings);
}

// ---------- Иконка ----------

async function updateIcon(tabId, url, settings) {
  const state = isActiveFor(url, settings) ? 'on' : 'off';
  try {
    await chrome.action.setIcon({ tabId, path: ICONS[state] });
    await chrome.action.setTitle({
      tabId,
      title: state === 'on' ? 'Ad Blocker — блокировка активна' : 'Ad Blocker — блокировка неактивна',
    });
  } catch {
    // вкладка могла закрыться
  }
}

async function updateAllIcons(settings) {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((t) => updateIcon(t.id, t.url, settings)));
}

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.url || info.status === 'loading') updateIcon(tabId, tab.url, await getSettings());
});
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    updateIcon(tabId, tab.url, await getSettings());
  } catch {}
});

// ---------- Косметические фильтры ----------

let dbPromise = null;
const cssCache = new Map();

function loadDb() {
  dbPromise ??= fetch(chrome.runtime.getURL('data/cosmetic.json'))
    .then((r) => r.json())
    .then((raw) => {
      const db = {
        generic: raw.generic,
        genericExcept: raw.genericExcept,
        specific: raw.specific,
        exceptions: raw.exceptions,
        generichide: new Set(raw.generichide),
        elemhide: new Set(raw.elemhide),
      };
      db.genericCss = toCss(db.generic);
      return db;
    });
  return dbPromise;
}

function toCss(selectors) {
  // Селекторы группируются: неподдерживаемый селектор отбросит только свою группу.
  let css = '';
  for (let i = 0; i < selectors.length; i += SELECTORS_PER_RULE) {
    css += selectors.slice(i, i + SELECTORS_PER_RULE).join(',') + HIDE + '\n';
  }
  return css;
}

/** example.co.uk -> [example.co.uk, co.uk, uk] */
function hostSuffixes(host) {
  const parts = host.split('.');
  return parts.map((_, i) => parts.slice(i).join('.'));
}

async function cssForHost(host) {
  if (cssCache.has(host)) return cssCache.get(host);
  const db = await loadDb();
  const suffixes = hostSuffixes(host);
  const has = (list) => suffixes.some((s) => list.includes(s));
  let css = '';

  if (!suffixes.some((s) => db.elemhide.has(s))) {
    const exceptions = new Set(suffixes.flatMap((s) => db.exceptions[s] || []));
    const selectors = [];

    if (!suffixes.some((s) => db.generichide.has(s))) {
      if (exceptions.size) selectors.push(...db.generic.filter((s) => !exceptions.has(s)));
      else css += db.genericCss;
      for (const [sel, excluded] of db.genericExcept) {
        if (!exceptions.has(sel) && !has(excluded)) selectors.push(sel);
      }
    }
    for (const s of suffixes) {
      for (const entry of db.specific[s] || []) {
        const [sel, excluded] = typeof entry === 'string' ? [entry, []] : entry;
        if (!exceptions.has(sel) && !has(excluded)) selectors.push(sel);
      }
    }
    css += toCss(selectors);
  }

  if (cssCache.size > 300) cssCache.delete(cssCache.keys().next().value);
  cssCache.set(host, css);
  return css;
}

async function injectCosmetic(sender) {
  const settings = await getSettings();
  const topUrl = sender.tab?.url || sender.url;
  if (!isActiveFor(topUrl, settings)) return;

  let host;
  try {
    host = new URL(sender.url).hostname.toLowerCase();
  } catch {
    return;
  }
  const css = await cssForHost(host);
  if (!css) return;

  const target = sender.documentId
    ? { tabId: sender.tab.id, documentIds: [sender.documentId] }
    : { tabId: sender.tab.id, frameIds: [sender.frameId] };
  await chrome.scripting.insertCSS({ target, css, origin: 'USER' }).catch(() => {});
}

// ---------- Сообщения ----------

const handlers = {
  async inject(msg, sender) {
    if (sender.tab) await injectCosmetic(sender);
  },

  async getState({ url }) {
    const settings = await getSettings();
    const site = siteFromUrl(url);
    return {
      enabled: settings.enabled,
      site,
      siteEnabled: site ? !isSiteDisabled(site, settings.disabledSites) : false,
    };
  },

  async setGlobal({ enabled }) {
    await chrome.storage.local.set({ enabled });
    await syncAll();
  },

  async setSite({ site, enabled }) {
    const { disabledSites } = await getSettings();
    // Включение убирает и сам сайт, и родительские домены, которые его отключали.
    const next = enabled
      ? disabledSites.filter((d) => !(site === d || site.endsWith('.' + d)))
      : [...new Set([...disabledSites, site])];
    await chrome.storage.local.set({ disabledSites: next });
    await syncAll();
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = handlers[msg?.type];
  if (!handler) return false;
  handler(msg, sender).then(sendResponse, (e) => sendResponse({ error: String(e) }));
  return true; // ответ асинхронный
});

chrome.runtime.onInstalled.addListener(syncAll);
chrome.runtime.onStartup.addListener(syncAll);
