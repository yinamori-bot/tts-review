// Offline shell: same-origin app files only, network first. Audio and notes live in IndexedDB, not here.
// 通信の返事が来ないまま待ち続けると、ホーム画面から開いたときに真っ黒な画面のまま動かない（2027-01-01）。
// 待つのは LIMIT まで。来なければ控えで開く。控えで開いたページは、残りのファイルも控えから出す（新旧を混ぜない）。
// 控えは入れ替えのとき（install）にだけ、ひとそろいで作る。途中の通信では書きかえない（ここでも新旧を混ぜない）
const CACHE = 'ttsr-v55';
const ASSETS = ['./', 'index.html', 'style.css', 'js/app.js', 'js/db.js', 'manifest.webmanifest', 'icon.svg', 'icon.png'];
const LIMIT = 2500, LIMIT_PART = 8000;      // ページそのもの／ページが届いたあとの部品（ミリ秒）
const fromCache = new Set();                // 控えで開いたページ
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS.map(a => new Request(a, { cache: 'reload' }))))); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('ttsr-') && k !== CACHE).map(k => caches.delete(k))))); self.clients.claim(); });
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.protocol === 'blob:') return;
  e.respondWith(answer(e));
});
async function answer(e) {
  const page = e.request.mode === 'navigate';
  const saved = () => caches.open(CACHE).then(c => c.match(e.request, { ignoreSearch: true })).catch(() => null);
  if (!page && fromCache.has(e.clientId)) { const hit = await saved(); if (hit) return hit; }
  const net = fetch(e.request);
  const r = await Promise.race([net.catch(() => null), new Promise(ok => setTimeout(ok, page ? LIMIT : LIMIT_PART))]);
  if (r && (r.ok || r.type === 'opaqueredirect')) return r;
  const hit = await saved();
  if (!hit) return net;                     // 控えが無ければ、通信の返事を待つしかない
  if (page) fromCache.add(e.resultingClientId);
  return hit;
}
