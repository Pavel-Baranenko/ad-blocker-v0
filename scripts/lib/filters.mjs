// Конвертер синтаксиса фильтров Adblock Plus / EasyList
// в правила chrome.declarativeNetRequest и косметические селекторы.

import { domainToASCII } from 'node:url';

// Приоритеты DNR-правил (больше — важнее).
// Пользовательское отключение сайта в background.js имеет приоритет 1000.
const PRIORITY = { block: 1, allow: 2, important: 3, allowAll: 4 };

const TYPE_MAP = {
  script: 'script',
  image: 'image',
  stylesheet: 'stylesheet',
  css: 'stylesheet',
  object: 'object',
  xmlhttprequest: 'xmlhttprequest',
  xhr: 'xmlhttprequest',
  subdocument: 'sub_frame',
  frame: 'sub_frame',
  ping: 'ping',
  media: 'media',
  font: 'font',
  websocket: 'websocket',
  webrtc: 'webrtc',
  other: 'other',
  document: 'main_frame',
  doc: 'main_frame',
};
const ALL_TYPES = [...new Set(Object.values(TYPE_MAP))];

// Опции, которые DNR выразить не может: такие фильтры пропускаем целиком.
const UNSUPPORTED = new Set([
  'rewrite', 'redirect', 'redirect-rule', 'csp', 'removeparam', 'header', 'sitekey',
  'permissions', 'badfilter', 'replace', 'genericblock', 'empty', 'mp4', 'inline-script',
  'inline-font', 'cname', 'urltransform', 'to', 'method', 'strict1p', 'strict3p',
]);
const COSMETIC_EXCEPTIONS = new Set(['elemhide', 'ehide', 'generichide', 'ghide', 'specifichide', 'shide']);

