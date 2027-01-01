import * as db from './db.js';

// ---------------------------------------------------------------- 小道具
const $ = id => document.getElementById(id);
const scroller = $('scroll');     // 送るのはこの枠だけ（ページそのものは動かない）
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = t => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = Math.floor(t % 60); return `${m}:${String(s).padStart(2, '0')}`; };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
let toastTimer;
function toast(msg, ms = 2600) {
  const el = $('toast'); el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.hidden = true, ms);
}

const STAGE = { new: '未送付', sent: 'Macの返事待ち', answered: '返事あり', done: '済み' };
const STAGE_RANK = { new: 4, answered: 3, sent: 2, done: 1 };

const settings = Object.assign({ delay: 1, theme: '', rate: 1, one: false }, db.load('settings', {}));
function saveSettings() { db.save('settings', settings); }
function applyTheme() { if (settings.theme) document.documentElement.dataset.theme = settings.theme; else delete document.documentElement.dataset.theme; }
applyTheme();

// ---------------------------------------------------------------- 状態
const audio = $('audio');
const altAudio = new Audio();
let ch = null;            // 開いている講
let issues = [];          // その講の指摘
let pastPats = [];        // ほかの講の抑揚の指摘（型の候補を出すため）
let alts = new Map();     // issueId -> [代案]
let audioURL = null;
let curIdx = -1;
let unitEls = [];
let manualScrollAt = 0;
let seg = null;           // { start, end, then } 範囲再生
let filter = 'open';
let altURLs = new Map();

// ---------------------------------------------------------------- 一覧
// 講を選ぶ一覧は新しい順（2027-01-02）。同じ本の中は番号の大きい講から（下調べも番号の所に入れる）。本どうしは、音を作った日がいちばん新しい本から。
// 取り込んだ日では並べない（前の講を直して入れ直すと、先頭に来てしまう）。グラフは番号の順のまま（色が並び順で決まるため）
function newestFirst(list) {
  const key = c => { const m = /^(.*?)(\d+)\D*$/.exec(c.id.replace('_下調べ', '')); return { book: m ? m[1] : c.id, n: m ? +m[2] : 0 }; };
  const born = c => c.firstBuilt || (c.importedAt || '').slice(0, 10), last = {};
  const l = list.map(c => ({ c, ...key(c) }));
  for (const x of l) if (born(x.c) > (last[x.book] || '')) last[x.book] = born(x.c);
  return l.sort((a, b) => (last[b.book] || '').localeCompare(last[a.book] || '') || a.book.localeCompare(b.book, 'ja') || b.n - a.n || a.c.id.localeCompare(b.c.id, 'ja')).map(x => x.c);
}
async function renderHome() {
  const list = (await db.all('chapters')).sort((a, b) => a.id.localeCompare(b.id, 'ja'));
  const allIssues = await db.all('issues');
  const box = $('chapters');
  if (!list.length) {
    box.innerHTML = '<p class="muted card">まだ講がありません。上の「ファイルを選ぶ」から取り込んでください。</p>';
  } else {
    box.innerHTML = newestFirst(list).map(c => {
      const mine = allIssues.filter(i => i.chapter === c.id);
      const n = k => mine.filter(i => i.stage === k).length;
      const pos = db.load('pos:' + c.id, 0);
      const pct = c.duration ? Math.min(100, pos / c.duration * 100) : 0;
      const b = [];
      if (c.passed) b.push('<span class="badge b-pass">合格</span>');
      if (n('new')) b.push(`<span class="badge b-new">未送付 ${n('new')}</span>`);
      if (n('answered')) b.push(`<span class="badge b-ans">返事あり ${n('answered')}</span>`);
      if (n('sent')) b.push(`<span class="badge b-sent">返事待ち ${n('sent')}</span>`);
      if (n('done')) b.push(`<span class="badge b-done">済み ${n('done')}</span>`);
      return `<button class="chap" data-id="${esc(c.id)}">
        <b>${esc(c.title)}</b>
        <div class="meta">${esc(c.heading || '')}</div>
        <div class="meta">${fmt(c.duration)}・${c.units.length}文${c.hasAudio ? '' : '・<span style="color:var(--flag)">音がまだありません</span>'}</div>
        <div class="badges">${b.join('')}</div>
        <div class="bar"><i style="width:${pct}%"></i></div>
      </button>`;
    }).join('');
  }
  box.querySelectorAll('.chap').forEach(el => el.onclick = () => openChapter(el.dataset.id));
  renderProgress(list, allIssues);
  try {
    const e = await navigator.storage?.estimate?.();
    if (e) $('storage-info').textContent = `保存している量: ${(e.usage / 1048576).toFixed(0)} MB`;
  } catch {}
}

// ---------------------------------------------------------------- 進み具合のグラフ
// 済みになった日: 案に決めた日（decision.at）／Mac が「反映済み」と返した日（返事の作成時刻）／それ以外は最後に変えた日
function doneAt(i) {
  if (i.stage !== 'done') return null;
  if (i.resolution?.startsWith('adopt:') && i.decision?.at) return i.decision.at;
  const rs = i.replies || [];
  const last = st => rs.filter(r => r.status === st && r.at).map(r => r.at).sort().at(-1);
  return (i.resolution === 'fixed' && (last('fixed') || last('group'))) || i.updated || i.created;
}
const dayKey = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const chapLabel = c => (c.heading || '').split(/\s/)[0] || c.title;
let pgData = null;

function renderProgress(list, allIssues) {
  const card = $('progress');
  if (!card) return;          // 古い index.html が残っている間（更新の途中）は描かない
  const rows = list.map((c, idx) => {
    const mine = allIssues.filter(i => i.chapter === c.id);
    const done = mine.filter(i => i.stage === 'done').length;
    return { c, idx, label: chapLabel(c), done, open: mine.length - done };
  }).filter(r => r.done + r.open);
  card.hidden = !rows.length;
  if (!rows.length) { pgData = null; return; }
  // 日ごと: 最初の指摘の日から今日まで。講ごとの済みの累積と、全講のその日の済みの数
  const its = allIssues.filter(i => list.some(c => c.id === i.chapter) && i.created);
  const created = its.map(i => dayKey(i.created)).sort();
  // 線の起点: 講の音を最初に作った日（Mac が firstBuilt で渡す）。無ければその講の最初の指摘の日
  const startOf = c => c.firstBuilt ? dayKey(c.firstBuilt + 'T12:00:00') : its.filter(i => i.chapter === c.id).map(i => dayKey(i.created)).sort()[0];
  const first = [created[0], ...list.map(c => c.firstBuilt && startOf(c))].filter(Boolean).sort()[0];
  const days = [];
  for (let d = new Date(first + 'T12:00:00'), end = dayKey(Date.now()); dayKey(d) <= end; d.setDate(d.getDate() + 1)) days.push(dayKey(d));
  // 色は講の並び順で固定（講が増えても前の講の色は変わらない）。9講目からは灰色
  const colorOf = idx => idx < 8 ? `var(--cat-${idx + 1})` : 'var(--muted)';
  const doneDays = c => its.filter(i => i.chapter === c.id).map(doneAt).filter(Boolean).map(dayKey);
  // 最初に「この講は合格」を出した日。合格の日を持たない講（記録を始める前に合格にした講）は、最後に済みになった日とみなす
  const passOf = (c, ds) => {
    const p = c.firstPassedAt ? dayKey(c.firstPassedAt) : !c.passed ? null : c.passedAt ? dayKey(c.passedAt) : ds.slice().sort().at(-1);
    return p && startOf(c) && p < startOf(c) ? startOf(c) : p;
  };
  // 済みの累積の線は、最初の合格の日で止める（2026-12-17。合格のあとの済みは、上の棒と下の「その日に済み」に入る）
  const lines = list.map((c, idx) => {
    const ds = doneDays(c);
    return { label: chapLabel(c), color: colorOf(idx), ds, start: startOf(c), pass: passOf(c, ds), guess: c.passed && !c.firstPassedAt && !c.passedAt };
  }).filter(l => l.ds.length);
  const allDone = lines.flatMap(l => l.ds);
  const series = days.map(k => ({ k, v: lines.map(l => k < l.start || (l.pass && k > l.pass) ? null : l.ds.filter(x => x <= k).length), day: allDone.filter(x => x === k).length }));
  // 1週間平均: その日までの 7 日の平均（済みが無かった日は 0 として数える）。7 日そろうまでは出さない
  series.forEach((s, i) => { s.avg = i < 6 ? null : series.slice(i - 6, i + 1).reduce((a, x) => a + x.day, 0) / 7; });
  lines.forEach((l, j) => {
    l.first = series.findIndex(s => s.v[j] != null); l.last = series.findLastIndex(s => s.v[j] != null);
    l.passIdx = l.pass ? series.findIndex(s => s.k >= l.pass && s.v[j] != null) : -1;   // 合格の点（無ければ -1）
  });
  // 講ごとの、最初の合格まで: 日数（音を最初に作った日から合格の日まで、両端を含む）・指摘の数・済みの速さ（件/日）。
  // まだ合格していない講は今日まで（途中）
  const today = dayKey(Date.now());
  const span = (a, b) => Math.round((new Date(b + 'T12:00:00') - new Date(a + 'T12:00:00')) / 864e5) + 1;
  const passes = rows.map(r => {
    const c = r.c, ds = doneDays(c), pass = passOf(c, ds), end = pass || today, start = startOf(c) || end;
    const nDays = Math.max(1, span(start, end));
    const issues = its.filter(i => i.chapter === c.id && dayKey(i.created) <= end).length;
    const done = ds.filter(d => d <= end).length;
    return { label: r.label, color: colorOf(r.idx), start, pass, days: nDays, issues, done, rate: done / nDays, guess: c.passed && !c.firstPassedAt && !c.passedAt };
  });
  pgData = { rows, lines, series, passes };
  drawBars(); drawLine(); drawPass(); drawDay(); drawTable();
}

const tip = (html, x, y) => {
  const t = $('pg-tip'), card = $('progress');
  if (html == null) { t.hidden = true; return; }
  t.innerHTML = html; t.hidden = false;
  const w = t.offsetWidth, cw = card.clientWidth;
  t.style.left = Math.max(4, Math.min(cw - w - 4, x - w / 2)) + 'px';
  t.style.top = Math.max(4, y - t.offsetHeight - 10) + 'px';
};
const tipRow = (cls, name, n) => `<div><i class="${cls}"></i>${name} <b>${n}</b> 件</div>`;

function drawBars() {
  const { rows } = pgData;
  const max = Math.max(...rows.map(r => r.done + r.open));
  $('pg-bars').innerHTML = rows.map((r, n) => {
    const w = v => (v / max * 100).toFixed(2) + '%';
    const seg = [r.done ? `<i class="s-done" style="width:${w(r.done)}"></i>` : '', r.open ? `<i class="s-open" style="width:${w(r.open)}"></i>` : ''].join('');
    return `<div class="pg-row" data-n="${n}">
      <div class="pg-head"><span>${esc(r.label)}</span><span class="muted">済み ${r.done}・対応中 ${r.open}</span></div>
      <div class="pg-track">${seg}</div></div>`;
  }).join('');
  $('pg-bars').querySelectorAll('.pg-row').forEach(el => {
    const show = e => {
      const r = rows[+el.dataset.n], cb = $('progress').getBoundingClientRect(), tb = el.querySelector('.pg-track').getBoundingClientRect();
      tip(`<b>${esc(r.label)}</b>${tipRow('sw sw-done', '済み', r.done)}${tipRow('sw sw-open', '対応中', r.open)}`, (e.clientX ?? tb.left + tb.width / 2) - cb.left, tb.top - cb.top);
    };
    el.onpointerenter = el.onpointerdown = show; el.onpointerleave = () => tip(null);
  });
}

// 軸の目盛り（0 から top まで、4 本くらい）
const niceTop = ymax => {
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000].find(s => ymax / s <= 4) || Math.ceil(ymax / 4);
  return { step, top: Math.ceil(ymax / step) * step };
};
const dayLabels = (series, x, H, pw) => {
  const n = series.length, every = Math.max(1, Math.ceil(n / Math.floor(pw / 44)));
  return series.map((s, i) => { if ((n - 1 - i) % every) return ''; const [, m, d] = s.k.split('-'); return `<text x="${x(i)}" y="${H - 6}" text-anchor="middle">${+m}/${+d}</text>`; }).join('');
};
const gridY = (top, step, y, L, pw) => { let g = ''; for (let v = 0; v <= top; v += step) g += `<line class="grid" x1="${L}" x2="${L + pw}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`; return g; };
const mdLabel = k => { const [, m, d] = k.split('-'); return `${+m}月${+d}日`; };

