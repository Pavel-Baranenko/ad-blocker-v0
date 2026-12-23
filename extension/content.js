// Просит фоновый скрипт вставить CSS, скрывающий рекламу и плашки cookies в этом фрейме.
// Решение (включена ли защита на сайте) принимается в background.js.
chrome.runtime.sendMessage({ type: 'inject' }).catch(() => {});