// Расширенный (процедурный) синтаксис, который браузер не поймёт как CSS.
const BAD_SELECTOR =
  /:-abp-|:has-text|:contains\(|:xpath|:matches-css|:upward|:remove\(|:style\(|:matches-attr|:matches-prop|:min-text-length|:watch-attr|:others\(|:matches-path|:if\(|:if-not|:nth-ancestor|:remove-attr|:remove-class|:shadow|[{}]|^\+js\(/;

const COSMETIC_RE = /^([^/*|@"!]*?)#(@?)([?$%]?)#(.+)$/;
const PURE_HOST_RE = /^\|\|([a-z0-9.-]+)\^?$/;

export function normDomain(raw) {
  const d = raw.trim().toLowerCase();
  if (!d || d.includes('*') || d.includes('/') || d.endsWith('.')) return null;
  const ascii = domainToASCII(d);
  if (!ascii || !/^[a-z0-9.-]+$/.test(ascii)) return null;
  return ascii;
}

function parseDomainList(str, sep) {
  const include = [];
  const exclude = [];
  for (const part of str.split(sep)) {
    const neg = part.startsWith('~');
    const d = normDomain(neg ? part.slice(1) : part);
    if (!d) continue;
    (neg ? exclude : include).push(d);
  }
  return { include, exclude };
}

// ---------- Косметические фильтры ----------

function addCosmetic(cos, domainsStr, isException, selector) {
  const sel = selector.trim();
  if (!sel || BAD_SELECTOR.test(sel)) return false;
  const { include, exclude } = parseDomainList(domainsStr, ',');
  // Если в списке доменов были только нераспознаваемые (например, example.*) — пропускаем.
  if (domainsStr && !include.length && !exclude.length) return false;

  if (isException) {
    if (!include.length) {
      cos.globalExceptions.add(sel);
      return true;
    }
    for (const d of include) {
      if (!cos.exceptions.has(d)) cos.exceptions.set(d, new Set());
      cos.exceptions.get(d).add(sel);
    }
    return true;
  }

  if (!include.length) {
    if (!exclude.length) {
      cos.generic.add(sel);
    } else {
      if (!cos.genericExcept.has(sel)) cos.genericExcept.set(sel, new Set());
      exclude.forEach((d) => cos.genericExcept.get(sel).add(d));
    }
    return true;
  }

  for (const d of include) {
    if (!cos.specific.has(d)) cos.specific.set(d, new Map());
    const excl = exclude.filter((x) => x.endsWith('.' + d));
    cos.specific.get(d).set(sel, excl);
  }
  return true;
}

// ---------- Сетевые фильтры ----------

function splitOptions(text) {
  // Регулярное выражение /.../$opts
  if (text.startsWith('/')) {
    const m = text.match(/^(\/.*\/)(?:\$([^/]*))?$/);
    if (m) return [m[1], m[2] ?? ''];
  }
  const idx = text.lastIndexOf('$');
  if (idx === -1) return [text, ''];
  const opts = text.slice(idx + 1);
  if (!/^~?[a-z0-9_-]+(=|,|$)/i.test(opts)) return [text, ''];
  return [text.slice(0, idx), opts];
}

function isRe2Safe(re) {
  // RE2 не поддерживает просмотр вперёд/назад и обратные ссылки.
  if (/\(\?[=!<]|\\[1-9]/.test(re)) return false;
  try {
    new RegExp(re);
    return true;
  } catch {
    return false;
  }
}

/**
 * Разбирает сетевой фильтр. Возвращает массив «черновиков» правил
 * ({ action, priority, condition, host? }) или null, если фильтр не поддерживается.
 */
function parseNetwork(line, cos) {
  let text = line;
  const exception = text.startsWith('@@');
  if (exception) text = text.slice(2);

  const [pattern, optStr] = splitOptions(text);
  const types = new Set();
  const notTypes = new Set();
  const cond = {};
  let important = false;
  let popup = false;
  let cosmeticOnly = [];

  if (optStr) {
    for (const rawOpt of optStr.split(',')) {
      const [nameRaw, ...rest] = rawOpt.split('=');
      const value = rest.join('=');
      const neg = nameRaw.startsWith('~');
      const name = (neg ? nameRaw.slice(1) : nameRaw).toLowerCase();

      if (TYPE_MAP[name]) {
        (neg ? notTypes : types).add(TYPE_MAP[name]);
      } else if (name === 'third-party' || name === '3p') {
        cond.domainType = neg ? 'firstParty' : 'thirdParty';
      } else if (name === 'first-party' || name === '1p') {
        cond.domainType = neg ? 'thirdParty' : 'firstParty';
      } else if (name === 'domain' || name === 'from') {
        const { include, exclude } = parseDomainList(value, '|');
        if (!include.length && !exclude.length) return null;
        if (include.length) cond.initiatorDomains = include;
        if (exclude.length) cond.excludedInitiatorDomains = exclude;
        // В списке были только entity-домены (site.*) вперемешку — включения потерялись.
        if (!include.length && value.split('|').some((p) => !p.startsWith('~'))) return null;
      } else if (name === 'match-case') {
        cond.isUrlFilterCaseSensitive = true;
      } else if (name === 'important') {
        important = true;
      } else if (name === 'popup') {
        popup = true;
      } else if (COSMETIC_EXCEPTIONS.has(name)) {
        cosmeticOnly.push(name);
      } else if (name === 'all') {
        ALL_TYPES.forEach((t) => types.add(t));
      } else if (UNSUPPORTED.has(name)) {
        return null;
      } else {
        return null; // неизвестная опция — безопаснее пропустить
      }
    }
  }

  // Исключения $elemhide / $generichide относятся к косметике.
  if (cosmeticOnly.length) {
    if (!exception) return null;
    const m = pattern.match(/^\|\|([a-z0-9.-]+)/i) || pattern.match(/^\|?https?:\/\/([a-z0-9.-]+)/i);
    const host = m && normDomain(m[1]);
    const hosts = host ? [host] : cond.initiatorDomains || [];
    for (const h of hosts) {
      for (const o of cosmeticOnly) {
        if (o === 'generichide' || o === 'ghide') cos.generichide.add(h);
        else if (o === 'elemhide' || o === 'ehide') cos.elemhide.add(h);
      }
    }
    if (!types.size) return [];
  }

  // Всплывающие окна DNR не блокирует.
  if (popup && !types.size) return null;

  // Условие по адресу
  let host = null;
  if (pattern.length > 1 && pattern.startsWith('/') && pattern.endsWith('/')) {
    const re = pattern.slice(1, -1);
    if (!isRe2Safe(re) || !/^[\x20-\x7e]+$/.test(re)) return null;
    cond.regexFilter = re;
  } else {
    let p = pattern;
    if (p.startsWith('||*')) p = p.slice(2);
    if (/[^\x20-\x7e]/.test(p)) return null;
    if (p && p !== '*') {
      const m = p.match(PURE_HOST_RE);
      if (m && normDomain(m[1])) host = m[1].toLowerCase();
      else cond.urlFilter = p;
    }
  }

  const drafts = [];
  const isDocException = exception && types.has('main_frame');

  if (isDocException) {
    // @@...$document — полностью разрешить страницу (и отключить на ней косметику).
    types.delete('main_frame');
    const c = { ...cond, resourceTypes: ['main_frame', 'sub_frame'] };
    drafts.push({ action: 'allowAllRequests', priority: PRIORITY.allowAll, condition: c, host });
    if (host) cos.elemhide.add(host);
    if (!types.size) return drafts;
  }

  // Типы ресурсов
  if (types.size) {
    for (const t of notTypes) types.delete(t);
    if (!types.size) return drafts.length ? drafts : null;
    cond.resourceTypes = [...types];
  } else if (notTypes.size) {
    notTypes.add('main_frame'); // по умолчанию документ не блокируется
    cond.excludedResourceTypes = [...notTypes];
  }

  // Не создаём правило, которое совпадает вообще со всем.
  if (!host && !cond.urlFilter && !cond.regexFilter && !cond.initiatorDomains && !cond.resourceTypes) {
    return drafts.length ? drafts : null;
  }

  drafts.push({
    action: exception ? 'allow' : 'block',
    priority: exception ? PRIORITY.allow : important ? PRIORITY.important : PRIORITY.block,
    condition: cond,
    host,
  });
  return drafts;
}

/**
 * Конвертирует текст списка. Сетевые фильтры превращаются в DNR-правила,
 * косметические накапливаются в объекте `cos`.
 */
export function convertList(text, cos) {
  const stats = { network: 0, skipped: 0, cosmetic: 0 };
  const plain = [];
  const groups = new Map(); // фильтры вида ||host^ с одинаковыми опциями -> requestDomains

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('!') || line.startsWith('[')) continue;

    const cm = line.match(COSMETIC_RE);
    if (cm) {
      const [, domains, at, ext, selector] = cm;
      if (ext) continue; // процедурные фильтры #?# и сниппеты #$# не поддерживаем
      if (addCosmetic(cos, domains, at === '@', selector)) stats.cosmetic++;
      continue;
    }

    stats.network++;
    const drafts = parseNetwork(line, cos);
    if (!drafts) {
      stats.skipped++;
      continue;
    }
    for (const d of drafts) {
      if (d.host) {
        const key = JSON.stringify([d.action, d.priority, d.condition]);
        if (!groups.has(key)) groups.set(key, { ...d, hosts: new Set() });
        groups.get(key).hosts.add(d.host);
      } else {
        plain.push(d);
      }
    }
  }

  const rules = [];
  let id = 1;
  const push = (d, extra = {}) => {
    const condition = { ...d.condition, ...extra };
    if ((condition.urlFilter || condition.regexFilter) && condition.isUrlFilterCaseSensitive === undefined) {
      condition.isUrlFilterCaseSensitive = false;
    }
    rules.push({ id: id++, priority: d.priority, action: { type: d.action }, condition });
  };

  const CHUNK = 1000;
  for (const g of groups.values()) {
    const hosts = [...g.hosts].sort();
    for (let i = 0; i < hosts.length; i += CHUNK) {
      push(g, { requestDomains: hosts.slice(i, i + CHUNK) });
    }
  }
  for (const d of plain) push(d);

  return { rules, stats };
}