function drawLine() {
  const box = $('pg-line'), { series, lines } = pgData;
  const n = series.length;
  $('pg-line-legend').innerHTML = lines.map(l => `<span><i class="ln" style="border-color:${l.color}"></i>${esc(l.label)}</span>`).join('');
  const direct = lines.length <= 4;          // 4 講までは右端に名札、それより多いときは凡例だけ
  // 線は最初の合格の日で止め、その点に「合格 件数」。今日はじめて合格した講は右端に出すので、名札を出さないとき（5 講から）もその分の余白をとる
  const passToday = l => l.passIdx >= 0 && l.passIdx === n - 1;
  const { step, top } = niceTop(Math.max(1, ...series.flatMap(s => s.v.filter(v => v != null))));
  // 「合格 件数」は点の上に出す。上の端に近い点があるときは、上の余白を広げてその場所をあける
  const highPass = lines.some((l, j) => l.passIdx >= 0 && series[l.passIdx].v[j] / top > 0.85);
  const W = Math.max(260, box.clientWidth || 320), H = highPass ? 204 : 190;
  const L = 34, R = direct ? 92 : lines.some(passToday) ? 64 : 16, T = highPass ? 26 : 12, B = 24, pw = W - L - R, ph = H - T - B;
  const x = i => L + (n === 1 ? pw / 2 : i * pw / (n - 1));
  const y = v => T + ph - v / top * ph;
  let g = gridY(top, step, y, L, pw) + dayLabels(series, x, H, pw);
  const dot = (i, v, c) => `<circle cx="${x(i)}" cy="${y(v)}" r="4" fill="${c}" stroke="var(--surface)" stroke-width="2"/>`;
  const path = ps => ps.map(([i, v], k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
  lines.forEach((l, j) => {
    const pts = series.map((s, i) => [i, s.v[j]]).filter(([, v]) => v != null);   // 起点から最初の合格の日（合格前なら今日）まで
    const p = l.passIdx;
    g += `<path d="${path(pts)}" fill="none" stroke="${l.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    if (n <= 40) g += pts.map(([i, v]) => dot(i, v, l.color)).join('');
    else if (p >= 0) g += dot(p, series[p].v[j], l.color);
    if (p >= 0 && !passToday(l)) {   // 最初の合格の点の上に「合格 件数」。左右の端では内側へ寄せる
      const ex = x(p), ey = y(series[p].v[j]), t = `合格 ${series[p].v[j]}`;
      const half = [...t].reduce((a, c) => a + (c > '\u2000' ? 12 : 7), 0) / 2;   // 12px の字: 漢字 12、数字と空白 7 くらい
      const anchor = ex - half < 4 ? 'start' : ex + half > W - 4 ? 'end' : 'middle';
      g += `<text class="lbl" x="${anchor === 'start' ? ex - 6 : anchor === 'end' ? ex + 6 : ex}" y="${ey - 9}" text-anchor="${anchor}">${t}</text>`;
    }
  });
  // 右端の札: 名札（4 講まで）は「講 件数」、今日はじめて合格した講は「合格 件数」。重なるときは間をあける
  const tags = lines.map((l, j) => {
    if (l.last !== n - 1) return null;
    const v = series[n - 1].v[j];
    if (passToday(l)) return { t: `合格 ${v}`, y: y(v) };
    return direct && { t: `${l.label} ${v}`, y: y(v) };
  }).filter(Boolean).sort((a, b) => a.y - b.y);
  for (let i = 1; i < tags.length; i++) if (tags[i].y - tags[i - 1].y < 15) tags[i].y = tags[i - 1].y + 15;
  g += tags.map(t => `<text class="lbl" x="${x(n - 1) + 8}" y="${t.y + 4}">${esc(t.t)}</text>`).join('');
  g += `<line class="cross" id="pg-cross" x1="0" x2="0" y1="${T}" y2="${T + ph}" visibility="hidden"/>`
     + `<rect x="${L - 10}" y="0" width="${pw + 20}" height="${H}" fill="transparent" id="pg-hit"/>`;
  const last = series[n - 1];
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="済みの累積: ${lines.map((l, j) => `${esc(l.label)} ${series[l.last].v[j]} 件${l.passIdx >= 0 ? `（${mdLabel(series[l.passIdx].k)}に合格）` : ''}`).join('、')}">${g}</svg>`;
  const svg = box.querySelector('svg'), cross = $('pg-cross');
  const move = e => {
    const sb = svg.getBoundingClientRect(), cb = $('progress').getBoundingClientRect();
    const px = (e.clientX - sb.left) * W / sb.width;
    const i = Math.max(0, Math.min(n - 1, Math.round(n === 1 ? 0 : (px - L) / pw * (n - 1))));
    const s = series[i];
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
    tip(`<b>${mdLabel(s.k)}</b>${lines.map((l, j) => s.v[j] == null ? '' : `<div><i class="ln" style="border-color:${l.color}"></i>${esc(l.label)} <b>${s.v[j]}</b> 件${i === l.passIdx ? '・合格' : ''}</div>`).join('')}`,
      sb.left - cb.left + x(i) * sb.width / W, sb.top - cb.top + y(Math.max(0, ...s.v.filter(v => v != null))) * sb.height / H);
  };
  const hit = $('pg-hit');
  hit.onpointermove = hit.onpointerdown = move;
  hit.onpointerleave = () => { cross.setAttribute('visibility', 'hidden'); tip(null); };
}

// 講ごとの最初の合格まで: 日数・指摘・済み/日 を、講を行にして横の棒で並べる（3 つは単位が違うので、列ごとに長さをそろえる）。
// 棒の色は済みの累積の線と同じ講の色。まだ合格していない講は今日までの数で、棒を薄くする
const rateTxt = v => v.toFixed(1);
function drawPass() {
  const box = $('pg-pass');
  if (!box) return;          // 古い index.html が残っている間（更新の途中）は描かない
  const ps = pgData.passes;
  const cols = [['days', '日数', v => `${v}日`], ['issues', '指摘', v => `${v}`], ['rate', '済み/日', rateTxt]];
  const max = Object.fromEntries(cols.map(([k]) => [k, Math.max(...ps.map(p => p[k])) || 1]));
  const head = `<div class="pp-row pp-head"><span></span>${cols.map(([, h]) => `<span>${h}</span>`).join('')}</div>`;
  box.innerHTML = head + ps.map((p, n) => `<div class="pp-row${p.pass ? '' : ' pending'}" data-n="${n}">
      <span class="pp-l">${esc(p.label)}${p.pass ? '' : '<small>合格前</small>'}</span>
      ${cols.map(([k, , f]) => `<span class="pp-c"><i style="flex-basis:calc((100% - 40px) * ${(p[k] / max[k]).toFixed(4)});background-color:${p.color}"></i><b>${f(p[k])}</b></span>`).join('')}
    </div>`).join('');
  box.setAttribute('aria-label', '最初の合格まで: ' + ps.map(p => `${p.label}${p.pass ? ' ' : '（合格前、今日まで）'}${p.days}日・指摘 ${p.issues} 件・1日に ${rateTxt(p.rate)} 件済み`).join('、'));
  box.querySelectorAll('.pp-row[data-n]').forEach(el => {
    const show = e => {
      const p = ps[+el.dataset.n], cb = $('progress').getBoundingClientRect(), rb = el.getBoundingClientRect();
      const when = p.pass ? `${mdLabel(p.start)}〜${mdLabel(p.pass)}に合格（${p.days}日）${p.guess ? '<div class="muted small">合格の日は、最後に済みになった日とみなしました</div>' : ''}`
        : `${mdLabel(p.start)}から今日まで（${p.days}日・まだ合格していない）`;
      tip(`<b>${esc(p.label)}</b><div>${when}</div><div>指摘 <b>${p.issues}</b> 件</div><div>済み <b>${p.done}</b> 件 ÷ ${p.days}日 ＝ <b>${rateTxt(p.rate)}</b> 件/日</div>`,
        (e.clientX ?? rb.left + rb.width / 2) - cb.left, rb.top - cb.top);
    };
    el.onpointerenter = el.onpointerdown = show; el.onpointerleave = () => tip(null);
  });
}

function drawDay() {
  const box = $('pg-day'), { series } = pgData;
  const avgs = series.map((s, i) => [i, s.avg]).filter(([, v]) => v != null);
  const lg = $('pg-day-legend');
  if (lg) lg.innerHTML = avgs.length ? '<span><i class="sw sw-done"></i>その日の数</span><span><i class="ln ln-avg"></i>1週間平均（その日までの7日）</span>' : '';
  const W = Math.max(260, box.clientWidth || 320), H = 150;
  const L = 34, R = avgs.length ? 38 : 16, T = 12, B = 24, pw = W - L - R, ph = H - T - B;
  const { step, top } = niceTop(Math.max(1, ...series.map(s => s.day)));
  const n = series.length, slot = pw / n, bw = Math.max(2, Math.min(28, slot - 2));
  const x = i => L + slot * (i + 0.5);
  const y = v => T + ph - v / top * ph;
  let g = gridY(top, step, y, L, pw) + dayLabels(series, x, H, pw);
  // 棒は根元が四角、先だけ 4px の角丸
  series.forEach((s, i) => {
    if (!s.day) return;
    const h = ph - (y(s.day) - T), r = Math.min(4, bw / 2, h), x0 = x(i) - bw / 2, y0 = y(s.day), yb = T + ph;
    g += `<path d="M${x0},${yb}V${y0 + r}Q${x0},${y0} ${x0 + r},${y0}H${x0 + bw - r}Q${x0 + bw},${y0} ${x0 + bw},${y0 + r}V${yb}Z" fill="var(--viz-done)"/>`;
  });
  // 1週間平均の線。棒の上を通るので、地の色でふちどって見分けられるようにする。右端に今日の値
  if (avgs.length) {
    const d = avgs.map(([i, v], k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(''), [li, lv] = avgs.at(-1);
    g += `<path d="${d}" class="avg-halo"/><path d="${d}" class="avg"/>`
       + `<circle cx="${x(li)}" cy="${y(lv)}" r="4" fill="var(--text)" stroke="var(--surface)" stroke-width="2"/>`
       + `<text class="lbl" x="${x(li) + 9}" y="${y(lv) + 4}">${lv.toFixed(1)}</text>`;
  }
  g += `<rect x="${L}" y="${T}" width="0" height="${ph}" fill="var(--text)" opacity=".06" id="pg-dayhl"/>`
     + `<rect x="${L}" y="0" width="${pw}" height="${H}" fill="transparent" id="pg-dayhit"/>`;
  const sum = series.reduce((a, s) => a + s.day, 0);
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="その日に済みになった数（すべての講、合わせて ${sum} 件${avgs.length ? `、いまの1週間平均は 1日 ${avgs.at(-1)[1].toFixed(1)} 件` : ''}）">${g}</svg>`;
  const svg = box.querySelector('svg'), hl = $('pg-dayhl');
  const move = e => {
    const sb = svg.getBoundingClientRect(), cb = $('progress').getBoundingClientRect();
    const i = Math.max(0, Math.min(n - 1, Math.floor(((e.clientX - sb.left) * W / sb.width - L) / slot)));
    const s = series[i];
    hl.setAttribute('x', L + slot * i); hl.setAttribute('width', slot);
    tip(`<b>${mdLabel(s.k)}</b><div><i class="sw sw-done"></i>済みになった <b>${s.day}</b> 件</div>${s.avg == null ? '' : `<div><i class="ln ln-avg"></i>1週間平均 <b>${s.avg.toFixed(1)}</b> 件/日</div>`}`,
      sb.left - cb.left + x(i) * sb.width / W, sb.top - cb.top + y(Math.max(s.day, s.avg ?? 0)) * sb.height / H);
  };
  const hit = $('pg-dayhit');
  hit.onpointermove = hit.onpointerdown = move;
  hit.onpointerleave = () => { hl.setAttribute('width', 0); tip(null); };
}

function drawTable() {
  const { rows, series, lines } = pgData;
  const { passes } = pgData, md = k => { const [, m, d] = k.split('-'); return `${+m}/${+d}`; };
  $('pg-table').innerHTML = `<table><tr><th>講</th><th>済み</th><th>対応中</th></tr>${rows.map(r => `<tr><td>${esc(r.label)}</td><td>${r.done}</td><td>${r.open}</td></tr>`).join('')}</table>`
    + `<table><tr><th>講</th><th>合格の日</th><th>日数</th><th>指摘</th><th>済み</th><th>済み/日</th></tr>${passes.map(p => `<tr><td>${esc(p.label)}</td><td>${p.pass ? md(p.pass) + (p.guess ? '?' : '') : '合格前'}</td><td>${p.days}</td><td>${p.issues}</td><td>${p.done}</td><td>${rateTxt(p.rate)}</td></tr>`).join('')}</table>`
    + `<table><tr><th>日</th>${lines.map(l => `<th>${esc(l.label)}</th>`).join('')}<th>その日の済み</th><th>1週間平均</th></tr>${series.map(s => { const [, m, d] = s.k.split('-'); return `<tr><td>${+m}/${+d}</td>${s.v.map(v => `<td>${v ?? ''}</td>`).join('')}<td>${s.day}</td><td>${s.avg == null ? '' : s.avg.toFixed(1)}</td></tr>`; }).join('')}</table>`;
}
let pgResize;
window.addEventListener('resize', () => { clearTimeout(pgResize); pgResize = setTimeout(() => { if (pgData && !$('v-home').hidden) { drawLine(); drawDay(); } }, 150); });

$('set-delay').value = String(settings.delay);
$('set-theme').value = settings.theme;
$('set-delay').onchange = e => { settings.delay = +e.target.value; saveSettings(); };
$('set-theme').onchange = e => { settings.theme = e.target.value; saveSettings(); applyTheme(); };

// ---------------------------------------------------------------- 取り込み
$('import').onchange = async e => {
  const files = [...e.target.files]; e.target.value = '';
  if (!files.length) return;
  db.persist();
  const msgs = [];
  const jsons = [], audios = [];
  for (const f of files) {
    if (/\.json$/i.test(f.name) || f.type === 'application/json') jsons.push(f); else audios.push(f);
  }
  const parsed = [];
  for (const f of jsons) {
    try { parsed.push({ f, d: JSON.parse(await f.text()) }); }
    catch { msgs.push(`${f.name}: 読めませんでした`); }
  }
  // 講の情報 → 音 → 返事 の順に入れる（講と下調べを一緒に選んだときは、下調べを先に）
  const chaps = parsed.filter(p => p.d.format === 'tts-review/chapter').sort((a, b) => !!lectureOf(b.d.id) - !!lectureOf(a.d.id));
  for (const { f, d } of chaps) msgs.push(await importChapter(d));
  for (const f of audios) msgs.push(await importAudio(f));
  for (const { f, d } of parsed.filter(p => p.d.format === 'tts-review/reply')) msgs.push(await importReply(d));
  for (const { f, d } of parsed.filter(p => !['tts-review/chapter', 'tts-review/reply'].includes(p.d.format)))
    msgs.push(`${f.name}: このアプリのファイルではありません`);
  msgs.push(...await tidyPre(true));
  toast(msgs.filter(Boolean).join('\n'), 5000);
  if (ch) await openChapter(ch.id, true); else renderHome();
};

// 下調べ（講を渡す前に、初めての語だけを聞いてもらう小さな講。id は「…_下調べ_第07講」）は、その講の音が
// あとから届いたら用済みなので、一覧から消す。まだ Mac に渡していない指摘が残っていれば消さない（2026-12-26）
const lectureOf = id => { const m = /^(.+)_下調べ(_第\d+(?:講|章))$/.exec(id); return m ? m[1] + m[2] : ''; };
async function tidyPre(imported = false) {
  const list = await db.all('chapters'), said = [];
  for (const p of list) {
    const c = list.find(c => c.id === lectureOf(p.id));
    if (!c || !c.hasAudio || c.importedAt < p.importedAt) continue;
    const n = (await db.byIndex('issues', 'chapter', p.id)).filter(i => i.unsent).length;
    if (n) { if (imported) said.push(`${chapLabel(c)}の下調べ: Macに渡していない指摘が ${n} 件あるので残しました`); continue; }
    await wipe(p.id);
    said.push(`${chapLabel(c)}の下調べ: 講が届いたので一覧から消しました`);
  }
  return said;
}

// 講をこの端末から消す（講そのものは最後に消す。途中で切れても、次に続きから消せる）
async function wipe(id) {
  for (const i of await db.byIndex('issues', 'chapter', id)) {
    for (const a of await db.byIndex('alts', 'issue', i.id)) await db.del('alts', a.id);
    await db.del('issues', i.id);
  }
  await db.del('audio', id); await db.del('chapters', id);
  db.save('pos:' + id, 0);
}

async function importChapter(d) {
  const old = await db.get('chapters', d.id);
  const c = {
    id: d.id, title: d.title, heading: d.heading, album: d.album, artist: d.artist, folder: d.folder || '',
    audioId: d.audioId, audioFile: d.audioFile, audioSize: d.audioSize, duration: d.duration,
    units: d.units, importedAt: new Date().toISOString(),
    hasAudio: false, passed: old?.passed || false, ...(old?.passedAt ? { passedAt: old.passedAt } : {}), ...(old?.firstPassedAt ? { firstPassedAt: old.firstPassedAt } : {}), ...(d.firstBuilt || old?.firstBuilt ? { firstBuilt: d.firstBuilt || old.firstBuilt } : {}), prevAudioId: null,
  };
  if (old && old.audioId === d.audioId) { c.hasAudio = old.hasAudio; c.prevAudioId = old.prevAudioId; }
  else if (old) {
    c.prevAudioId = old.audioId;
    // 文の並びが変わっても、前の指摘が同じ文を指すように付け直す
    for (const i of await db.byIndex('issues', 'chapter', d.id)) {
      if (d.units[i.unit]?.display === i.unitText) continue;
      let best = -1, dist = 1e9;
      d.units.forEach((u, k) => { if (u.display === i.unitText && Math.abs(k - i.unit) < dist) { best = k; dist = Math.abs(k - i.unit); } });
      if (best >= 0) { i.unit = best; await db.put('issues', i); }
    }
  }
  await db.put('chapters', c);
  return old && old.audioId !== d.audioId ? `${d.title}: 新しい版の情報を入れました` : `${d.title}: 文 ${d.units.length} 個`;
}

async function importAudio(f) {
  const list = await db.all('chapters');
  const c = list.find(c => c.audioFile === f.name) || list.find(c => c.audioFile.normalize('NFC') === f.name.normalize('NFC'));
  if (!c) return `${f.name}: 合う講の .json が見つかりません（.json も一緒に選んでください）`;
  if (c.audioSize && f.size !== c.audioSize) return `${f.name}: .json と版が違います（大きさが合わない）。新しい .json も選んでください`;
  await db.put('audio', { id: c.id, blob: f, audioId: c.audioId });
  c.hasAudio = true; await db.put('chapters', c);
  return `${c.title}: 音を入れました（${(f.size / 1048576).toFixed(1)} MB）`;
}

async function importReply(d) {
  let n = 0, na = 0;
  // 講の日付を Mac から直す: 合格の日（passedAt、いま合格の講だけ。最初の合格の日も同じ日になる）、
  // 最初の合格の日（firstPassedAt、合格を外した講にも入る）、音を最初に作った日（firstBuilt、YYYY-MM-DD）
  if ((d.passedAt || d.firstPassedAt || d.firstBuilt) && d.chapter) {
    const c = await db.get('chapters', d.chapter);
    if (!c) return `${d.chapter}: この講はまだ入っていません`;
    const said = [], md = t => { const dt = new Date(t); return `${dt.getMonth() + 1}月${dt.getDate()}日`; };
    if (d.passedAt) {
      if (c.passed) { c.passedAt = c.firstPassedAt = d.passedAt; said.push(`合格の日を ${md(d.passedAt)}`); }
      else said.push('（まだ合格になっていないので、合格の日は入れませんでした）');
    }
    if (d.firstPassedAt) { c.firstPassedAt = d.firstPassedAt; said.push(`最初の合格の日を ${md(d.firstPassedAt)}`); }
    if (d.firstBuilt) { c.firstBuilt = d.firstBuilt; said.push(`音を最初に作った日を ${md(d.firstBuilt + 'T12:00:00')}`); }
    await db.put('chapters', c);
    if (!(d.items || []).length) return `${chapLabel(c)}: ${said.join('、')} にしました`;
  }
  for (const it of d.items || []) {
    const i = await db.get('issues', it.issue);
    if (!i) continue;
    i.replies = i.replies || [];
    // 前に取り込んだ返事は何もしない（全部まとめて選び直しても、判断や段階が戻らないように）。
    // まとめた仲間の段階もいじらないよう、仲間を触る前に確かめる
    if (it.id && i.replies.some(r => r.id === it.id)) continue;
    // 同じ文の指摘をまとめた案: it.issue（代表）に案を入れ、ほかの指摘は「代表の案でまとめて判断」にする
    const group = (it.issues || []).filter(x => x !== i.id);
    if (group.length) {
      i.group = [i.id, ...group];
      for (const gid of group) {
        const g = await db.get('issues', gid); if (!g) continue;
        g.groupOf = i.id; g.replies = g.replies || [];
        if (!g.replies.some(r => r.id === it.id)) g.replies.push({ id: it.id, at: d.created, note: '', status: 'group' });
        // 済みの仲間は戻さない（代表のカードで決めたあとに返事が来ても、代表と同じく済みのまま）
        if (it.status === 'fixed') g.stage = 'done';
        else if (g.stage !== 'done') g.stage = 'answered';
        if (it.status === 'fixed') g.resolution = g.resolution || 'fixed';
        g.updated = new Date().toISOString();
        await db.put('issues', g);
      }
    }
    i.replies.push({ id: it.id || uid(), at: d.created, note: it.note || '', status: it.status || 'alts', skipped: it.skipped || [] });
    const redone = new Set();     // 一括の確認で「全部不採用」にしていて、作り直した案が届いた文
    for (const a of it.alts || []) {
      if (await db.get('alts', a.id)) continue;
      const blob = await (await fetch(`data:${a.mime || 'audio/mp4'};base64,${a.data}`)).blob();
      const rec = { id: a.id, issue: i.id, label: a.label || '代案', note: a.note || '', dur: a.dur || 0, blob, created: d.created };
      // 一括の確認: 同じ語を直した、別の文の音（unit がその文）
      if (it.status === 'batch' && a.unit != null) Object.assign(rec, { batch: true, unit: a.unit, unitText: a.unitText || '', ...(a.spots?.length ? { spots: a.spots } : {}) });
      await db.put('alts', rec);
      if (rec.batch && i.bpick?.[a.unit] === 'none') redone.add(a.unit);
      na++;
    }
    // 作り直した案が届いた文は、また選べるように「全部不採用」を外す（出した指示は「前に出した指示」に残す）
    for (const k of redone) {
      const r = i.bredo?.[k];
      if (r?.instruction) ((i.pastRedo = i.pastRedo || {})[k] = i.pastRedo[k] || []).push(r);
      delete i.bpick[k]; if (i.bredo) delete i.bredo[k];
    }
    if (it.status !== 'batch' && (it.alts || []).length && i.decision?.choice === 'none') {
      (i.pastDecisions = i.pastDecisions || []).push(i.decision); i.decision = null;
    }
    if (it.status === 'fixed') { i.stage = 'done'; i.resolution = i.resolution || 'fixed'; }
    else if (it.status === 'batch') i.stage = 'answered';      // 採用済みの指摘でも、一括の確認を待つ
    else if (i.stage !== 'done') i.stage = 'answered';
    i.updated = new Date().toISOString();
    await db.put('issues', i); n++;
  }
  return n ? `返事を入れました: 指摘 ${n} 件・代案 ${na} 本` : 'この返事はもう取り込んであります';
}

// ---------------------------------------------------------------- 講を開く
async function openChapter(id, keepView = false) {
  const c = await db.get('chapters', id);
  if (!c) return;
  const same = ch && ch.id === id && ch.audioId === c.audioId && audioURL;
  ch = c;
  issues = await db.byIndex('issues', 'chapter', id);
  pastPats = (await db.all('issues')).filter(i => i.chapter !== id && i.kind === '抑揚' && (i.pattern || i.heardPattern));
  alts = new Map();
  for (const a of await db.all('alts')) {
    if (!issues.some(i => i.id === a.issue)) continue;
    if (!alts.has(a.issue)) alts.set(a.issue, []);
    alts.get(a.issue).push(a);
  }
  $('title').textContent = c.title;
  $('back').hidden = false; $('tabs').hidden = false;
  $('v-home').hidden = true; $('v-chapter').hidden = false;
  $('passed').checked = !!c.passed;
  const warn = $('ver-warn');
  if (c.prevAudioId) { warn.hidden = false; warn.textContent = '音が新しい版になりました。前の版での指摘には「前の版」と出ます。直ったか聞いて確かめてください。'; }
  else warn.hidden = true;
  if (!same) {
    renderUnits();
    if (audioURL) { URL.revokeObjectURL(audioURL); audioURL = null; }
    const a = await db.get('audio', id);
    if (a) {
      audioURL = URL.createObjectURL(a.blob);
      audio.src = audioURL;
      audio.playbackRate = settings.rate;
      const pos = db.load('pos:' + id, 0);
      pendingSeek = lastT = pos;
      mainBlob = a.blob; worn = false; lastRange = null;
      audio.addEventListener('loadedmetadata', () => { audio.playbackRate = settings.rate; }, { once: true });
      $('player').hidden = false; document.body.classList.add('has-player');
      setMediaSession();
    } else {
      audio.removeAttribute('src'); mainBlob = null; lastT = 0;
      $('player').hidden = true; document.body.classList.remove('has-player');
      toast('この講の音がまだありません。.m4a を取り込んでください', 4000);
    }
  } else markDots();
  renderIssues();
  if (!keepView) showTab('text');
  history.replaceState(null, '', '#' + encodeURIComponent(id));
}

function goHome() {
  if (ch) savePos();
  if (ch && !$('v-issues').hidden) saveIssueScroll();
  $('v-issues').hidden = true;            // 次に講を開いたとき、一覧の位置を指摘の位置として覚えないように
  halt(audio); halt(altAudio);
  ch = null; curIdx = -1;
  $('title').textContent = '読み上げ修正';
  $('back').hidden = true; $('tabs').hidden = true; $('filter').hidden = true;
  $('v-home').hidden = false; $('v-chapter').hidden = true;
  $('player').hidden = true; document.body.classList.remove('has-player', 'tab-issues');
  history.replaceState(null, '', location.pathname);
  scroller.scrollTo(0, 0);                // 講の中で下まで送っていても、一覧は先頭（新しい講）から
  renderHome();
}
$('back').onclick = goHome;

function showTab(t) {
  const wasIssues = !$('v-issues').hidden;
  if (wasIssues && t !== 'issues') saveIssueScroll();
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  $('v-text').hidden = t !== 'text'; $('v-issues').hidden = t !== 'issues';
  $('filter').hidden = t !== 'issues';      // 指摘前・対応中・済み・すべて は上の帯に出し、一覧を下へ送っても消えない
  document.body.classList.toggle('tab-issues', t === 'issues');  // 指摘画面では再生バーと印・指摘の送りを隠す
  if (t === 'text' && curIdx >= 0) scrollToCur(true);
  if (t === 'issues' && !wasIssues) restoreIssueScroll();
}
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => showTab(b.dataset.tab));

// ---------------------------------------------------------------- 本文
function renderUnits() {
  const box = $('units');
  box.innerHTML = ch.units.map((u, k) =>
    `<div class="u ${u.kind}" data-k="${k}"><i class="mk"></i><span class="tm">${fmt(u.t0)}</span>${esc(u.display)}<i class="dot"></i></div>`).join('');
  unitEls = [...box.children];
  curIdx = -1;
  loadMarks();
  markDots();
}

// 左の印: 聞きながら「あとで指摘する」文に付けておく。指摘を保存するとその文の印は消える。
// 版が変わっても付け直せるよう、文の番号と倉庫のキーを一緒に覚える。
let marks = new Set();
function loadMarks() {
  marks = new Set();
  for (const m of db.load('marks:' + ch.id, [])) {
    if (ch.units[m.k]?.key === m.key) { marks.add(m.k); continue; }
    let best = -1;
    ch.units.forEach((u, k) => { if (u.key === m.key && (best < 0 || Math.abs(k - m.k) < Math.abs(best - m.k))) best = k; });
    if (best >= 0) marks.add(best);
  }
  saveMarks();
}
function saveMarks() {
  db.save('marks:' + ch.id, [...marks].sort((a, b) => a - b).map(k => ({ k, key: ch.units[k].key })));
  unitEls.forEach((el, k) => el.classList.toggle('marked', marks.has(k)));
  $('mark-n').textContent = marks.size;
  $('nav-mark').hidden = !marks.size;
  $('mark-count').textContent = marks.size ? `(${marks.size})` : '';
  if (filter === 'marked' && ch) renderIssues();
}
function unmark(k) { if (marks.delete(k)) saveMarks(); }
// 本文の「前・次」: 左の印（●）と右のポッチ（指摘のある文）を、いまの文から前後へたどる（端まで行ったら反対の端へ）
function step(ks, d) {
  if (!ks.length) return;
  ks = [...ks].sort((a, b) => a - b);
  const k = d > 0 ? (ks.find(x => x > curIdx) ?? ks[0]) : ([...ks].reverse().find(x => x < curIdx) ?? ks[ks.length - 1]);
  jumpTo(k);
}
const issueUnits = () => [...new Set(issues.map(i => i.unit))];
$('nav-mark').onclick = e => { const d = +e.target.closest('button')?.dataset.d; if (d) step([...marks], d); };
$('nav-iss').onclick = e => { const d = +e.target.closest('button')?.dataset.d; if (d) step(issueUnits(), d); };
function jumpTo(k) {
  stopSeg(); halt(altAudio);
  seekTo(ch.units[k].t0 + 0.01);
  manualScrollAt = 0; $('follow').hidden = true;
  setCur(k); scrollToCur(true); updateTime();
};

$('units').addEventListener('click', e => {
  const el = e.target.closest('.u'); if (!el) return;
  if (e.target.closest('.mk')) {
    const k = +el.dataset.k;
    if (marks.has(k)) marks.delete(k); else marks.add(k);
    saveMarks();
    return;
  }
  const k = +el.dataset.k;
  if (el.dataset.st && e.clientX > el.getBoundingClientRect().right - 40) {   // 右端のポッチ → その指摘を直す
    const list = issuesOn(k); const i = list.find(x => x.stage !== 'done') || list[0];
    if (i) { halt(audio); stopSeg(); openSheet(i); return; }
  }
  stopSeg(); halt(altAudio);
  seekTo(ch.units[k].t0 + 0.01);
  setCur(k); manualScrollAt = 0; $('follow').hidden = true;
  updateTime();
});

function markDots() {
  const st = new Map();
  for (const i of issues) {
    const s = i.stage; const o = st.get(i.unit);
    if (!o || STAGE_RANK[s] > STAGE_RANK[o]) st.set(i.unit, s);
  }
  unitEls.forEach((el, k) => { const s = st.get(k); if (s) el.dataset.st = s; else delete el.dataset.st; });
  const open = issues.filter(i => i.stage !== 'done').length;
  $('issue-count').textContent = open ? `(${open})` : '';
  const n = issueUnits().length;
  $('iss-n').textContent = n; $('nav-iss').hidden = !n;
}

function findUnit(t) {
  const u = ch.units; let lo = 0, hi = u.length - 1, ans = 0;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (u[m].t0 <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}
function setCur(k) {
  if (k === curIdx) return;
  unitEls[curIdx]?.classList.remove('cur');
  curIdx = k;
  unitEls[k]?.classList.add('cur');
  scrollToCur();
}
function scrollToCur(force) {
  if ($('v-text').hidden) return;
  if (!force && Date.now() - manualScrollAt < 6000) return;
  unitEls[curIdx]?.scrollIntoView({ block: 'center', behavior: force || document.hidden ? 'auto' : 'smooth' });
}
for (const ev of ['touchmove', 'wheel']) window.addEventListener(ev, () => {
  if (!ch || $('v-text').hidden) return;
  manualScrollAt = Date.now();
  if (!audio.paused) $('follow').hidden = false;
}, { passive: true });
$('follow').onclick = () => { manualScrollAt = 0; $('follow').hidden = true; scrollToCur(true); };

// ---------------------------------------------------------------- 再生

// iPhone の Safari は、音を読み込む前の位置合わせを黙って無視する。読み込んでから合わせる。
let pendingSeek = null;
let lastT = 0;             // 最後に分かっていた位置。iPhone が裏で音の読み込みを捨てると currentTime は 0 に戻る
const nowAt = () => pendingSeek ?? (audio.readyState >= 1 ? audio.currentTime : lastT);
function seekTo(t) {
  oneK = unitAhead(t); lastT = t;
  if (audio.readyState >= 1) { audio.currentTime = t; return; }
  pendingSeek = t;
  if (audio.networkState === 0 || audio.networkState === 3) audio.load();
}
audio.addEventListener('loadedmetadata', () => {
  if (pendingSeek != null) { audio.currentTime = pendingSeek; pendingSeek = null; updateTime(); }
  else if (lastT > 1 && audio.currentTime < 0.5) audio.currentTime = lastT;    // iPhone が自分で読み直して、頭から始まったとき
});
// 「1文ずつ」（2026-12-31）: いま鳴らしている文（oneK）の終わりで止める。止まる所は次の文の手前なので、色はその文に付いたまま（印・指摘もその文に付く）
let oneK = 0;
const endOf = k => { const u = ch.units[k], next = ch.units[k + 1]; return next ? Math.min(u.t1 + 0.15, next.t0 - 0.02) : Infinity; };   // 最後の文は音の終わりまで
const isOver = (t, k) => t >= endOf(k) - 0.05;
const unitAhead = t => { const k = findUnit(t); return isOver(t, k) ? k + 1 : k; };     // ここから鳴らすと聞こえる文。文の終わり（止まった所）なら次の文
function oneStop() {
  const t = audio.currentTime, u = ch.units[oneK];
  if (!u || t < u.t0 - 0.3 || t > endOf(oneK) + 3) oneK = unitAhead(t);     // 位置がほかへ動いていた: いまの文に合わせ直す
  if (t < endOf(oneK)) return;
  halt(audio);
  if (t >= ch.units[oneK + 1].t0) audio.currentTime = endOf(oneK);          // 裏では見張りが粗く、次の文に少し入ることがある
}
function tick() {
  if (ch && audio.src) {
    // iPhone は、読み込み中の位置合わせを無視して講の頭から鳴らすことがある。範囲の外なら音を消して合わせ直す
    if (seg && !audio.seeking && (audio.currentTime < seg.start - 0.3 || audio.currentTime > seg.end + 1)) {
      audio.muted = true; try { audio.currentTime = seg.start; } catch {}
    } else if (seg && audio.muted && !audio.seeking) audio.muted = false;
    if (seg && audio.currentTime >= seg.end && audio.currentTime <= seg.end + 1) { const then = seg.then; seg = null; audio.muted = false; halt(audio); then?.(); }
    if (settings.one && !seg && !audio.paused && !audio.seeking && pendingSeek == null) oneStop();
    if (pendingSeek == null && audio.readyState >= 1) lastT = audio.currentTime;
    setCur(findUnit(nowAt()));
    updateTime();
  }
  if (!audio.paused) requestAnimationFrame(tick);
}
let lastPosSave = 0;
function updateTime() {
  const d = audio.duration || ch?.duration || 0;
  $('t-now').textContent = fmt(nowAt());
  $('t-dur').textContent = fmt(d);
  if (!seeking) $('seek').value = d ? Math.round(nowAt() / d * 1000) : 0;
  if (Date.now() - lastPosSave > 3000) savePos();
}
// 読み込み前（音を入れ直した直後など）は currentTime が 0 なので、合わせる予定の位置を覚える
function savePos() { if (ch && audio.src && !seg) { db.save('pos:' + ch.id, nowAt()); lastPosSave = Date.now(); } }
audio.addEventListener('play', () => { $('play').textContent = '❚❚'; requestAnimationFrame(tick); });
audio.addEventListener('pause', () => { $('play').textContent = '▶'; $('follow').hidden = true; savePos(); updateTime(); });
audio.addEventListener('timeupdate', () => { if (document.hidden) tick(); });
audio.addEventListener('ended', () => { $('play').textContent = '▶'; });

function stopSeg() { seg = null; audio.muted = false; }
$('play').onclick = () => {
  halt(altAudio);
  if (audio.paused) goMain(); else halt(audio);
};
// 続きを鳴らす。「1文ずつ」で文の終わりに止まっているなら次の文を。長い間は飛ばす（位置合わせに 0.2 秒ほどかかるので、短い間はそのまま鳴らす）
function goMain() {
  stopSeg();
  const t = nowAt();
  if (settings.one) { oneK = unitAhead(t); if (ch.units[oneK].t0 - t > 0.4) jumpTo(oneK); }
  askMain();
}
// 1文戻る・進む（5秒の戻る・進むをやめて、2026-12-31）。戻るは、文の途中（1秒より先）や終わりで止まった所ならまずその文の頭へ、頭の近くなら前の文へ
function stepUnit(d) {
  if (!ch) return;
  const t = nowAt(), k = findUnit(t);
  const to = d > 0 ? k + 1 : t - ch.units[k].t0 > 1 || isOver(t, k) ? k : Math.max(0, k - 1);
  if (to >= ch.units.length) return;
  jumpTo(to);
  if (settings.one && audio.paused) askMain();      // 「1文ずつ」では、押したらその文を鳴らす（聞き直すのに2回押さなくてよい）
}
$('rew').onclick = () => stepUnit(-1);
$('fwd').onclick = () => stepUnit(1);
function showOne() { const b = $('one'); if (!b) return; b.classList.toggle('on', !!settings.one); b.setAttribute('aria-pressed', !!settings.one); }
showOne();
if ($('one')) $('one').onclick = () => {
  settings.one = !settings.one; saveSettings(); showOne();
  if (ch) oneK = unitAhead(nowAt());       // 鳴らしている途中で入れたら、いまの文の終わりで止まる
  toast(settings.one ? '1文ずつ：1文鳴らすと止まります。▶ で次の文' : '続けて再生します');
};
const RATES = [0.8, 0.9, 1, 1.1, 1.25, 1.5];
function showRate() { $('rate').textContent = (settings.rate === 1 ? '1.0' : String(settings.rate)) + '×'; }
showRate();
$('rate').onclick = () => {
  const k = RATES.indexOf(settings.rate);
  settings.rate = RATES[(k + 1) % RATES.length]; saveSettings();
  audio.playbackRate = settings.rate; showRate();
};
let seeking = false;
$('seek').addEventListener('input', e => {
  seeking = true;
  const d = audio.duration || ch.duration;
  const t = e.target.value / 1000 * d;
  $('t-now').textContent = fmt(t);
});
$('seek').addEventListener('change', e => {
  const d = audio.duration || ch.duration;
  stopSeg(); seekTo(e.target.value / 1000 * d); seeking = false;
  manualScrollAt = 0; setCur(findUnit(audio.currentTime)); updateTime();
});

// ある範囲だけ鳴らす（文を聞く・元の音）
// 本文を鳴らしたあとは、押しても音が出ないことが多い（2027-01-01）。案の音は、押すたびに読み込み直していて、そうならない。
// こちらも、本文を鳴らしたあとと、同じ文をすぐまた押したとき（＝聞こえなかったのかもしれない）は、読み込み直した音で鳴らす。
// 押した操作の中で済ませる（IndexedDB を待つと、iPhone が「押していない」と見て鳴らさないことがある）
let mainBlob = null, worn = false, lastRange = null;
function freshMain(t) {
  const old = audioURL;
  audioURL = URL.createObjectURL(mainBlob);
  pendingSeek = lastT = t; oneK = unitAhead(t); worn = false;
  audio.src = audioURL; audio.playbackRate = settings.rate;
  if (old) URL.revokeObjectURL(old);
}
function playRange(t0, t1, then) {
  halt(altAudio);
  const start = Math.max(0, t0 - 0.05), now = Date.now();
  const again = lastRange?.start === start && now - lastRange.at < 15000;
  if (again) plog(`同じ文をまた押した ${fmt(start)} ${stateOf(audio)}`);
  if (mainBlob && (worn || again || audio.error || audio.ended)) freshMain(start); else seekTo(start);
  lastRange = { start, at: now };
  seg = { start, end: t1 + 0.15, then };
  askMain();
}
function playUnit(k, then) { const u = ch.units[k]; playRange(u.t0, u.t1, then); }
function playAlt(a, btn, again = false) {
  halt(audio); stopSeg();
  let url = altURLs.get(a.id);
  if (!url) { url = URL.createObjectURL(a.blob); altURLs.set(a.id, url); }
  altAudio.src = url; altAudio.playbackRate = settings.rate;
  document.querySelectorAll('.playing-btn').forEach(b => b.classList.remove('playing-btn'));
  btn?.classList.add('playing-btn');
  altAudio.onended = altAudio.onpause = () => btn?.classList.remove('playing-btn');
  altCur = { a, btn };
  if (!again) { wantAlt = Date.now(); altBad = ''; altHealAt = 0; }     // 押すたびに、前の失敗は忘れて試し直す
  altAudio.play().catch(e => { if (e?.name === 'NotSupportedError') healAlt(url); else if (e?.name === 'NotAllowedError') giveUp(altAudio, AGAIN); });
  watch(altAudio, healAlt, Date.now() - altHealAt < 5000 ? 3000 : 1500);
}

// iPhone は、アプリを裏に回すと、IndexedDB から出した音（Blob）を読めなくすることがある。そうなると
// 元の音も案も鳴らない（2026-12-18、指摘の画面で「元」が鳴らなくなった）。アプリを開き直すまで直らない。
// アプリに戻ってきたときと、鳴らせなかったときに、音を IndexedDB から出し直す。押してすぐなら、そのまま鳴らし直す
// 一つの失敗は、鳴らせなかった知らせ（play の失敗）と error の両方で届くので、同じ URL では一度だけ出し直す
let wantMain = 0, wantAlt = 0, altCur = null, mainHealAt = 0, altHealAt = 0, hiddenAt = 0, mainBad = '', altBad = '';
const justAsked = t => Date.now() - t < 8000;
const AGAIN = '音を読み込み直しました。もう一度押してください';    // 出し直したあと、iPhone が押した操作の外では鳴らさないとき
const NOAUDIO = '音が読めません。もう一度押しても鳴らなければ、アプリを閉じて開き直してください';
// うまく鳴らなかったときだけ、そのときの様子を覚えておく（新しい80件。「Macに渡す」のファイルに入る）。実機でしか起きないことを調べるため
function plog(s) { db.save('plog', [...db.load('plog', []), `${new Date().toLocaleString('sv')} ${s}`].slice(-80)); }
const stateOf = el => `${el === audio ? '本文' : '案'} ${el.currentTime.toFixed(1)}秒 ${el.paused ? '止' : '鳴'}${el.ended ? '・終' : ''}${el.muted ? '・消音' : ''}${el.seeking ? '・合わせ中' : ''} r${el.readyState}n${el.networkState}${el.error ? 'e' + el.error.code : ''}`;
const offBtns = () => document.querySelectorAll('.playing-btn').forEach(b => b.classList.remove('playing-btn'));

// 押したあと、音が本当に進んでいるかを見張る。iPhone では、失敗の知らせが何も来ないまま鳴らないことがある（2026-12-26）。
// 進まなければ、読めなかったのと同じに扱って出し直す。こちらから止めるときは halt で、見張りごと止める。
// 講の最後まで鳴り終わった瞬間に押すと、終わりの後始末が押した再生を止める（2027-01-01）。鳴り終わりでも、進んでいなければ出し直す
const watching = new Map();
function watch(el, heal, wait = 1500) {          // wait: 止まったままと見なすまで。出し直したあとは長めに待つ
  clearInterval(watching.get(el));
  const from = performance.now(); let last = el.currentTime, at = from;
  const id = setInterval(() => {
    const now = performance.now(), ms = now - from, d = el.currentTime - last, most = (now - at) / 1000 * 2 + 0.2;   // most より大きく動いたのは位置合わせで、鳴ったのではない
    last = el.currentTime; at = now;
    if (document.hidden || (!el.paused && !el.muted && d > 0 && d < most)) clearInterval(id);
    else if (ms > wait || (ms > 400 && el.paused)) { clearInterval(id); plog(`進まない ${stateOf(el)}`); heal(); }
  }, 200);
  watching.set(el, id);
}
function halt(el) { clearInterval(watching.get(el)); if (el === audio) wantMain = 0; else wantAlt = 0; el.pause(); }
// 読めないと分かったときだけ止める。始まりが遅いだけなら（音の装置が起きるのを待っているなど）、知らせて待つ
const failed = (el, msg) => el.error ? giveUp(el, msg) : toast(msg, 6000);
function giveUp(el, msg) { plog(`鳴らせない ${stateOf(el)}`); halt(el); if (el === audio) stopSeg(); offBtns(); toast(msg, 6000); }

function askMain() {          // 押して鳴らす。押すたびに、前の失敗は忘れて試し直す
  if (!audioURL) { giveUp(audio, 'この講の音がまだありません。.m4a を取り込んでください'); return; }
  wantMain = Date.now(); mainBad = ''; mainHealAt = 0;
  if (!seg) worn = true;      // 本文を鳴らした（▶・1文戻る・進む）
  playMain();
}
function playMain() {
  const src = audio.src;
  audio.play().catch(e => { if (e?.name === 'NotSupportedError') healMain(src); else if (e?.name === 'NotAllowedError') giveUp(audio, AGAIN); });
  watch(audio, healMain, Date.now() - mainHealAt < 5000 ? 3000 : 1500);
}
async function reloadMain(play) {
  if (!ch) return;
  const id = ch.id, asked = wantMain;
  const a = await Promise.race([db.get('audio', id).catch(() => null), new Promise(r => setTimeout(r, 4000))]);
  if (ch?.id !== id || wantMain !== asked || (!play && !audio.paused)) return;    // 読み直している間に押された・止められた: それを打ち切らない
  if (!a) { if (play) giveUp(audio, NOAUDIO); return; }
  const t = pendingSeek ?? (seg ? seg.start : (nowAt() || lastT || db.load('pos:' + id, 0)));
  if (!play) { stopSeg(); offBtns(); }
  if (audioURL) URL.revokeObjectURL(audioURL);
  audioURL = URL.createObjectURL(a.blob); mainBlob = a.blob; worn = false;
  pendingSeek = lastT = t;
  audio.src = audioURL; audio.playbackRate = settings.rate;
  if (play) playMain(); else updateTime();
}
function healMain(src = audio.src) {
  if (!ch || !src || src !== audio.src || src === mainBad) return;   // もう出し直した・同じ失敗
  mainBad = src;
  if (audio.error) plog(`読めない ${stateOf(audio)}`);
  if (Date.now() - mainHealAt < 5000) {          // 出し直しても読めない
    if (justAsked(wantMain)) failed(audio, NOAUDIO);
    return;
  }
  mainHealAt = Date.now();
  reloadMain(justAsked(wantMain));
}
audio.addEventListener('error', () => healMain());
async function reloadAlts() {
  for (const url of altURLs.values()) URL.revokeObjectURL(url);
  altURLs.clear();
  const byId = new Map([...alts.values()].flat().map(a => [a.id, a]));
  for (const a of await db.all('alts').catch(() => [])) if (byId.has(a.id)) byId.get(a.id).blob = a.blob;
}
async function healAlt(src = altAudio.src) {
  const cur = altCur;
  if (!cur || !src || src !== altAudio.src || src === altBad) return;
  altBad = src;
  if (Date.now() - altHealAt < 5000) {
    if (justAsked(wantAlt)) failed(altAudio, '案の' + NOAUDIO);
    return;
  }
  altHealAt = Date.now();
  await reloadAlts();
  if (altCur === cur && justAsked(wantAlt)) playAlt(cur.a, cur.btn, true);
}
altAudio.addEventListener('error', () => healAlt());

function setMediaSession() {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({ title: ch.title, artist: ch.artist || '', album: ch.album || '' });
  navigator.mediaSession.setActionHandler('play', () => seg ? askMain() : goMain());
  navigator.mediaSession.setActionHandler('pause', () => halt(audio));
  navigator.mediaSession.setActionHandler('previoustrack', () => stepUnit(-1));
  navigator.mediaSession.setActionHandler('nexttrack', () => stepUnit(1));
}

// ---------------------------------------------------------------- 指摘の入力
let draft = null;          // 入力中の指摘
let anchor = -1;

$('flag').onclick = () => {
  if (!ch) return;
  const wasPlaying = !audio.paused;
  halt(audio); stopSeg();
  const now = nowAt();
  const t = Math.max(0, now - (wasPlaying ? settings.delay : 0));
  openSheet({ unit: findUnit(t), at: now });
};

let sheetY = null;     // シートを開いたときの一覧の位置（指摘画面から開いたときだけ）
function openSheet(base) {
  if ($('sheet').hidden) sheetY = $('v-issues').hidden ? null : scroller.scrollTop;
  draft = Object.assign({ id: null, kind: '', span: null, reading: '', heard: '', pattern: '', heardPattern: '', gap: '', gapAt: [], level: '', note: '', allSame: false, baseAlt: '', baseIssue: '', baseLabel: '' }, structuredClone(base));
  if (draft.baseAlt && draft.baseUnit == null) draft.baseUnit = draft.unit;   // 土台の音はこの文のもの（‹ › で文を移ったら土台は使わない）
  anchor = -1;
  $('s-title').textContent = draft.id ? '指摘を直す' : '指摘';
  $('s-delete').hidden = !draft.id;
  $('s-reading').value = draft.reading; $('s-heard').value = draft.heard;
  $('s-note').value = draft.note;
  $('s-allsame').checked = !!draft.allSame;
  $('s-at').textContent = draft.at != null ? `再生位置 ${fmt(draft.at)}` : '';
  $('s-base-lbl').textContent = draft.baseAlt ? `土台: ${draft.baseLabel}。この案の音を聞いて、おかしい所を指摘してください。${draft.id ? '' : '保存すると、この案を採用にします（戻って「この案にする」を押さなくてよい）。'}直した所はそのまま残すよう作ります`
    : draft.origOf ? `元の音（いまの講の音）で指摘します。${draft.id ? '' : '保存すると、一括の確認のこの文は「元のまま」を採用にします。'}` : '';
  renderSheetUnit(); renderKind(); renderPat(); renderHPat(); renderSame();
  if ($('s-how')) $('s-how').open = false;
  $('sheet').hidden = false; $('sheet-bg').hidden = false;
  $('sheet').querySelector('.sheet-body').scrollTop = 0;
}
function closeSheet() {
  document.activeElement?.blur?.();
  $('sheet').hidden = true; $('sheet-bg').hidden = true; draft = null; halt(audio); stopSeg();
  // 入力でキーボードが出ると、iPhone は後ろの一覧を送ってしまうことがある。開いたときの位置に戻す
  if (sheetY != null && !$('v-issues').hidden) scroller.scrollTo(0, sheetY);
  sheetY = null;
}

function renderSheetUnit() {
  const u = ch.units[draft.unit];
  $('s-unit-no').textContent = `${draft.unit + 1}/${ch.units.length}・${fmt(u.t0)}`;
  const chars = [...u.display];
  const s = draft.span;
  const others = issuesOn(draft.unit).filter(i => i.id !== draft.id && i.span).map(i => i.span);
  $('s-chars').innerHTML = chars.map((c, k) => {
    const cls = [];
    if (s && k >= s.s && k <= s.e) cls.push('sel');
    if (others.some(o => k >= o.s && k <= o.e)) cls.push('other');
    if (anchor === k) cls.push('anchor');
    return `<span data-c="${k}" class="${cls.join(' ')}">${esc(c)}</span>`;
  }).join('');
  $('s-read').textContent = u.read !== u.display ? `合成器に渡した字: ${u.read}` : '';
  $('s-prev').disabled = draft.unit <= 0; $('s-next').disabled = draft.unit >= ch.units.length - 1;
  $('s-base').hidden = !onBase() && !onOrig(); $('s-base-play').hidden = !onBase();
  // 同じ文にもう指摘があれば、新しく作らずにそれを直せるようにする
  const same = issuesOn(draft.unit).filter(i => i.id !== draft.id);
  const box = $('s-existing');
  box.hidden = !same.length && !draft.id;
  // 土台の案から指摘するとき: 前に指摘した所は案ごとの「指摘箇所の評価」で × にできるので、指摘し直さなくてよい
  const hint = onBase() && !draft.id
    ? 'この文で前に指摘した所（赤い波線）は、作り直しでも守るよう Mac に伝わり、案ごとに「指摘箇所の評価」が付けられます。崩れていても、ここで指摘し直さなくてかまいません。新しい所だけ選んでください。'
    : `この文のほかの指摘（赤い下線の所）。直すならタップ。${draft.id ? '' : '別の箇所なら、このまま語を選んで保存すれば新しい指摘になります。'}`;
  box.innerHTML = (same.length ? `<div class="small">${hint}</div>` : '')
    + same.map(i => `<button data-edit="${i.id}" class="small-btn">${describe(i).replace(/<br>.*/, '')}（${new Date(i.updated || i.created).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}）を直す</button>`).join('')
    + (draft.id ? '<button data-new="1" class="small-btn">＋ この文に新しい指摘</button>' : '');
}
function issuesOn(k) { return issues.filter(i => i.chapter === ch.id && i.unit === k).sort((a, b) => (b.updated || '').localeCompare(a.updated || '')); }
$('s-existing').addEventListener('click', e => {
  if (e.target.closest('[data-new]')) { openSheet({ unit: draft.unit, at: draft.at }); return; }
  const b = e.target.closest('[data-edit]'); if (!b) return;
  const i = issues.find(x => x.id === b.dataset.edit); if (i) openSheet(i);
});
$('s-chars').addEventListener('click', e => {
  const sp = e.target.closest('span[data-c]'); if (!sp) return;
  const k = +sp.dataset.c;
  const chars = [...ch.units[draft.unit].display];
  if (anchor < 0) { anchor = k; draft.span = { s: k, e: k, text: chars[k] }; }
  else {
    const a = Math.min(anchor, k), b = Math.max(anchor, k);
    draft.span = { s: a, e: b, text: chars.slice(a, b + 1).join('') }; anchor = -1;
  }
  renderSheetUnit(); renderGap(); renderSame();
});
$('s-prev').onclick = () => { draft.unit--; draft.span = null; draft.gapAt = []; anchor = -1; renderSheetUnit(); renderGap(); renderSame(); };
$('s-next').onclick = () => { draft.unit++; draft.span = null; draft.gapAt = []; anchor = -1; renderSheetUnit(); renderGap(); renderSame(); };
$('s-hear').onclick = () => onBase() ? playBase($('s-hear')) : playUnit(draft.unit);
const onBase = () => !!(draft?.baseAlt && draft.unit === draft.baseUnit);
const onOrig = () => !!(draft?.origOf && draft.unit === draft.origUnit);     // 一括の確認の元の音から開いた（‹ › で移ったら外す）
function playBase(btn) { const a = [...alts.values()].flat().find(x => x.id === draft?.baseAlt); if (a) playAlt(a, btn); }
$('s-base-play').onclick = () => playBase($('s-base-play'));

function renderKind() {
  document.querySelectorAll('#s-kinds button').forEach(b => b.classList.toggle('on', b.dataset.k === draft.kind));
  for (const k of ['読み', '抑揚', '高さ', '間']) { const box = $('k-' + k); if (box) box.hidden = draft.kind !== k; }
  renderGap();
}
// 「この文以降の同じ語もまとめて直す」の説明。抑揚は型を入れてもらえば、Mac がこの文と後ろの同じ語を一度に直して返す（2026-12-27）。
// 前は、この文の案を選んでもらってから後ろに当てていて、反映まで半日かかっていた
const TAIL = /(?:では|には|とは|から|まで|より|として|です|な|に|の|は|が|を|も|と|へ|で|や)$/;
// 語そのもの: 漢字・片仮名で終わる語は、うしろの助詞を外す（Mac の sameword.py と同じ考え。ここでは数の目安に使うだけ）
function wordCore(t) {
  t = t.replace(/^[、。「」『』（）\s]+|[、。「」『』（）\s]+$/g, '');
  const c = t.replace(TAIL, '');
  return [...c].length > 1 && /[一-龥々ァ-ヶー]$/.test(c) && !/^[何誰]/.test(c) ? c : t;
}
function renderSame() {
  renderLevel(); renderSug();
  const el = $('s-allsame-hint'); if (!el || !draft) return;
  const on = $('s-allsame').checked, yo = draft.kind === '抑揚';
  let t = yo ? '上の「正しい型」のとおりに、この文と、この文より後ろの同じ語をまとめて直して返します（助詞が違っても同じ語とみます。前の文には当てません）。Mac が音の高さを測り、型から外れている文だけを作り直します。'
    : 'この文で直し方を決めたら、この文より後ろの同じ語にも同じ直し方を当てて（前の文には当てません）、まとめて聞き比べられる形で返します（直しを採用済みの文には当てません）。';
  if (draft.span && anchor < 0) {
    const w = yo ? wordCore(draft.span.text) : draft.span.text;
    const n = ch.units.filter((u, k) => k > draft.unit && u.display.includes(w)).length;
    t = `<b>「${esc(w)}」は、この文より後ろ${n ? `の ${n} 文にあります` : 'にはありません'}。</b>` + t;
  }
  if (on && yo && !draft.pattern) t += '<br><b class="need">「正しい型」を入れてください（上の 高 U・低 D）。</b>';
  el.innerHTML = t;
}
$('s-allsame').addEventListener('change', renderSame);

// 音の高さ（2026-12-27）: 語の中の高低の並び（抑揚）は合っていて、全体が高すぎる・低すぎるとき。範囲を選べばそこだけ、選ばなければ文全体
function renderLevel() {
  const el = $('s-level-hint'); if (!el || !draft) return;
  document.querySelectorAll('#s-level button').forEach(b => b.classList.toggle('on', b.dataset.l === draft.level));
  const does = draft.level || '下げる・上げる';
  el.innerHTML = (draft.span ? `<b>「${esc(draft.span.text)}」だけ</b>を${does}指摘です。${anchor >= 0 ? '続けて、最後の字をタップしてください（1字だけなら、このままで）。' : ''}`
    : `<b>この文全体</b>を${does}指摘です。一部だけなら、上の文でその最初の字と最後の字をタップしてください。`)
    + '<br>語の中の高い・低いの並びが違うときは「抑揚」で。どのくらいかを伝えたいときは、メモに（少し・かなり など）。';
  $('s-level-all').hidden = !draft.span;
}
$('s-level-all')?.addEventListener('click', () => { draft.span = null; draft.gapAt = []; anchor = -1; renderSheetUnit(); renderGap(); renderSame(); });
document.querySelectorAll('#s-level button').forEach(b => b.onclick = () => { draft.level = draft.level === b.dataset.l ? '' : b.dataset.l; renderLevel(); });

// 間の指摘は「どうするか」（gap）と「どこの間か」（gapAt）。2026-12-26 に、それまでの 長すぎる・短すぎる・間がほしい・切らないで から
// 組み直した: 39件のうち、間は選んだ範囲の後ろではなく中にあることがほとんどで、場所と長さは毎回メモに書かれていた。
// gapAt は文の字の番号（span と同じ数え方）で、その字のあとの間。語の途中の切れは、字の中（今日＝こんに｜ち）のこともあるので場所を聞かない
const GAPS = ['少しあける', 'しっかりあける', '短くする', 'なくす', '語の途中で切らない'];
const NO_PLACE = '語の途中で切らない';
const placesOf = i => i.kind === '間' && i.span && i.gap !== NO_PLACE ? (i.gapAt || []).filter(k => k >= i.span.s && k <= i.span.e).sort((a, b) => a - b) : [];
// 選んだ語に、間の場所の ｜ を入れた字（例: 猫が｜一匹）
function gapText(i) { const at = placesOf(i); return [...(i.span?.text || '')].map((c, n) => c + (at.includes(i.span.s + n) ? '｜' : '')).join(''); }
function renderGap() {
  document.querySelectorAll('#s-gap button').forEach(b => b.classList.toggle('on', b.dataset.g === draft.gap));
  const box = $('s-gapat-box'); if (!box) return;     // 古い index.html が残っている間（更新の途中）は描かない
  const old = draft.gap && !GAPS.includes(draft.gap);
  $('s-gap-old').hidden = !old;
  $('s-gap-old').textContent = old ? `前の版で「${draft.gap}」を選んだ指摘です。選び直さなければ、そのまま残ります。` : '';
  box.hidden = draft.gap === NO_PLACE;
  $('s-gapat-hint').innerHTML = draft.span
    ? '<b>どこの間か</b>：間の<b>すぐ前の字</b>をタップ（もう一度で外す。2か所以上も可）'
    : '<b>どこの間か</b>：先に上の文で、間の<b>前の語から後ろの語まで</b>を選んでください';
  const at = placesOf(draft);
  $('s-gapat').innerHTML = draft.span ? [...draft.span.text].map((c, n) => `<span data-p="${draft.span.s + n}" class="${at.includes(draft.span.s + n) ? 'cut' : ''}">${esc(c)}</span>`).join('') : '';
}
$('s-gapat')?.addEventListener('click', e => {
  const sp = e.target.closest('span[data-p]'); if (!sp) return;
  const k = +sp.dataset.p, at = draft.gapAt || [];
  draft.gapAt = at.includes(k) ? at.filter(x => x !== k) : [...at, k];
  renderGap();
});
document.querySelectorAll('#s-kinds button').forEach(b => b.onclick = () => { draft.kind = draft.kind === b.dataset.k ? '' : b.dataset.k; renderKind(); renderSame(); });
document.querySelectorAll('#s-gap button').forEach(b => b.onclick = () => { draft.gap = draft.gap === b.dataset.g ? '' : b.dataset.g; renderKind(); });
// 型は1字ずつ押せる（2026-12-29）。途中の字を押すと選ばれ（draft.psel）、次に押した 高 U・低 D・＊ がその字に置きかわる。⌫ ならその字だけ消える。
// ins は「この前に足す」を押したあと: 次の字は置きかえずに、その前に入る。どれも1字直したら選びを外し、また末尾に続けて入れられるようにする
// 選びは2つの欄（聞こえ方・正しい型）で1つだけ。片方に入れたらもう片方の色も外れるよう、いつも両方を描き直す
const drawPats = () => { renderPat(); renderHPat(); };
function drawPat(id, field, n) {
  const p = draft[field] || '', s = draft.psel?.f === field ? draft.psel : null;
  $(id).classList.toggle('long', p.length > 9);      // 2行に折り返す長さ
  $(id).innerHTML = p ? [...p].map((c, k) => `<b data-k="${k}" role="button" class="${s?.k === k ? (s.ins ? 'ins' : 'on') : ''}">${c === '.' ? '＊' : esc(c)}</b>`).join('') + `<small>${n}字</small>` : '（未入力）';
}
function patPut(field, c) {
  const p = draft[field] || '', s = draft.psel?.f === field ? draft.psel : null;
  draft[field] = s ? p.slice(0, s.k) + c + p.slice(s.ins ? s.k : s.k + 1) : p + c;
  draft.psel = null; drawPats();
}
function patDel(field) {
  const p = draft[field] || '', s = draft.psel?.f === field ? draft.psel : null;
  if (!s) draft[field] = p.slice(0, -1);
  else if (!s.ins) draft[field] = p.slice(0, s.k) + p.slice(s.k + 1);      // 足す途中なら、足すのをやめるだけ
  draft.psel = null; drawPats();
}
function patSet(field, p) { draft[field] = p; draft.psel = null; drawPats(); }
for (const [id, field] of [['s-pat', 'pattern'], ['s-hpat', 'heardPattern']])
  $(id).addEventListener('click', e => {
    const b = e.target.closest('b[data-k]'); if (!b || !draft) return;
    const k = +b.dataset.k, s = draft.psel;
    draft.psel = s?.f === field && s.k === k ? null : { f: field, k };     // もう一度押すと外す
    drawPats();
  });
function renderPat() { drawPat('s-pat', 'pattern', draft.pattern.length); renderSame(); }
$('p-u').onclick = () => patPut('pattern', 'U');
$('p-d').onclick = () => patPut('pattern', 'D');
// 高くても低くてもよい字（例: 「方法で」の「ほ」）。Mac には . として渡る（accent.py の「問わない拍」）
$('p-x').onclick = () => patPut('pattern', '.');
$('p-bs').onclick = () => patDel('pattern');
$('p-clr').onclick = () => patSet('pattern', '');
// 型の候補（2026-12-27）: 押すと型がまるごと入る。前に同じ語へ入れた型（ほかの講も）を先に、1字でも押してあれば、
// その続きになる型をよく使う順に。第1〜6講では、前にもあった語の 87% が前と同じ型だった
const bare = t => t.replace(/^[、。「」『』（）\s]+|[、。「」『』（）\s]+$/g, '');
function patSug(field) {
  const typed = draft[field] || '';
  const past = [...pastPats, ...issues].filter(i => i.id !== draft.id && i.kind === '抑揚' && i[field] && i[field].length > typed.length && i[field].startsWith(typed));
  const rank = l => {
    const m = new Map();
    for (const i of l) { const x = m.get(i[field]) || { p: i[field], n: 0, at: '' }; x.n++; if ((i.created || '') > x.at) x.at = i.created; m.set(i[field], x); }
    return [...m.values()].sort((a, b) => b.n - a.n || b.at.localeCompare(a.at)).map(x => x.p);
  };
  let same = [];
  if (field === 'pattern' && draft.span && anchor < 0) {
    const w = bare(draft.span.text), c = wordCore(w), tail = t => [...t].length - [...wordCore(t)].length;
    const l = past.filter(i => i.span).map(i => ({ i, t: bare(i.span.text) }));
    // 助詞だけ違う同じ語（青空の・青空が）も、助詞の字数が同じなら型は同じとみる
    same = [...new Set([...rank(l.filter(x => x.t === w).map(x => x.i)), ...rank(l.filter(x => c !== w && x.t !== w && wordCore(x.t) === c && tail(x.t) === tail(w)).map(x => x.i))])].slice(0, 3);
  }
  const more = typed ? rank(past).filter(p => !same.includes(p)).slice(0, Math.max(0, 6 - same.length)) : [];
  return [...same.map(p => ({ p, same: true })), ...more.map(p => ({ p }))];
}
function renderSug() {
  if (!draft) return;
  for (const [id, field] of [['s-pat-sug', 'pattern'], ['s-hpat-sug', 'heardPattern']]) {
    const el = $(id); if (!el) continue;      // 古い index.html が残っている間（更新の途中）
    const s = draft.psel?.f === field ? draft.psel : null;
    if (s) {      // 途中の字を選んでいる間は、候補の代わりに、いま何が起きるかを出す（段の高さは変わらない）
      el.innerHTML = s.ins ? `<span class="small"><b>${s.k + 1}字目の前</b>に足す字を押してください</span><button data-ins="0">やめる</button>`
        : `<span class="small"><b>${s.k + 1}字目</b>を 高・低 で置きかえ</span><button data-ins="1">この前に足す</button>`;
      el.scrollLeft = 0; continue;
    }
    const l = draft.kind === '抑揚' ? patSug(field) : [];
    el.innerHTML = l.length ? l.map(x => `<button data-p="${x.p}" class="${x.same ? 'same' : ''}">${x.same ? '<small>前と同じ語</small>' : ''}${x.p.replace(/\./g, '＊')}<small>${x.p.length}字</small></button>`).join('')
      : `<span class="muted small">${draft[field] ? '続きの候補はありません' : '1字押すと、よく使う型がここに出ます'}</span>`;
    el.scrollLeft = 0;
  }
}
for (const [id, field] of [['s-pat-sug', 'pattern'], ['s-hpat-sug', 'heardPattern']])
  $(id)?.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || !draft) return;
    if (b.dataset.p) patSet(field, b.dataset.p);
    else if (b.dataset.ins && draft.psel) { draft.psel = b.dataset.ins === '1' ? { ...draft.psel, ins: true } : null; drawPats(); }
  });
// いまの聞こえ方も同じ U/D ボタンで入れる（前は文字入力だった）
function renderHPat() { drawPat('s-hpat', 'heardPattern', draft.heardPattern.replace(/[^UD]/g, '').length); renderSug(); }
$('hp-u').onclick = () => patPut('heardPattern', 'U');
$('hp-d').onclick = () => patPut('heardPattern', 'D');
$('hp-bs').onclick = () => patDel('heardPattern');
$('hp-clr').onclick = () => patSet('heardPattern', '');

$('s-cancel').onclick = closeSheet;
$('sheet-bg').onclick = closeSheet;
let saving = false;
// more: 保存したあと、同じ文の新しい指摘をすぐ開く（1文に何箇所も指摘するとき）
async function saveDraft(more) {
  if (saving || !draft) return;
  draft.reading = $('s-reading').value.trim(); draft.heard = $('s-heard').value.trim();
  draft.note = $('s-note').value.trim();
  draft.allSame = $('s-allsame').checked;
  if (draft.allSame && !draft.span) { toast('「同じ語もまとめて」には、語の最初と最後の字を選んでください'); return; }
  if (!draft.kind) { toast('種類（読み・抑揚・間…）を選んでください'); return; }
  if (draft.allSame && draft.kind === '抑揚' && !draft.pattern) { toast('同じ語をまとめて直すには、「正しい型」（高 U・低 D）を入れてください', 3500); return; }
  if (draft.kind === '高さ' && !draft.level) { toast('「高すぎる」か「低すぎる」を選んでください'); return; }
  // メモに書いてあれば、それで伝わるので止めない
  if (draft.kind === '間' && !draft.note) {
    if (!draft.gap) { toast('間をどうするか（少しあける・短くする…）を選んでください'); return; }
    if (draft.gap.endsWith('あける') && !placesOf(draft).length) { toast('どこをあけるか、間のすぐ前の字をタップしてください'); return; }
  }
  saving = true;
  try {
  const u = ch.units[draft.unit];
  const now = new Date().toISOString();
  const old = draft.id ? issues.find(i => i.id === draft.id) : null;
  // 土台の案はその文の音。‹ › でほかの文に移って指摘したなら、土台は付けない
  const base = onBase() ? { baseAlt: draft.baseAlt, baseIssue: draft.baseIssue || '', baseLabel: draft.baseLabel || '' } : { baseAlt: '', baseIssue: '', baseLabel: '' };
  const orig = onOrig() ? { origOf: draft.origOf, origUnit: draft.origUnit } : null;     // 一括の確認の元の音から
  const i = Object.assign(old || { id: uid(), chapter: ch.id, created: now, stage: 'new', replies: [], verdicts: {} }, {
    unit: draft.unit, unitText: u.display, unitRead: u.read, unitKey: u.key, t0: u.t0,
    at: draft.at, kind: draft.kind, span: draft.span, reading: draft.reading, heard: draft.heard,
    pattern: draft.kind === '抑揚' ? draft.pattern : '', heardPattern: draft.kind === '抑揚' ? draft.heardPattern : '',
    gap: draft.kind === '間' ? draft.gap : '', gapAt: placesOf(draft), level: draft.kind === '高さ' ? draft.level : '', note: draft.note, allSame: !!draft.allSame, updated: now, unsent: true,
    ...base,
  });
  if (!old) i.audioId = ch.audioId;
  if (old && old.stage === 'sent') i.stage = 'new';
  await db.put('issues', i);
  if (!old) issues.push(i);
  unmark(i.unit);
  // 新しく土台の案から指摘したら、その案を採用にする
  const adopted = !old && i.baseAlt ? await adoptBase(i) : '';
  const kept = !old && orig ? await keepOrig(orig.origOf, orig.origUnit) : '';
  const said = adopted ? `土台の「${adopted}」を採用にしました。` : kept;
  // 土台のカードが採用で「済み」になって消えたら、一覧はその次のカードの先頭へ送る
  const after = adopted ? cardsAfter(i.baseIssue) : [];
  if (more) {
    const at = draft.at;
    markDots(); renderIssues(); if (adopted) toNextIfGone(i.baseIssue, after);
    // 同じ案の音で続けて指摘するので、土台はそのまま引き継ぐ
    openSheet({ unit: i.unit, at, ...(i.baseAlt ? { ...base, baseUnit: i.unit } : {}), ...(orig || {}) });
    toast(`${old ? '直しました' : '保存しました'}。${said}同じ文の別の箇所を選んでください`, said ? 4500 : 2600);
    return;
  }
  closeSheet(); markDots(); renderIssues(); if (adopted) toNextIfGone(i.baseIssue, after);
  if (filter === 'marked' && !$('v-issues').hidden) toFirstMarked();
  toast(old ? '直しました' : said ? `指摘を保存し、${said}${adopted ? '\nMacに渡すと、この案の音から作り直します' : ''}` : filter === 'marked' && !$('v-issues').hidden ? '指摘を保存しました。「対応中」に移りました' : '指摘を保存しました（「指摘」タブ → Macに渡す）', said ? 5000 : 2600);
  } finally { saving = false; }
}
$('s-save').onclick = () => saveDraft(false);
$('s-more').onclick = () => saveDraft(true);
$('s-delete').onclick = async () => {
  if (!confirm('この指摘を消しますか？')) return;
  await db.del('issues', draft.id);
  for (const a of alts.get(draft.id) || []) await db.del('alts', a.id);
  issues = issues.filter(i => i.id !== draft.id); alts.delete(draft.id);
  closeSheet(); markDots(); renderIssues();
};

// ---------------------------------------------------------------- 指摘の一覧
// 指摘前・対応中・済み・すべて は、それぞれ自分のスクロール位置を覚えておく（講ごと、アプリを開いている間）
const issueScroll = {};
const scrollKey = f => (ch?.id || '') + '|' + f;
function saveIssueScroll() { issueScroll[scrollKey(filter)] = scroller.scrollTop; }
// 指摘前だけは覚えた位置に戻さない: 指摘するとカードが消えて一覧が縮むので、覚えた位置は次のカードの途中や
// もっと下になる。指摘前に戻ったら（帯の切り替え・「指摘」タブ・指摘の保存のあと）いつも先頭のカードから（2026-12-17）
function restoreIssueScroll() { if (filter === 'marked') toFirstMarked(); else scroller.scrollTo(0, issueScroll[scrollKey(filter)] || 0); }
// el の頭を枠の上端（見出しのすぐ下）に合わせるときの送り位置
const scrollTopOf = el => Math.max(0, el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 8);
function toFirstMarked() {
  const el = $('issues').querySelector(':scope > .mcard');
  scroller.scrollTo(0, el ? scrollTopOf(el) : 0);
}
document.querySelectorAll('#filter button').forEach(b => b.onclick = () => {
  if (b.dataset.f === filter) return;
  saveIssueScroll();
  filter = b.dataset.f;
  document.querySelectorAll('#filter button').forEach(x => x.classList.toggle('on', x === b));
  renderIssues();
  restoreIssueScroll();
});

function describe(i) {
  const w = i.span ? `「${esc(i.span.text)}」` : '';
  const out = [];
  if (i.kind === '読み') out.push(`読み${w}${i.reading ? ' → <b>' + esc(i.reading) + '</b>' : ''}${i.heard ? `（聞こえ: ${esc(i.heard)}）` : ''}`);
  else if (i.kind === '抑揚') out.push(`抑揚${w}${i.pattern ? ' → <b>' + esc(i.pattern.replace(/\./g, '＊')) + '</b>' : ''}${i.heardPattern ? `（聞こえ: ${esc(i.heardPattern)}）` : ''}`);
  else if (i.kind === '間') out.push(`間${i.span ? `「${esc(gapText(i))}」` : ''}${i.gap ? '：<b>' + esc(i.gap) + '</b>' : ''}`);
  else if (i.kind === '高さ') out.push(`音の高さ${w || '（文全体）'}${i.level ? `：${i.level === '下げる' ? '高すぎる' : '低すぎる'} → <b>${esc(i.level)}</b>` : ''}`);
  else out.push(`${esc(i.kind === '語尾' ? '語尾の切れ' : i.kind === '崩れ' ? '音の崩れ' : i.kind)}${w}`);
  if (i.baseAlt) out.push(`<span class="muted small">土台: ${esc(i.baseLabel || i.baseAlt)}</span>`);
  if (i.allSame) out.push('<span class="tag">この文以降の同じ語もまとめて</span>');
  if (i.note) out.push(esc(i.note));
  return out.join('<br>');
}
function markText(i) {
  const chars = [...i.unitText];
  if (!i.span) return esc(i.unitText);
  return esc(chars.slice(0, i.span.s).join('')) + '<mark>' + esc(chars.slice(i.span.s, i.span.e + 1).join('')) + '</mark>' + esc(chars.slice(i.span.e + 1).join(''));
}

// 評価（各案）と最終判断（どれか一つ／全部不採用）は別のもの。
// 案の ◎○△× は文全体の総合評価。その下に、指摘箇所ごとの ◎○△×（意味は同じ、記号だけ）を付ける（2026-12-10）。
const RATE = [['good', '◎ 良い'], ['ok', '○ 可'], ['close', '△ 惜しい'], ['reject', '× 不可']];
const SPOT = [['good', '◎'], ['ok', '○'], ['close', '△'], ['reject', '×']];
const SPOT_WORD = { good: '◎', ok: '○', close: '△', reject: '×' };
function normIssue(i) {
  i.verdicts = i.verdicts || {};
  for (const v of Object.values(i.verdicts)) if (v.v === 'adopt') v.v = 'good';   // 前の版の「採用」
  if (!i.decision && i.resolution?.startsWith('adopt:')) i.decision = { choice: i.resolution.slice(6) };
  // 前の版の語ごとの評価は 良い（ok）／だめ（ng）の二つだった → ◎／× と読む（ok はいまは ○可 なので、印を付けて一度だけ直す）
  if (i.spots && !i.spots4) {
    for (const m of Object.values(i.spots)) for (const k in m) m[k] = m[k] === 'ok' ? 'good' : m[k] === 'ng' ? 'reject' : m[k];
    i.spots4 = true;
  }
}
const groupOf = i => (i.group || [i.id]).map(id => issues.find(x => x.id === id)).filter(Boolean);

// 別の文の指摘 lead を一括でこの文（text）に当てたとき、当てた語はどの指摘の語か。
// まとめた案では一括の確認が代表の指摘に付くが、当てた語は仲間の指摘の語のことがある（第6講 #1: 代表は「第6講」、当てたのは「ゴルゴタの」）。
// この文にある語を選び（「この文以降の同じ語も」の付いたものを先に）、どれも無ければ代表の語のまま（「開悟と」を「開悟を」の文に当てたときなど）。
// also は、代表の名前で付けてあった前の評価も読むため
function farWords(lead, text) {
  const has = groupOf(lead).filter(g => g.span?.text && text.includes(g.span.text));
  const same = has.filter(g => g.allSame);
  const hit = same.length ? same : has;
  if (!hit.length) return [{ g: lead, also: [] }];
  return hit.map((g, n) => ({ g, also: n === 0 && !hit.includes(lead) ? [lead.id] : [] }));
}

// この文の指摘箇所: 案ごとに部分評価を付ける所。文は丸ごと作り直すので、前に直した所が崩れることがある。
// そこで、その文でこれまでに指摘した所を全部並べる（同じ所・同じ種類は新しい指摘だけ）。ほかの文の指摘でも、
// 一括の確認でこの文に当てて採った語や、土台にした一括の音の語は、この文の中で探して入れる。並びは文に出てくる順。
// 戻り値: [{ g: 指摘, ids: [g.id, 同じ所の古い指摘のid…], s, e, foreign }]
function sentenceSpots(k, extra = []) {
  const chars = [...(ch.units[k]?.display || '')];
  const text = chars.join('');
  const cand = [];
  for (const g of issues) if (g.unit === k) cand.push({ g, s: g.span ? g.span.s : 1e9, e: g.span ? g.span.e : 1e9, foreign: false });
  const far = new Set(extra.filter(g => g && g.unit !== k));
  for (const g of issues) {
    if (g.unit === k) continue;
    if (Object.entries(picksOf(g)).some(([u, c]) => +u === k && c !== 'orig')) far.add(g);
  }
  for (const g of issues) if (g.unit === k && g.baseIssue) { const b = issues.find(x => x.id === g.baseIssue); if (b && b.unit !== k) far.add(b); }
  // 一括の案が「この文ではどこを直したか」を持っていれば、その字をそのまま使う（「青空の」の指摘で直した「青空が」など。2026-12-27）
  // 指摘した文のカード（unit が k）にも、ほかのカードの語を一緒に直した音が来ることがある
  const known = new Set(), done = new Set();
  const leads = new Set([...extra.filter(Boolean), ...far, ...issues.filter(g => (picksOf(g)[k] || 'orig') !== 'orig')]);
  for (const lead of leads) for (const a of alts.get(lead.id) || []) if (a.batch && a.unit === k) for (const x of a.spots || []) {
    known.add(lead.id);
    const g = issues.find(z => z.id === x.issue); if (!g || g.unit === k || done.has(g.id)) continue;
    done.add(g.id); cand.push({ g, s: x.s, e: x.e, foreign: true, text: x.text });
  }
  for (const lead of far) if (!known.has(lead.id)) for (const { g, also } of farWords(lead, text)) {
    const t = g.span?.text || '', p = t ? text.indexOf(t) : -1;
    const s = p >= 0 ? [...text.slice(0, p)].length : 1e9;
    cand.push({ g, s, e: p >= 0 ? s + [...t].length - 1 : 1e9, foreign: true, also });
  }
  // 同じ所・同じ種類は、いちばん新しい指摘にまとめる（行ったり来たりで同じ語を二度指摘した前の版のため）
  const key = x => x.s < 1e9 ? `${x.s}|${x.e}|${x.g.kind}` : `-|${x.g.kind}|${x.foreign ? x.g.span?.text : ''}`;
  const m = new Map();
  for (const x of cand.sort((a, b) => (b.g.created || '').localeCompare(a.g.created || ''))) {
    const kk = key(x);
    const ids = [x.g.id, ...(x.also || [])];
    if (m.has(kk)) m.get(kk).ids.push(...ids); else m.set(kk, { ...x, ids });
  }
  return [...m.values()].sort((a, b) => a.s - b.s || a.e - b.e || (a.g.created || '').localeCompare(b.g.created || ''));
}
const KIND_SHORT = { 語尾: '語尾の切れ', 崩れ: '音の崩れ' };
function spotLabel(x) {
  const t = x.text || x.g.span?.text;
  const kind = KIND_SHORT[x.g.kind] || x.g.kind;
  if (!t) return x.g.kind === '高さ' ? '文全体の高さ' : esc(kind);
  return `「${esc(t)}」${x.g.kind !== '抑揚' ? `<small>${esc(kind)}</small>` : ''}${x.foreign ? '<small>一括</small>' : ''}`;
}
// 案 a の、箇所ごとの評価。i.spots[案のid][指摘のid] = 'good'|'ok'|'close'|'reject'（古い同じ所の指摘に付けた評価も読む）
const spotVal = (i, a, x) => { const sp = (i.spots || {})[a.id] || {}; return x.ids.map(id => sp[id]).find(Boolean) || ''; };
function spotsHtml(i, a, spots, head = true) {
  if (!spots.length) return '';
  const mine = new Set(groupOf(i).map(g => g.id));
  return `<div class="spots">${head ? '<div class="vh">指摘箇所の評価<span>（文の順）</span></div>' : ''}${spots.map(x => {
    const cur = spotVal(i, a, x);
    return `<div class="spot${x.ids.some(id => mine.has(id)) ? ' mine' : ''}"><span class="sl">${spotLabel(x)}</span>${SPOT.map(([k, t]) => `<button data-spot="${x.g.id}" data-sv="${k}" class="${cur === k ? 'on' : ''}">${t}</button>`).join('')}</div>`;
  }).join('')}</div>`;
}
// 案へのコメントは、押したら欄を開く（書いてあれば開いたまま）。使うことが減ったので、ふだんは畳む（2026-12-27）
const noteOpen = new Set();
function proposalsHtml(i, as) {
  const d = i.decision || {};
  // 返事ごと（何回目の案か）に見出しを付ける。最終判断は各案の行の「これにする」で選ぶ
  // （前は下に「案1にする」を並べていたが、回をまたぐと同じ名前が並び、別の回の案1を選んでしまった）
  const rounds = [...new Set(as.map(a => a.created || ''))];
  let prev = null;
  const spots = sentenceSpots(i.unit);
  const rows = as.map(a => {
    const v = i.verdicts[a.id] || {};
    const r = a.created || '';
    const hdr = rounds.length > 1 && r !== prev ? `<div class="round">${rounds.indexOf(r) + 1}回目の案${rounds.indexOf(r) === rounds.length - 1 ? '（最新）' : ''}</div>` : '';
    prev = r;
    return `${hdr}<div class="alt" data-alt="${a.id}">
      <div class="arow"><button class="pbtn" data-act="alt">▶</button>
        <div class="al"><div class="lbl">${esc(a.label)}</div>${a.note ? `<div class="muted small">${esc(a.note)}</div>` : ''}</div>
        ${v.note || noteOpen.has(a.id) ? '' : '<button data-act="note" class="note-btn">コメント</button>'}</div>
      <div class="vh">文全体の評価</div>
      <div class="verdicts">${RATE.map(([k, t]) => `<button data-v="${k}" class="${v.v === k ? 'on' : ''}">${t}</button>`).join('')}</div>
      ${spotsHtml(i, a, spots)}
      ${v.note || noteOpen.has(a.id) ? `<input data-act="vnote" placeholder="この案へのコメント" value="${esc(v.note || '')}">` : ''}
      <div class="choices two"><button data-choice="${a.id}" class="${d.choice === a.id ? 'on' : ''}">${d.choice === a.id ? '★ この案に決めた' : 'この案にする'}</button><button data-act="onbase" class="onbase">この案の音で、<wbr>ほかの所を指摘</button></div>
    </div>`;
  }).join('');
  const chosen = as.find(a => a.id === d.choice);
  const roundOf = a => rounds.length > 1 ? `${rounds.indexOf(a.created || '') + 1}回目の` : '';
  const choices = `<div class="muted small" style="flex:1 1 100%">${chosen ? `決めた案: ${esc(roundOf(chosen) + chosen.label)}` : d.choice === 'none' ? '' : 'まだ決めていません。採る案の「この案にする」を押すか、'}</div>`
    + `<button data-choice="none" class="none ${d.choice === 'none' ? 'on' : ''}">全部不採用</button>`;
  const past = (i.pastDecisions || []).filter(p => p.instruction).map(p => `<div class="muted small">前に出した指示: ${esc(p.instruction)}</div>`).join('');
  const grp = groupOf(i);
  return `<div class="props">
    <div class="props-h">${grp.length > 1 ? `この文の指摘 ${grp.length} 件（${grp.map(g => esc(g.span?.text || g.kind)).join('・')}）をまとめた案 ${as.length} 案` : `提案 ${as.length} 案`}</div>
    <p class="muted small">案ごとに ◎良い ○可 △惜しい ×不可 を付けてください。文全体を ◎ にすると、まだ付けていない指摘箇所も ◎ になります。${spots.length > 1 ? '前に直した所も並びます（崩れていたら × に）。' : ''}</p>
    <div class="arow orig"><button class="pbtn" data-act="orig">▶</button><div class="lbl">元の音</div></div>
    ${rows}
    <div class="decide">
      <div class="props-h">最終判断</div>
      <div class="choices">${choices}</div>
      ${d.choice === 'none' ? `<textarea data-act="instr" rows="3" placeholder="新しい指示（どう直してほしいか。例: 「の」を上げたまま、もう少しゆっくり）">${esc(d.instruction || '')}</textarea>` : ''}
      ${past}
    </div>
  </div>`;
}

// 一括の確認: この文より後ろの同じ語を同じ直し方で直した文を並べる。
// 各案の評価（◎○△×、Mac への手がかり）と、その文で何を採るか（元のまま／案のどれか）は別に付ける。
// 畳んだ所（触っていない文・前の回の案・ほかの文）を開いたか。評価を押すと一覧を描き直すので、覚えておく
const foldOpen = new Map();
$('issues').addEventListener('toggle', e => { const d = e.target; if (d.dataset?.fold && d.isConnected) foldOpen.set(d.dataset.fold, d.open); }, true);
function foldAttr(key, def) {
  if (!foldOpen.has(key)) foldOpen.set(key, !!def);     // 初めに決めた開け閉めを保つ（採用を押した途端に閉じて、画面が動かないように）
  return `data-fold="${key}"${foldOpen.get(key) ? ' open' : ''}`;
}
const skippedOf = i => (i.replies || []).flatMap(r => r.skipped || []);
// 同じ文に案が複数あるとき（作り直しを重ねたときなど）は、文を1回だけ出して案をその下に並べる
function batchGroups(bat) {
  const m = new Map();
  for (const a of bat) { if (!m.has(a.unit)) m.set(a.unit, []); m.get(a.unit).push(a); }
  return [...m.entries()].sort((x, y) => x[0] - y[0]);
}
// 文ごとの採用: i.bpick[文の番号] = 案のid | 'orig' | 'none'（全部不採用＝その文だけ作り直す。指示は i.bredo[文の番号]）。前の版（○ が採用を兼ねていた）は ○ の案を採用として読む
function picksOf(i) {
  if (i.bpick) return i.bpick;
  const p = {};
  for (const a of (alts.get(i.id) || [])) if (a.batch && i.verdicts?.[a.id]?.v === 'good' && p[a.unit] == null) p[a.unit] = a.id;
  return p;
}
// 一括の確認の「元」（いまの講のその文の音）も、案と同じく評価と「この音で、ほかの所を指摘」ができる（2026-12-18）。
// 元の音も良いので「元のまま」を採る文があるため。評価は verdicts / spots に 'orig:文の番号' の名前で入る（案のidと並ぶ）
const ORIG = 'orig:';
const origAlt = k => ({ id: ORIG + k, unit: k, batch: true, orig: true, label: `元の音（#${k + 1}）` });
function batchHtml(i, bat) {
  const groups = batchGroups(bat);
  const pk = picksOf(i);
  const rated = gs => gs.filter(([k]) => pk[k] && pk[k] !== 'none').length;
  const asked = groups.filter(([k]) => pk[k] === 'none').length;
  const unitHtml = ([k, as]) => {
    const u = ch.units[k];
    const spots = sentenceSpots(k, [i]);
    // 元・新（案1…）の評価の段。pb は左の ▶ の丸（元はいまの講のその文を鳴らす）
    // 案が3つ並んでも長くならないように、「この音で、ほかの所を指摘」は名前の右、指摘箇所の見出しは初めの「元」にだけ出す
    const blk = (a, head, note, pb) => {
      const v = i.verdicts[a.id] || {};
      return `<div class="balt${a.orig ? ' borig' : ''}" data-alt="${a.id}">
        <div class="bhead"><span class="lbl">${head}</span><button data-act="onbase" class="note-btn">この音で、ほかの所を指摘</button></div>
        ${note ? `<div class="small muted bnote">${esc(note)}</div>` : ''}
        <div class="arow">${pb}
          <div class="verdicts" style="flex:1;margin-top:0">${RATE.map(([kk, t]) => `<button data-v="${kk}" class="${v.v === kk ? 'on' : ''}">${t}</button>`).join('')}</div></div>
        ${spotsHtml(i, a, spots, !!a.orig)}
        ${v.v === 'close' || v.v === 'reject' || v.note ? `<input data-act="vnote" placeholder="どこがだめか（任意）" value="${esc(v.note || '')}">` : ''}
      </div>`;
    };
    // 案の番号は回をまたいで通しにする（下の「採用」に同じ名前が並ばないように）
    const altBlk = a => { const n = as.indexOf(a) + 1; return blk(a, as.length > 1 ? `案${n}` : '直した音', a.note,
      `<button class="pbtn" data-act="alt" title="直した音">${as.length > 1 ? n : '新'}</button>`); };
    const rounds = [...new Set(as.map(a => a.created || ''))];
    const last = as.filter(a => (a.created || '') === rounds.at(-1)), old = as.filter(a => !last.includes(a));
    const cands = blk(origAlt(k), '元の音', '', `<button class="pbtn" data-act="borig" data-k="${k}" title="元の音">元</button>`)
      + (old.length ? `<details class="old-alts" ${foldAttr(`${i.id}:old${rounds.length}:${k}`, old.some(a => a.id === pk[k]))}><summary class="muted small">前の回の案（案1${old.length > 1 ? `〜${old.length}` : ''}）</summary>${old.map(altBlk).join('')}</details><div class="round">${rounds.length}回目の案（最新）</div>` : '')
      + last.map(altBlk).join('');
    const opts = [['orig', '元のまま'], ...as.map((a, n) => [a.id, as.length > 1 ? `案${n + 1}` : '新']), ['none', '全部不採用（作り直す）']];
    const cls = id => [id === 'orig' || id === 'none' ? id : '', pk[k] === id ? 'on' : ''].join(' ').trim();
    const past = (i.pastRedo?.[k] || []).map(r => `<div class="muted small">前に出した指示: ${esc(r.instruction)}</div>`).join('');
    return `<div class="alt bunit">
      <div class="small muted">#${k + 1}・${fmt(u?.t0 ?? 0)}${as.length > 1 ? `・案 ${as.length} つ` : ''}</div>
      <div class="btxt">${esc(as[0].unitText || u?.display || '')}</div>
      ${cands}
      <div class="bpick"><span class="small muted">採用</span>${opts.map(([id, t]) => `<button data-bpick="${id}" data-k="${k}" class="${cls(id)}">${pk[k] === id && id !== 'none' ? '★ ' : ''}${t}</button>`).join('')}</div>
      ${pk[k] === 'none' ? `<textarea data-act="binstr" data-k="${k}" rows="2" placeholder="新しい指示（任意。例: 「の」を上げたまま、もう少しゆっくり）">${esc(i.bredo?.[k]?.instruction || '')}</textarea>
      <div class="muted small">Mac に渡すと、この文だけ作り直し、次の返事で新しい案が並びます。</div>` : ''}
      ${past}
    </div>`;
  };
  // 作り直した案が届いた文を上に出し、ほかの文は畳んだ中へ（全部決めてあれば閉じておく）。並びは採用を押しても変えない
  const newest = bat.map(a => a.created || '').sort().at(-1);
  const remade = groups.filter(([, as]) => as.some(a => (a.created || '') === newest) && as.some(a => (a.created || '') !== newest));
  const rest = groups.filter(g => !remade.includes(g));
  const rows = !remade.length ? rest.map(unitHtml).join('')
    : `<div class="props-h remade">作り直した文 ${remade.length}</div>${remade.map(unitHtml).join('')}`
      + (rest.length ? `<details class="rest-box" ${foldAttr(`${i.id}:rest${newest}`, rated(rest) < rest.length)}><summary class="muted small">ほかの文 ${rest.length}（採用を決めた ${rated(rest)}/${rest.length}）</summary>${rest.map(unitHtml).join('')}</details>` : '');
  const skl = skippedOf(i);
  const sk = skl.map(x => `<li><button data-act="borig" data-k="${x.unit}" class="small-btn" title="いまの講の音">▶</button> #${x.unit + 1} ${esc(x.text || ch.units[x.unit]?.display || '')}<span class="muted">（${esc(x.reason || '')}）</span></li>`).join('');
  const single = groups.some(([k, as]) => as.length === 1 && !pk[k]);
  return `<div class="props batch">
    ${groups.length ? `<div class="props-h">一括の確認 ${groups.length} 文（採用を決めた ${rated(groups)}/${groups.length}${asked ? `・作り直し ${asked}` : ''}）</div>
    <p class="muted small">${groups.some(([k]) => k === i.unit) ? '指摘した文と、' : ''}同じ語をまとめて直した文です。文ごとに「元」と直した音を聞き比べ、評価（ボタンの段は文全体、その下は指摘箇所ごと）と、その文で採るもの（元のまま／直した音）を別々に付けてください。どれも良くなければ「全部不採用」を押すと、その文だけ作り直します。評価は付けなくても構いません。</p>` : '<div class="props-h">同じ語のほかの文</div>'}
    ${single ? '<button data-act="ballgood" class="small-btn">採用を決めていない文のうち、案が1つの文を全部「新」にする</button>' : ''}
    ${rows}
    ${sk ? `<details class="skipped-box" ${foldAttr(`${i.id}:skipped`, skl.length <= 5)}><summary class="muted small">触っていない文 ${skl.length}（おかしければ、その文を普通に指摘してください）</summary><ul class="skipped small">${sk}</ul></details>` : ''}
  </div>`;
}

function renderIssues() {
  issues.forEach(normIssue);
  if (!ch) return;
  if (filter === 'marked') { renderMarked(); return; }
  // まとめた案の仲間（groupOf）は別のカードにせず、代表のカードの中に一行で出す
  const isMember = i => i.groupOf && i.groupOf !== i.id && issues.some(x => x.id === i.groupOf);
  const list = issues.filter(i => !isMember(i) && (filter === 'all' || (filter === 'done' ? i.stage === 'done' : i.stage !== 'done')))
    .sort((a, b) => (STAGE_RANK[b.stage] - STAGE_RANK[a.stage]) || (a.unit - b.unit));
  const unsent = issues.filter(i => i.unsent).length;
  $('send-info').textContent = (unsent ? `まだMacに渡していない変更: ${unsent} 件` : (ch.sentAt ? `最後に渡した: ${new Date(ch.sentAt).toLocaleString('ja-JP')}` : '')) + `　保存先: ${saveDir(ch)}`;
  if (!list.length) { $('issues').innerHTML = `<p class="muted card">${filter === 'done' ? '済みの指摘はありません' : '対応中の指摘はありません。本文を聞いて、気になったら「⚑ 指摘」を押してください。'}</p>`; return; }
  $('issues').innerHTML = list.map(i => {
    const as = (alts.get(i.id) || []).sort((a, b) => (a.created || '').localeCompare(b.created || '') || a.label.localeCompare(b.label, 'ja', { numeric: true }));
    const replies = (i.replies || []).filter(r => r.note).map(r => `<div class="reply">Mac: ${esc(r.note)}</div>`).join('');
    const own = as.filter(a => !a.batch), bat = as.filter(a => a.batch).sort((a, b) => a.unit - b.unit);
    const lead = i.groupOf && issues.find(x => x.id === i.groupOf);
    const altHtml = lead ? `<div class="reply">この文の指摘は、#${lead.unit + 1}「${esc(lead.span?.text || lead.kind)}」のカードの案でまとめて判断します。 <button data-act="golead" data-lead="${lead.id}" class="small-btn">まとめた案へ</button></div>`
      : (own.length ? proposalsHtml(i, own) : '') + (bat.length || skippedOf(i).length ? batchHtml(i, bat) : '');
    const old = i.audioId && i.audioId !== ch.audioId ? ' ・前の版' : '';
    const res = i.resolution === 'fixed' ? '（Macで反映済み）' : i.resolution?.startsWith('adopt:') ? '（採用した案あり）' : i.resolution === 'closed' ? '（解決にした）' : '';
    return `<div class="issue" data-id="${i.id}" data-st="${i.stage}">
      <div class="pin">
      <div class="head"><span>#${i.unit + 1}・${fmt(ch.units[i.unit]?.t0 ?? i.t0)}${old}</span><span>${STAGE[i.stage]}${i.unsent && i.stage !== 'new' ? '・未送付の変更' : ''}${res}</span></div>
      <div class="txt">${markText(i)}</div>
      </div>
      <div class="what">${describe(i)}</div>
      ${groupOf(i).filter(g => g.id !== i.id).map(g => `<div class="member"><span class="muted small">この案でまとめて判断：</span>${describe(g)} <button data-act="medit" data-mid="${g.id}" class="small-btn">直す</button></div>`).join('')}
      <div class="actions" style="margin-top:8px">
        <button data-act="orig">▶ 元の音</button><button data-act="jump">本文で見る</button><button data-act="edit">直す</button><button data-act="add">同じ文に足す</button>
        ${i.stage === 'done' ? '<button data-act="reopen">対応中に戻す</button>' : '<button data-act="close">解決にする</button>'}
      </div>
      ${replies}${altHtml}
    </div>`;
  }).join('');
}

// 指摘前: 左の印を付けた文の一覧。「⚑ 指摘」で入力し、保存すると印が消えて「対応中」に移る。
function renderMarked() {
  const ks = [...marks].sort((a, b) => a - b);
  if (!ks.length) { $('issues').innerHTML = '<p class="muted card">印の付いた文はありません。本文の左端の丸をタップすると印が付き、ここに並びます。</p>'; return; }
  $('issues').innerHTML = ks.map(k => {
    const u = ch.units[k];
    const has = issuesOn(k).length ? '<span>この文にはもう指摘があります</span>' : '<span></span>';
    return `<div class="issue mcard" data-k="${k}">
      <div class="head"><span>#${k + 1}・${fmt(u.t0)}</span>${has}</div>
      <div class="txt">${esc(u.display)}</div>
      <div class="actions" style="margin-top:8px">
        <button data-act="flag" class="flag-sm">⚑ 指摘</button><button data-act="orig">▶ この文を聞く</button><button data-act="jump">本文で見る</button><button data-act="unmark">印を消す</button>
      </div>
    </div>`;
  }).join('');
}

$('issues').addEventListener('click', async e => {
  const mc = e.target.closest('.mcard');
  if (mc) {
    const k = +mc.dataset.k, act = e.target.dataset.act;
    if (act === 'flag') { halt(audio); stopSeg(); halt(altAudio); openSheet({ unit: k, at: ch.units[k].t0 }); }
    else if (act === 'orig') {
      const btn = e.target;
      document.querySelectorAll('.playing-btn').forEach(b => b.classList.remove('playing-btn'));
      btn.classList.add('playing-btn');
      playUnit(k, () => btn.classList.remove('playing-btn'));
    }
    else if (act === 'jump') { showTab('text'); seekTo(ch.units[k].t0 + 0.01); manualScrollAt = 0; setCur(k); scrollToCur(true); updateTime(); }
    else if (act === 'unmark') unmark(k);
    return;
  }
  const card = e.target.closest('.issue'); if (!card) return;
  const i = issues.find(x => x.id === card.dataset.id); if (!i) return;
  const after = cardsAfter(i.id);
  await onIssueClick(e, i);
  toNextIfGone(i.id, after);
});
// 案に決めた・解決にした（「済み」では、対応中に戻した）ためにカードが一覧から消えたら、
// 次のカードの先頭まで送る（2026-12-16）。消えた所に留まると、次のカードの途中から見ることになる。
// 次のカードがない（最後のカードだった）ときは送らない。上の「Macに渡す」へは自分で戻る
function cardsAfter(id) {
  const ids = [...$('issues').querySelectorAll(':scope > .issue[data-id]')].map(c => c.dataset.id);
  const k = ids.indexOf(id);
  return k < 0 ? [] : ids.slice(k + 1);
}
function toNextIfGone(id, after) {
  const box = $('issues');
  if ($('v-issues').hidden || box.querySelector(`:scope > .issue[data-id="${id}"]`)) return;
  const el = after.map(x => box.querySelector(`:scope > .issue[data-id="${x}"]`)).find(Boolean);
  if (!el) return;
  scroller.scrollTo({ top: scrollTopOf(el), behavior: 'smooth' });
}
// 文全体を ◎ にしたら、まだ付けていない指摘箇所も ◎ で埋める（2026-12-27）。第4〜6講では、文全体が ◎ の案の 99% が箇所も全部 ◎ だった。
// 埋めた所は i.spotsAuto[案のid] に覚えておき、文全体の ◎ をやめたら一緒に外す（自分で押した所は触らない）
function fillSpots(i, a, v) {
  const auto = i.spotsAuto?.[a.id];
  if (auto) { for (const id of auto) delete i.spots?.[a.id]?.[id]; delete i.spotsAuto[a.id]; }
  if (v !== 'good') return;
  const add = sentenceSpots(a.unit ?? i.unit, a.batch ? [i] : []).filter(x => !spotVal(i, a, x)).map(x => x.g.id);
  if (!add.length) return;
  i.spots = i.spots || {}; i.spots4 = true;
  const sp = i.spots[a.id] = i.spots[a.id] || {};
  for (const id of add) sp[id] = 'good';
  (i.spotsAuto = i.spotsAuto || {})[a.id] = add;
}
async function onIssueClick(e, i) {
  const aid = e.target.closest('[data-alt]')?.dataset.alt;
  const a = !aid ? null : aid.startsWith(ORIG) ? origAlt(+aid.slice(ORIG.length)) : (alts.get(i.id) || []).find(x => x.id === aid);
  const act = e.target.dataset.act, v = e.target.dataset.v;
  if (act === 'orig') {
    const btn = e.target;
    document.querySelectorAll('.playing-btn').forEach(b => b.classList.remove('playing-btn'));
    btn.classList.add('playing-btn');
    playUnit(i.unit, () => btn.classList.remove('playing-btn'));
  }
  else if (act === 'jump') { showTab('text'); seekTo(ch.units[i.unit].t0 + 0.01); manualScrollAt = 0; setCur(i.unit); scrollToCur(true); updateTime(); }
  else if (act === 'edit') openSheet(i);
  else if (act === 'medit') { const m = issues.find(x => x.id === e.target.dataset.mid); if (m) openSheet(m); }
  else if (act === 'add') openSheet({ unit: i.unit, at: ch.units[i.unit]?.t0 ?? i.t0 });
  else if (act === 'alt') playAlt(a, e.target);
  else if (act === 'note' && a) { noteOpen.add(a.id); renderIssues(); $('issues').querySelector(`.issue[data-id="${i.id}"] [data-alt="${a.id}"] input[data-act="vnote"]`)?.focus(); }
  // 直した所は良いが、ほかの語（多くは直した語のすぐ後ろ）がおかしい案: その案を土台にして指摘する。
  // 講に入れて組み直すのを待たずに、次の直しを頼める（Mac は土台の案の字から作り、両方を満たす取りを探す）
  // 元の音で指摘: ふつうの新しい指摘（いまの講の音に対して）。保存すると、一括の確認のこの文は「元のまま」を採る
  else if (act === 'onbase' && a?.orig) openSheet({ unit: a.unit, at: ch.units[a.unit]?.t0 ?? i.t0, origOf: i.id, origUnit: a.unit });
  else if (act === 'onbase' && a) {
    const k = a.unit ?? i.unit;
    openSheet({ unit: k, at: ch.units[k]?.t0 ?? i.t0, baseAlt: a.id, baseIssue: i.id, baseLabel: a.label + (a.batch ? '（一括の確認）' : '') });
  }
  else if (act === 'golead') { const el = $('issues').querySelector(`.issue[data-id="${e.target.dataset.lead}"]`); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); else toast('「すべて」で探してください'); }
  else if (e.target.dataset.spot && a) {
    i.spots = i.spots || {}; i.spots4 = true;     // spots4: ◎○△× の四段で付けた印（前の版の 良い/だめ と区別する）
    const sp = i.spots[a.id] = i.spots[a.id] || {};
    const g = e.target.dataset.spot, sv = e.target.dataset.sv;
    const x = sentenceSpots(a.unit ?? i.unit, a.batch ? [i] : []).find(x => x.g.id === g) || { ids: [g] };
    const cur = spotVal(i, a, x);
    for (const id of x.ids) delete sp[id];        // 同じ所の古い指摘に付けた評価は、いまの指摘に移す
    if (i.spotsAuto?.[a.id]) i.spotsAuto[a.id] = i.spotsAuto[a.id].filter(id => !x.ids.includes(id));     // 自分で押した所は、もう「埋めた所」ではない
    if (cur !== sv) sp[g] = sv;
    await touch(i);
  }
  else if (act === 'borig') {
    const btn = e.target; halt(altAudio);
    document.querySelectorAll('.playing-btn').forEach(b => b.classList.remove('playing-btn'));
    btn.classList.add('playing-btn');
    playUnit(+btn.dataset.k, () => btn.classList.remove('playing-btn'));
  }
  else if (act === 'ballgood') {
    // 案が1つだけで、まだ採用を決めていない文を「新」にする（評価は付けない）
    i.bpick = { ...picksOf(i) };
    for (const [k, as] of batchGroups((alts.get(i.id) || []).filter(x => x.batch)))
      if (as.length === 1 && !i.bpick[k]) i.bpick[k] = as[0].id;
    i.bpickAt = new Date().toISOString();
    await touch(i);
  }
  else if (e.target.dataset.bpick) {
    const k = +e.target.dataset.k, c = e.target.dataset.bpick;
    i.bpick = { ...picksOf(i) };
    if (i.bpick[k] === c) delete i.bpick[k]; else i.bpick[k] = c;
    i.bpickAt = new Date().toISOString();
    if (i.bpick[k] === 'none') (i.bredo = i.bredo || {})[k] = { instruction: i.bredo?.[k]?.instruction || '', at: i.bpickAt };
    await touch(i);
  }
  else if (act === 'close') { i.stage = 'done'; i.resolution = i.resolution || 'closed'; await touch(i); }
  else if (act === 'reopen') { i.stage = (alts.get(i.id) || []).length ? 'answered' : 'new'; i.resolution = null; i.decision = null; await touch(i); }
  else if (v && a) {
    const cur = i.verdicts[a.id] || {};
    cur.v = cur.v === v ? '' : v; cur.at = new Date().toISOString();
    // 一括の確認では、評価を変える前に、前の版の「○＝採用」を採用として残しておく
    if (a.batch && !i.bpick) i.bpick = { ...picksOf(i) };
    i.verdicts[a.id] = cur;
    fillSpots(i, a, cur.v);
    await touch(i);
  } else if (e.target.dataset.choice) {
    const c = e.target.dataset.choice;
    // 押し間違いを防ぐ: 案に決めるときだけ確かめる（取り消し・全部不採用はそのまま）。
    // 指摘箇所に △・× を付けた案なら、それも並べる（前に直した所が崩れたまま講に入らないように）
    if (c !== 'none' && i.decision?.choice !== c) {
      const a = (alts.get(i.id) || []).find(x => x.id === c);
      const bad = a ? sentenceSpots(i.unit).filter(x => ['close', 'reject'].includes(spotVal(i, a, x))) : [];
      const warn = bad.length ? `\n\n指摘箇所に △・× があります: ${bad.map(x => `「${x.g.span?.text || x.g.kind}」${SPOT_WORD[spotVal(i, a, x)]}`).join(' ')}` : '';
      if (!confirm(`「${a ? a.label : 'この案'}」に決めますか？\nMac に渡すと、この案が講に入ります。${warn}`)) return;
    }
    await decide(i, c);
    await touch(i);
    if (c === 'none' && i.decision) $('issues').querySelector(`.issue[data-id="${i.id}"] textarea`)?.focus();
  }
}
$('issues').addEventListener('change', async e => {
  const act = e.target.dataset.act;
  if (act === 'instr') {
    const i = issues.find(x => x.id === e.target.closest('.issue').dataset.id);
    if (!i.decision) return;
    i.decision.instruction = e.target.value.trim(); i.decision.at = new Date().toISOString();
    i.unsent = true; i.updated = new Date().toISOString();
    await db.put('issues', i);
    // まとめた案の仲間にも同じ指示を写す（写さないと、仲間だけ「指示が空」に見える）
    for (const g of groupOf(i)) {
      if (g.id === i.id || g.decision?.choice !== 'none') continue;
      g.decision.instruction = i.decision.instruction; g.decision.at = i.decision.at;
      g.unsent = true; g.updated = i.updated; await db.put('issues', g);
    }
    $('send-info').textContent = `まだMacに渡していない変更: ${issues.filter(x => x.unsent).length} 件　保存先: ${saveDir(ch)}`;
    return;
  }
  if (act === 'binstr') {     // 一括の確認で全部不採用にした文への、新しい指示
    const i = issues.find(x => x.id === e.target.closest('.issue').dataset.id), k = +e.target.dataset.k;
    if (i.bpick?.[k] !== 'none') return;
    i.unsent = true; i.updated = new Date().toISOString();
    (i.bredo = i.bredo || {})[k] = { instruction: e.target.value.trim(), at: i.updated };
    await db.put('issues', i);
    $('send-info').textContent = `まだMacに渡していない変更: ${issues.filter(x => x.unsent).length} 件　保存先: ${saveDir(ch)}`;
    return;
  }
  if (act !== 'vnote') return;
  const i = issues.find(x => x.id === e.target.closest('.issue').dataset.id);
  const id = e.target.closest('[data-alt]').dataset.alt;
  i.verdicts = i.verdicts || {};
  i.verdicts[id] = Object.assign(i.verdicts[id] || {}, { note: e.target.value.trim(), at: new Date().toISOString() });
  i.unsent = true; i.updated = new Date().toISOString();
  await db.put('issues', i);
  $('send-info').textContent = `まだMacに渡していない変更: ${issues.filter(x => x.unsent).length} 件　保存先: ${saveDir(ch)}`;
});
async function touch(i) { i.unsent = true; i.updated = new Date().toISOString(); await db.put('issues', i); markDots(); renderIssues(); }

// 最終判断: c は案のid か 'none'（全部不採用）。いまと同じものを渡すと取り消し。
// まとめた案なら、同じ文のほかの指摘も同じ判断にする
async function decide(i, c) {
  const now = new Date().toISOString();
  if (i.decision?.choice === c) { i.decision = null; i.stage = 'answered'; i.resolution = null; }
  else {
    i.decision = { choice: c, instruction: c === 'none' ? (i.decision?.instruction || '') : '', at: now };
    if (c === 'none') { i.stage = 'answered'; i.resolution = null; }
    else { i.stage = 'done'; i.resolution = 'adopt:' + c; }
  }
  for (const g of groupOf(i)) {
    if (g.id === i.id) continue;
    g.decision = i.decision ? { ...i.decision, via: i.id } : null; g.stage = i.stage; g.resolution = i.resolution;
    g.unsent = true; g.updated = now; await db.put('issues', g);
  }
  i.unsent = true; i.updated = now; await db.put('issues', i);
}

// 「この案の音で、ほかの所を指摘」を保存したら、土台の案を採用にする（2026-12-10）。
// その案を採る前提でほかの所を指摘しているので、戻って「この案にする」を押さなくてよい。
// 一括の確認の音なら、その文の採用をその音にする。返り値は採用した案の名前（もう採用済みなら空）
// 一括の確認の元の音から指摘したら、その文の採用を「元のまま」にする。返り値は知らせる文（もう元のままなら空）
async function keepOrig(id, k) {
  const A = issues.find(x => x.id === id); if (!A) return '';
  const pk = picksOf(A);
  if (pk[k] === 'orig') return '';
  A.bpick = { ...pk, [k]: 'orig' }; A.bpickAt = new Date().toISOString();
  A.unsent = true; A.updated = A.bpickAt; await db.put('issues', A);
  return `一括の確認 #${k + 1} の採用を「元のまま」にしました。`;
}
async function adoptBase(b) {
  const A = issues.find(x => x.id === b.baseIssue);
  const a = A && (alts.get(A.id) || []).find(x => x.id === b.baseAlt);
  if (!a) return '';
  if (a.batch) {
    const pk = picksOf(A);
    if (pk[a.unit] === a.id) return '';
    A.bpick = { ...pk, [a.unit]: a.id }; A.bpickAt = new Date().toISOString();
    A.unsent = true; A.updated = A.bpickAt; await db.put('issues', A);
    return `一括の確認 #${a.unit + 1} の音`;
  }
  if (A.decision?.choice === a.id) return '';
  await decide(A, a.id);
  return a.label;
}

$('passed').onchange = async e => {
  ch.passed = e.target.checked; ch.passedChanged = true;
  const now = new Date().toISOString();
  if (ch.passed) {
    ch.passedAt = now;
    // 最初の合格の日（進み具合の「済みの累積」と「最初の合格まで」は、この日で止める）。外しても、付け直しても変えない
    if (!ch.firstPassedAt) ch.firstPassedAt = now;
  } else {
    // 外しても最初の合格の日は残す（指摘が見つかって合格を外した講も、グラフは最初の合格まで。2026-12-20）。
    // 付けてから 1 分以内に外したときだけ、押し間違いとみなして消す
    if (ch.firstPassedAt && ch.firstPassedAt === ch.passedAt && new Date(now) - new Date(ch.firstPassedAt) < 60e3) delete ch.firstPassedAt;
    else if (!ch.firstPassedAt) {   // 前の版で付けた合格: その日（日を持たなければ、最後に済みになった日）を最初の合格の日にする
      const p = ch.passedAt || issues.map(doneAt).filter(Boolean).sort().at(-1);
      if (p) ch.firstPassedAt = p;
    }
    delete ch.passedAt;
  }
  await db.put('chapters', ch);
};

// ---------------------------------------------------------------- Macに渡す
// 保存先: 修正作業 / GA104(高橋巖) / 第1講（Macが講の json に書いた folder）
const saveDir = c => ['修正作業', ...(c.folder ? c.folder.split('/') : [])].join(' / ');
$('send').onclick = async () => {
  const name = `指摘_${ch.id}.json`;
  // 指示の有無は、まとめた案なら代表のカードの指示で見る（仲間のカードには指示の欄が無い）
  const instrOf = i => { const lead = i.decision?.via && issues.find(x => x.id === i.decision.via); return (lead?.decision?.instruction || i.decision?.instruction || '').trim(); };
  const noInstr = issues.filter(i => i.decision?.choice === 'none' && !instrOf(i) && !(i.decision.via && noInstrLead(i)));
  function noInstrLead(i) { return issues.some(x => x.id === i.decision.via && x.decision?.choice === 'none' && !instrOf(x)); }
  if (noInstr.length) {
    const lines = noInstr.slice(0, 12).map(i => {
      const w = i.span ? `「${i.span.text}」` : '';
      const n = groupOf(i).length > 1 ? `（まとめた案 ${groupOf(i).length} 件）` : '';
      return `・#${i.unit + 1}（${fmt(ch.units[i.unit]?.t0 ?? i.t0)}） ${i.kind}${w}${n}`;
    }).join('\n') + (noInstr.length > 12 ? `\n…ほか ${noInstr.length - 12} 件` : '');
    if (!confirm(`「全部不採用」で新しい指示が空の指摘が ${noInstr.length} 件あります。\n\n${lines}\n\nこのまま渡しますか？（「キャンセル」で戻ると、最初の1件のカードを開きます）`)) {
      const first = noInstr[0];
      const el = $('issues').querySelector(`.issue[data-id="${first.id}"]`) || $('issues').querySelector(`.issue[data-id="${first.decision?.via}"]`);
      if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1600); el.querySelector('textarea')?.focus(); }
      return;
    }
  }
  // 渡したあとの段階で書き出す（Macが読む時点では「返事待ち」になっているので）
  const nextStage = i => !i.unsent ? i.stage
    : (i.stage === 'new' || (i.stage === 'answered' && (i.decision?.choice === 'none' || Object.keys(picksOf(i)).length || Object.values(i.verdicts || {}).some(v => v.v || v.note)))) ? 'sent' : i.stage;
  issues.forEach(normIssue);
  // 文ごとの指摘箇所（アプリが部分評価に並べる順）。まだ片づいていない指摘の文だけ
  const spotUnits = {};
  for (const i of issues) {
    if (i.stage === 'done' && !i.unsent) continue;
    if (spotUnits[i.unit] == null) spotUnits[i.unit] = sentenceSpots(i.unit);
  }
  const out = {
    format: 'tts-review/feedback', version: 1, exportedAt: new Date().toISOString(),
    spotScale: 4,     // verdicts[].spots の値は good|ok|close|reject（◎○△×）。無ければ前の版の ok=良い／ng=だめ
    chapter: { id: ch.id, title: ch.title, audioId: ch.audioId, passed: !!ch.passed },
    settings: { delay: settings.delay },
    ...(db.load('plog', []).length ? { playLog: db.load('plog', []) } : {}),
    sentenceSpots: Object.entries(spotUnits).filter(([, sp]) => sp.length).map(([u, sp]) => ({
      unit: +u, spots: sp.map(x => ({ issue: x.g.id, also: x.ids.slice(1), s: x.s < 1e9 ? x.s : null, e: x.e < 1e9 ? x.e : null, text: x.g.span?.text || '', kind: x.g.kind, foreign: x.foreign })),
    })),
    issues: issues.map(i => ({
      id: i.id, fresh: !!i.unsent, stage: nextStage(i), resolution: i.resolution || null,
      unit: i.unit, unitKey: i.unitKey, unitText: i.unitText, unitRead: i.unitRead, audioId: i.audioId,
      t0: ch.units[i.unit]?.t0 ?? i.t0, at: i.at, kind: i.kind, span: i.span,
      reading: i.reading, heard: i.heard, pattern: i.pattern, heardPattern: i.heardPattern, gap: i.gap,
      ...(placesOf(i).length ? { gapAt: placesOf(i), gapText: gapText(i) } : {}),
      ...(i.level ? { level: i.level } : {}),
      note: i.note, allSame: !!i.allSame, created: i.created, updated: i.updated,
      ...(i.baseAlt ? { baseAlt: i.baseAlt, baseIssue: i.baseIssue } : {}),
      verdicts: [...new Set([...Object.keys(i.verdicts || {}), ...Object.keys(i.spots || {})])]
        .map(alt => ({ alt, v: (i.verdicts || {})[alt] || {}, sp: Object.fromEntries(Object.entries((i.spots || {})[alt] || {}).filter(([, x]) => x)) }))
        .filter(({ v, sp }) => v.v || v.note || Object.keys(sp).length)
        .map(({ alt, v, sp }) => ({ alt, verdict: v.v || '', note: v.note || '', at: v.at, ...(Object.keys(sp).length ? { spots: sp } : {}), ...(i.spotsAuto?.[alt]?.length ? { spotsAuto: i.spotsAuto[alt] } : {}) })),
      group: i.group || null, groupOf: i.groupOf || null,
      ...((alts.get(i.id) || []).some(a => a.batch) ? { batchPicks: Object.entries(picksOf(i)).map(([unit, choice]) => ({ unit: +unit, choice, ...(choice === 'none' ? { instruction: i.bredo?.[unit]?.instruction || '', at: i.bredo?.[unit]?.at || i.bpickAt } : {}) })) } : {}),
      decision: i.decision ? { choice: i.decision.choice, instruction: i.decision.instruction || '', at: i.decision.at } : null,
      replies: (i.replies || []).map(r => r.id),
    })),
  };
  const file = new File([JSON.stringify(out, null, 1)], name, { type: 'application/json' });
  let ok = false;
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); ok = true; }
    catch (err) { if (err.name === 'AbortError') return; }
  }
  if (!ok) { const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; a.click(); ok = true; }
  for (const i of issues) {
    if (!i.unsent) continue;
    i.stage = nextStage(i); i.unsent = false;
    await db.put('issues', i);
  }
  ch.sentAt = new Date().toISOString(); await db.put('chapters', ch);
  markDots(); renderIssues();
  toast(`「ファイルに保存」→ iCloud Drive の「${saveDir(ch)}」に保存してください（同じ名前は置き換え）`, 8000);
};

// ---------------------------------------------------------------- 講を消す
$('del-ch').onclick = async () => {
  if (!confirm(`「${ch.title}」をこの端末から消しますか？\n音・指摘・代案もすべて消えます（Macの側のファイルは残ります）。`)) return;
  await wipe(ch.id);
  goHome(); toast('消しました');
};
window.addEventListener('pagehide', savePos);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { savePos(); hiddenAt = Date.now(); return; }
  // 裏から戻ってきたら、止まっている音を出し直しておく（鳴らしている途中なら触らない）
  if (!ch || !hiddenAt || Date.now() - hiddenAt < 5000 || !audio.paused || !altAudio.paused) return;
  hiddenAt = 0;
  reloadMain(false); reloadAlts();
});

