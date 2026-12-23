// Сборка данных расширения:
//  1. скачивает EasyList и EasyList Cookie List;
//  2. конвертирует сетевые фильтры в статические правила declarativeNetRequest;
//  3. собирает косметические фильтры (скрытие элементов) в data/cosmetic.json;
//  4. рисует иконки (зелёная — активно, серая — неактивно).
//
// Запуск: npm run build          (скачать свежие списки)
//         npm run build -- --offline  (использовать уже скачанные в lists/)

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertList } from './lib/filters.mjs';
import { writeIcons } from './lib/icons.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = path.join(root, 'extension');
const listsDir = path.join(root, 'lists');

const LISTS = [
  { id: 'easylist', url: 'https://easylist.to/easylist/easylist.txt' },
  { id: 'cookies', url: 'https://secure.fanboy.co.nz/fanboy-cookiemonster.txt' },
];

const offline = process.argv.includes('--offline');

async function getList({ id, url }) {
  const file = path.join(listsDir, `${id}.txt`);
  if (offline && existsSync(file)) return readFile(file, 'utf8');
  process.stdout.write(`Скачиваю ${url} ... `);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const text = await res.text();
  await writeFile(file, text);
  console.log(`${text.split('\n').length} строк`);
  return text;
}

await mkdir(listsDir, { recursive: true });
await mkdir(path.join(ext, 'rules'), { recursive: true });
await mkdir(path.join(ext, 'data'), { recursive: true });

const cosmetic = {
  generic: new Set(),
  genericExcept: new Map(), // selector -> Set(excluded domains)
  specific: new Map(), // domain -> Map(selector -> excluded domains[])
  exceptions: new Map(), // domain -> Set(selector)
  globalExceptions: new Set(),
  generichide: new Set(),
  elemhide: new Set(),
};

for (const list of LISTS) {
  const text = await getList(list);
  const { rules, stats } = convertList(text, cosmetic);
  await writeFile(path.join(ext, 'rules', `${list.id}.json`), JSON.stringify(rules));
  console.log(
    `${list.id}: ${rules.length} DNR-правил (из ${stats.network} сетевых фильтров, ` +
      `пропущено ${stats.skipped}), ${stats.cosmetic} косметических фильтров`,
  );
}

// Косметика -> JSON для background.js
const out = {
  generic: [...cosmetic.generic].filter((s) => !cosmetic.globalExceptions.has(s)),
  genericExcept: [...cosmetic.genericExcept].map(([sel, d]) => [sel, [...d]]),
  specific: {},
  exceptions: {},
  generichide: [...cosmetic.generichide],
  elemhide: [...cosmetic.elemhide],
};
for (const [domain, sels] of cosmetic.specific) {
  out.specific[domain] = [...sels].map(([sel, excl]) => (excl.length ? [sel, excl] : sel));
}
for (const [domain, sels] of cosmetic.exceptions) out.exceptions[domain] = [...sels];

await writeFile(path.join(ext, 'data', 'cosmetic.json'), JSON.stringify(out));
console.log(
  `Косметика: ${out.generic.length} общих селекторов, ` +
    `${Object.keys(out.specific).length} доменов со своими селекторами`,
);

await writeIcons(path.join(ext, 'icons'));
console.log('Иконки готовы. Сборка завершена.');
