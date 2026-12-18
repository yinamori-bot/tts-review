// Everything stays in this browser (IndexedDB). Nothing is sent anywhere.
// Stores: chapters (meta + units), audio (the chapter's m4a as a Blob),
//         issues (what the listener pointed out), alts (candidate takes from the Mac).
const NAME = 'tts-review', VERSION = 1;
let dbp;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(NAME, VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore('chapters', { keyPath: 'id' });
      db.createObjectStore('audio', { keyPath: 'id' });
      db.createObjectStore('issues', { keyPath: 'id' }).createIndex('chapter', 'chapter');
      db.createObjectStore('alts', { keyPath: 'id' }).createIndex('issue', 'issue');
    };
    r.onsuccess = () => { const db = r.result; db.onclose = () => { dbp = null; }; res(db); };
    r.onerror = () => { dbp = null; rej(r.error); };
  });
  return dbp;
}

function req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }

// iPhone は、アプリを裏に回すと IndexedDB とのつながりを切ることがある（「Connection to Indexed Database server lost」）。
// 切れていたら、つなぎ直して1回だけやり直す（2026-12-18）。get・put・del は何度やっても同じ結果になる
const lost = e => e && (e.name === 'InvalidStateError' || e.name === 'UnknownError' || /connection|closing/i.test(e.message || ''));
async function run(name, mode, f) {
  for (let n = 0; ; n++) {
    try { return await req(f((await open()).transaction(name, mode).objectStore(name))); }
    catch (e) { if (n || !lost(e)) throw e; dbp = null; }
  }
}

export async function get(name, key) { return run(name, 'readonly', s => s.get(key)); }
export async function all(name) { return run(name, 'readonly', s => s.getAll()); }
export async function put(name, val) { return run(name, 'readwrite', s => s.put(val)); }
export async function del(name, key) { return run(name, 'readwrite', s => s.delete(key)); }
export async function byIndex(name, index, key) { return run(name, 'readonly', s => s.index(index).getAll(key)); }

export async function persist() {
  try { if (navigator.storage?.persist) return await navigator.storage.persist(); } catch {}
  return false;
}

// Small settings and play positions live in localStorage.
const P = 'ttsr:';
export function load(k, def) { try { const v = localStorage.getItem(P + k); return v == null ? def : JSON.parse(v); } catch { return def; } }
export function save(k, v) { try { localStorage.setItem(P + k, JSON.stringify(v)); } catch {} }