// ---------------------------------------------------------------- 起動
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
(async () => {
  const gone = await tidyPre().catch(() => []);      // 前の版のときに講が届いていた下調べも、ここで片づく
  if (gone.length) toast(gone.join('\n'), 5000);
  const h = decodeURIComponent(location.hash.slice(1));
  if (h && await db.get('chapters', h)) openChapter(h); else renderHome();
})();

// ページそのものは動かさない作り（送るのは #scroll の中だけ）。それでも iPhone は、キーボードを出すときに
// ページごと上へずらし、閉じても戻さないことがある。入力が終わったとき・裏から戻ったときに元の位置へ戻す（2026-12-23）
{
  const typing = () => document.activeElement?.matches?.('textarea, input:not([type=range]):not([type=checkbox]):not([type=file])');
  const settle = () => { if (!document.hidden && !typing() && (window.visualViewport?.scale ?? 1) < 1.01) window.scrollTo(0, 0); };
  const later = () => { settle(); setTimeout(settle, 100); setTimeout(settle, 400); };   // キーボードが閉じ終わるまで少しかかる
  document.addEventListener('focusout', () => setTimeout(later));
  window.visualViewport?.addEventListener('resize', settle);
  window.addEventListener('pageshow', later);
  document.addEventListener('visibilitychange', later);
}
