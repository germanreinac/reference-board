// Melti's cloud: your boards in one database, the same on every computer you sign in on.
//
// Everything is saved on this computer first (src/storage.js), so Melti is as quick as
// before and works with no internet. A moment later only what changed is sent: one moved
// image is one tiny message, not the whole board. Pictures are sent once, whatever happens
// to the board afterwards. What changed elsewhere arrives every few seconds, also on boards
// that are open. How two sets of changes are combined is in src/cloud-merge.js.
//
// Kept in this browser, next to the boards (the "melti-cloud" database):
//   base   what the cloud had of each thing the last time we looked
//   inbox  changes that arrived and aren't on their board yet
//   pics   each picture's fingerprint (its name in the cloud); `want`: still to download
//   kv     how far we've read, and which boards are up to date
// Each step is written down before the next, so closing Melti halfway loses nothing: it
// carries on from there.

import { CONFIG } from './cloud-config.js';
import { store, imageSaved } from './storage.js';
import { split, combine, changesOf, applyTo, renameIn, picturesOf, pictureKeys, same } from './cloud-merge.js';

const KEY = 'refboard.cloud';   // the sign-in: { access, refresh, expires, uid, email }
const BUCKET = 'pictures';
export const available = () => !!(CONFIG.url && CONFIG.key);

// ---------- Signing in ----------

const session = () => { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; } };
const keep = (s) => { try { if (s) localStorage.setItem(KEY, JSON.stringify(s)); else localStorage.removeItem(KEY); } catch {} };
export const signedIn = () => available() && !!session();
export const needsSignIn = () => available() && !!session()?.lost;
export const email = () => session()?.email || '';

function remember({ access_token, refresh_token, expires_in }) {
  let who = {};
  try { who = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))); } catch {}
  if (!who.sub) throw new Error("The sign-in didn't work. Try again.");
  keep({ access: access_token, refresh: refresh_token, expires: Date.now() + (Number(expires_in) || 3600) * 1000, uid: who.sub, email: who.email || '' });
}

// Coming back from the sign-in: the address holds it. Taken out of the address at once.
// Returns 'in', an Error, or null when this isn't a return from signing in.
export function finishSignIn() {
  const q = new URLSearchParams(location.hash.replace(/^#/, ''));
  if (!available() || !(q.has('access_token') || q.has('error_description'))) return null;
  window.history.replaceState(null, '', `${location.pathname}#/`);
  if (q.has('error_description')) return new Error(q.get('error_description'));
  try { remember(Object.fromEntries(q)); return 'in'; } catch (err) { return err; }
}

const backTo = () => encodeURIComponent(location.origin + location.pathname);
export function signInWithGoogle() { location.href = `${CONFIG.url}/auth/v1/authorize?provider=google&redirect_to=${backTo()}`; }
// Is signing in with Google set up in the cloud project?
export async function googleReady() {
  try { return !!(await (await fetch(`${CONFIG.url}/auth/v1/settings`, { headers: { apikey: CONFIG.key } })).json()).external?.google; } catch { return false; }
}
export async function signInByEmail(address) {
  const res = await fetch(`${CONFIG.url}/auth/v1/otp?redirect_to=${backTo()}`, { method: 'POST', headers: { apikey: CONFIG.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: address, create_user: true }) });
  if (!res.ok) throw new Error((await explain(res)) || "The email couldn't be sent.");
}
export function signOut() {
  const s = session();
  if (s) fetch(`${CONFIG.url}/auth/v1/logout?scope=local`, { method: 'POST', headers: { apikey: CONFIG.key, Authorization: `Bearer ${s.access}` } }).catch(() => {});
  keep(null);
}

async function explain(res) {
  try { const j = await res.json(); return j.msg || j.message || j.error_description || j.error || ''; } catch { return ''; }
}

// A working sign-in, renewed when it's about to run out (by one tab at a time).
async function token(force = '') {
  const good = (s) => s && !s.lost && s.access !== force && s.expires > Date.now() + 60000;
  if (good(session())) return session().access;
  return navigator.locks.request('melti-signin', async () => {
    const s = session();
    if (good(s)) return s.access;
    if (!s || s.lost) throw new Error('signin');
    const res = await fetch(`${CONFIG.url}/auth/v1/token?grant_type=refresh_token`, { method: 'POST', headers: { apikey: CONFIG.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: s.refresh }) });
    if (res.status >= 500 || res.status === 429) throw new Error('The cloud is busy.');
    if (!res.ok) { keep({ ...s, lost: true }); throw new Error('signin'); }
    remember(await res.json());
    return session().access;
  });
}

async function call(path, opts = {}, again = true) {
  const t = await token();
  const res = await fetch(CONFIG.url + path, { ...opts, headers: { ...opts.headers, apikey: CONFIG.key, Authorization: `Bearer ${t}` } });
  if (res.status === 401 && again) { await token(t); return call(path, opts, false); }
  return res;
}
async function rpc(name, args) {
  const res = await call(`/rest/v1/rpc/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  if (!res.ok) throw new Error((await explain(res)) || `The cloud said ${res.status}`);
  return res.status === 204 ? null : res.json();
}

// ---------- What we remember in this browser ----------

let dbPromise;
const db = () => (dbPromise ??= new Promise((resolve, reject) => {
  const req = indexedDB.open('melti-cloud', 1);
  req.onupgradeneeded = () => { for (const n of ['kv', 'base', 'inbox', 'pics']) req.result.createObjectStore(n); };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => { dbPromise = null; reject(req.error); };
}));
async function tx(names, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(names, mode, { durability: 'relaxed' });
    const req = fn(...[].concat(names).map((n) => t.objectStore(n)));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = t.onabort = () => reject(t.error);
  });
}
const kv = (k) => tx('kv', 'readonly', (s) => s.get(k));
const setKv = (k, v) => tx('kv', 'readwrite', (s) => { s.put(v, k); });
const of = (board) => IDBKeyRange.bound(`${board}/`, `${board}/\uffff`);
async function mapOf(name, board) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const s = d.transaction(name).objectStore(name), keys = s.getAllKeys(of(board)), vals = s.getAll(of(board));
    vals.onsuccess = () => resolve(new Map(keys.result.map((k, i) => [k.slice(board.length + 1), vals.result[i]])));
    vals.onerror = () => reject(vals.error);
  });
}
const boardOf = (k) => k.slice(0, k.indexOf('/'));

// A picture was saved on this computer: its fingerprint has to be worked out again.
// (Told before and after, so a fingerprint can never belong to the older picture.)
if (available()) {
  imageSaved.tell = (board, key) => tx('pics', 'readwrite', (s) => { s.put({ v: Math.random() }, `${board}/${key}`); }).catch(() => {});
}
async function fingerprint(blob) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}
async function putHash(board, key, hash, if_) {
  await tx('pics', 'readwrite', (s) => {
    const k = `${board}/${key}`, got = s.get(k);
    got.onsuccess = () => { if (if_(got.result)) s.put({ hash }, k); };
  });
}
// Work out the fingerprints a board's pictures don't have yet.
async function fingerprints(board, record) {
  const pics = await mapOf('pics', board);
  for (const item of record.board?.items || []) {
    for (const k of pictureKeys(item)) {
      const p = pics.get(k);
      if (p?.hash || p?.want) continue;
      const blob = await store.loadImage(board, k).catch(() => null);
      if (blob) await putHash(board, k, await fingerprint(blob), (now) => now?.v === p?.v && !now?.want);
    }
  }
  return mapOf('pics', board);
}
const hashIn = (pics) => (k) => pics.get(k)?.hash;

// ---------- Sync ----------
//
// hooks (from main.js):
//   isOpen(id)      is the board on screen in this tab?
//   mine(id)        …and is this the tab that looks after it?
//   shows(id, key)  is this picture on screen there?
//   ready(id)       …and loaded, ours to save, and not being dragged or typed in right now?
//   meta(id)        an open board's details (name, dates…)
//   describe(id)    an open board as a record, as it is this instant
//   decode(blob, name)            a picture ready to put on screen
//   applyLive(id, result, things, pictures)   put changes on an open board
//   save(id)        save an open board on this computer
//   pictureArrived(id, key)       a picture that was missing has been downloaded
//   newRecord(id)   an empty board record
//   newId()         a new number for a thing
//   status(state, detail), progress(text), changed(id)

let hooks = null, busy = null, wake = false, timer = 0, last = 0, heldChecked = false;
const big = new Set();      // pictures too big for the cloud plan (told once)

export function start(h) {
  hooks = h;
  const tick = () => { if (signedIn() && !document.hidden) sync(); };
  setInterval(tick, 8000);
  setInterval(() => { if (signedIn() && document.hidden) sync(); }, 60000);
  window.addEventListener('online', tick);
  document.addEventListener('visibilitychange', () => sync());
  sync();
}
// Something changed here: send it in a moment (within 4 seconds, even while you keep going).
export function soon() {
  if (!signedIn()) return;
  if (!timer) last = Date.now();
  clearTimeout(timer);
  timer = setTimeout(() => { timer = 0; sync(); }, Math.max(0, Math.min(1200, last + 4000 - Date.now())));
}

export function sync() {
  if (!hooks || !signedIn()) return Promise.resolve();
  if (busy) { wake = true; return busy; }
  busy = (async () => {
    // One tab at a time does this.
    await navigator.locks.request('melti-cloud', { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      try {
        do { wake = false; await round(); } while (wake);
        hooks.status('synced');
      } catch (err) {
        if (err.message === 'signin') hooks.status('reconnect');
        else if (err instanceof TypeError && !navigator.onLine) hooks.status('offline');
        else if (err instanceof TypeError && /fetch|network|load/i.test(err.message)) hooks.status('offline');
        else { console.warn('Cloud', err); hooks.status('error', err.message); }
      }
      hooks.progress('');
    });
  })().finally(() => { busy = null; });
  busy.then(fill);
  return busy;
}

const signature = (r) => [r.updated, r.changed, r.trashed, r.order, r.name, r.group].join('|');

async function round() {
  const uid = session().uid;
  if ((await kv('user')) !== uid) {
    // Someone else signed in (or the first time): start reading from the beginning.
    await tx(['kv', 'base', 'inbox'], 'readwrite', (k, b, i) => { k.clear(); b.clear(); i.clear(); k.put(uid, 'user'); });
  }
  for (const id of (await kv('forget')) || []) {
    await rpc('melti_forget', { board_id: id });
    await clean(id);
    await setKv('forget', ((await kv('forget')) || []).filter((x) => x !== id));
  }
  await pull();
  const waiting = new Set((await tx('inbox', 'readonly', (s) => s.getAllKeys())).map(boardOf));
  const done = (await kv('done')) || {}, held = new Set(heldChecked ? [] : (await kv('held')) || []);
  heldChecked = true;
  // (An open board can have changes that aren't in storage yet: its details in memory count.)
  const recs = [...await store.listBoards(), ...await store.listTrashed()].map((r) => hooks.meta(r.id) || r);
  const known = new Set(recs.map((r) => r.id));
  const todo = [
    ...[...waiting].filter((id) => !known.has(id)),
    ...recs.filter((r) => waiting.has(r.id) || held.has(r.id) || done[r.id] !== signature(r))
      .sort((a, b) => !!hooks.isOpen(b.id) - !!hooks.isOpen(a.id) || b.updated - a.updated).map((r) => r.id),
  ];
  for (const id of todo) await syncBoard(id);
}

async function pull() {
  for (;;) {
    const since = (await kv('cursor')) || 0;
    const rows = await rpc('melti_pull', { since });
    if (!rows.length) return;
    await tx(['kv', 'inbox'], 'readwrite', (k, s) => {
      for (const { board, ...r } of rows) s.put(r, `${board}/${r.key}`);
      k.put(rows[rows.length - 1].rev, 'cursor');
    });
  }
}

// Is this board open in another tab? Then that tab looks after it.
async function openElsewhere(id) {
  if (hooks.isOpen(id)) return !hooks.mine(id);
  return ((await navigator.locks.query()).held || []).some((l) => l.name === `melti-open-${id}`);
}
export const holdBoard = (id, fn) => navigator.locks.request(`melti-board-${id}`, fn);

async function syncBoard(id, depth = 0) {
  if (await openElsewhere(id)) return;
  const live = hooks.isOpen(id);
  if (live && !hooks.ready(id)) { soon(); return; }
  await receive(id);
  await send(id, depth);
}

// Put what arrived for a board on it.
async function receive(id) {
  let rows = [...(await mapOf('inbox', id)).values()];
  if (!rows.length) return;
  const base = await mapOf('base', id);
  const old = rows.filter((r) => (base.get(r.key)?.rev || 0) >= r.rev);    // our own changes, coming back
  rows = rows.filter((r) => !old.includes(r));
  const drop = (list, also = () => {}) => tx(['inbox', 'base', 'pics'], 'readwrite', (s, b, p) => {
    for (const r of list) { const k = `${id}/${r.key}`, now = s.get(k); now.onsuccess = () => { if (now.result?.rev === r.rev) s.delete(k); }; }
    also(b, p);
  });
  if (old.length) await drop(old);
  if (!rows.length) return;

  const live = hooks.isOpen(id);
  const rec = live ? hooks.describe(id) : await store.getBoard(id);
  // A board that's gone from here and only has deletions waiting: nothing to do.
  if (!rec && !rows.some((r) => r.data)) { await drop(rows, (b) => rows.forEach((r) => b.put({ rev: r.rev, data: null }, `${id}/${r.key}`))); return; }
  const pics = rec ? await fingerprints(id, rec) : new Map(), here = await store.imageKeys(id);
  const have = (p) => pics.get(p.key)?.hash === p.hash && here.has(p.key);

  // An open board: have the pictures ready first, so they appear complete.
  const got = new Map();
  if (live) {
    for (const r of rows.slice()) {
      try {
        for (const p of picturesOf(r.key, r.data)) {
          const main = p.key === r.key.slice(6);
          if (have(p) && (!main || hooks.shows(id, p.key))) continue;
          const blob = have(p) ? await store.loadImage(id, p.key) : await download(p.hash);
          got.set(p.key, { hash: p.hash, blob, bitmap: main ? await hooks.decode(blob, r.data.name) : null });
        }
      } catch (err) { if (err instanceof TypeError || err.message === 'signin') throw err; console.warn('Cloud: a picture is not there yet', err); rows = rows.filter((x) => x !== r); }
    }
    if (!rows.length) return;
  }

  const numbers = new Map();
  const newId = (key) => { if (!numbers.has(key)) numbers.set(key, hooks.newId()); return numbers.get(key); };
  let result = null, before = null, applied = false, gone = false;
  await holdBoard(id, async () => {
    if (hooks.isOpen(id) !== live || (live && !hooks.ready(id))) { soon(); return; }   // opened, closed or busy meanwhile
    const work = (record) => {
      before = split(record, base, hashIn(pics));
      const over = rows.some((r) => r.key === 'meta' && !r.data);
      if (over) {
        // Deleted for good on another computer. Kept only if it has changes nobody else has.
        gone = !live && (record.trashed || !changesOf(before.things, before.held, base).length);
        if (!gone) result = { set: new Map(), remove: [], base: new Map([...base.keys(), ...rows.map((r) => r.key)].map((k) => [k, { rev: rows.find((r) => r.key === k)?.rev || base.get(k)?.rev || 0, data: null }])), renamed: new Map() };
        return null;
      }
      result = combine(before.things, Math.max(record.updated || 0, record.changed || 0), base, rows, newId);
      return result;
    };
    const newest = Math.max(...rows.map((r) => r.stamp || 0));
    if (live) {
      if (work(hooks.describe(id))) {
        await moveRenamed(id, result.renamed, pics, async (to, hash, blob) => got.set(String(to), { hash, blob, bitmap: await hooks.decode(blob, '') }));
        for (const [key, g] of got) if (!numbersOf(result).has(key)) await store.saveImage(id, key, g.blob, { quiet: true });
        if (!hooks.ready(id)) { result = null; soon(); return; }
        // (Looked at again, in case something moved while the pictures were being saved.)
        work(hooks.describe(id));
        renameIn(hooks.model(id), result.renamed);
        hooks.applyLive(id, result, before.things, got, newest);
        settle(result, split(hooks.describe(id), base, hashIn(pics)).things);
        await hooks.save(id);
      }
    } else {
      await store.updateBoard(id, (record) => {
        const r = record || hooks.newRecord(id);
        if (!work(r)) return undefined;
        const next = applyTo(r, before.things, result);
        next.updated = Math.max(r.updated || 0, newest);
        return next;
      });
    }
    applied = true;
  });
  if (!applied) return;
  if (gone) { await store.deleteBoard(id); await clean(id, rows); hooks.changed(id); return; }

  if (!live) await moveRenamed(id, result.renamed, pics);
  await drop(rows, (b, p) => {
    for (const [k, v] of result.base) b.put(v, `${id}/${k}`);
    for (const [k, d] of result.set) {
      if (numbersOf(result).has(k.slice(6))) continue;
      for (const pic of picturesOf(k, d)) if (!have(pic)) p.put(got.get(pic.key)?.hash === pic.hash ? { hash: pic.hash } : { want: pic.hash }, `${id}/${pic.key}`);
    }
  });
  if (!live) await getThumb(id);
  hooks.changed(id);
}

const numbersOf = (result) => new Set([...result.renamed.values()].map(String));
// The picture of an image that got a new number moves along with it.
async function moveRenamed(id, renamed, pics, also) {
  for (const [k, to] of renamed) {
    const from = k.slice(6), blob = k.startsWith('image:') && await store.loadImage(id, from);
    if (!blob) continue;
    const hash = pics.get(from)?.hash;
    await store.saveImage(id, to, blob, { quiet: true });
    await tx('pics', 'readwrite', (s) => { s.put({ hash }, `${id}/${to}`); });
    await also?.(to, hash, blob);
  }
}

// Text and shapes can come out a hair different on each computer (fonts, rounding). Note
// how they look here, so that isn't mistaken for a change of yours.
function settle(result, now) {
  for (const [key, data] of result.set) {
    const b = result.base.get(key), here = now.get(key);
    if (!b?.data || !here) continue;
    const was = b.seen || b.data, seen = {};
    for (const p of new Set([...Object.keys(data), ...Object.keys(here), ...Object.keys(was)])) {
      const v = same(data[p], was[p]) ? here[p] : was[p];
      if (v !== undefined) seen[p] = v;
    }
    b.seen = seen;
    if (same(seen, b.data)) delete b.seen;
  }
}
// The same, for a board that has just been opened: `record` is how it was stored.
export async function opened(id, record, now) {
  if (!signedIn()) return;
  const [base, pics] = [await mapOf('base', id), await mapOf('pics', id)];
  if (!base.size) return;
  const a = split(record, base, hashIn(pics)).things, b = split(now, base, hashIn(pics)).things;
  await tx('base', 'readwrite', (s) => {
    for (const [key, was] of base) {
      if (!was.data || !a.has(key) || !b.has(key) || same(a.get(key), b.get(key)) || !same(a.get(key), was.seen || was.data)) continue;
      s.put({ ...was, seen: b.get(key) }, `${id}/${key}`);
    }
  });
}

// Send what changed on a board.
async function send(id, depth) {
  if (hooks.isOpen(id) && !hooks.ready(id)) { soon(); return; }
  const stored = hooks.isOpen(id) ? hooks.describe(id) : await store.getBoard(id);
  if (!stored) return;
  await fingerprints(id, stored);
  // (Everything is read again after that: it can take a while on a big board.)
  const pics = await mapOf('pics', id), base = await mapOf('base', id);
  const rec = hooks.isOpen(id) ? hooks.describe(id) : await store.getBoard(id);
  if (!rec || (hooks.isOpen(id) && !hooks.ready(id))) { soon(); return; }
  const sig = signature(rec), stamp = Math.max(rec.updated || 0, rec.changed || 0);
  const { things, held } = split(rec, base, hashIn(pics));
  const changes = changesOf(things, held, base);
  let conflict = false, skipped = 0;

  if (changes.length) {
    const newPics = (c) => picturesOf(c.key, c.data).filter((p) => !picturesOf(c.key, base.get(c.key)?.data).some((q) => q.hash === p.hash));
    const light = changes.filter((c) => !newPics(c).length).sort((a, b) => (b.key === 'meta') - (a.key === 'meta'));
    const heavy = changes.filter((c) => newPics(c).length);
    const flush = async (list) => {
      if (!list.length) return;
      const answers = new Map((await rpc('melti_push', { board_id: id, changes: list.map(({ key, base: b, data }) => ({ key, base: b, data, stamp })) })).map((a) => [a.key, a]));
      await tx(['base', 'inbox'], 'readwrite', (b, s) => {
        for (const c of list) {
          const a = answers.get(c.key);
          if (!a) continue;
          if (a.newer) { conflict = true; const { newer, ...row } = a; s.put(row, `${id}/${c.key}`); continue; }
          b.put({ rev: a.rev, data: c.data, ...(c.data && !same(c.seen, c.data) ? { seen: c.seen } : {}) }, `${id}/${c.key}`);
        }
      });
    };
    let part = [], size = 0;
    for (const c of light) {
      part.push(c); size += JSON.stringify(c.data).length;
      if (part.length >= 200 || size > 400000) { await flush(part); part = []; size = 0; }
    }
    await flush(part);

    // Pictures: a few at a time, and each group is on the board elsewhere straight away.
    if (heavy.length) {
      const wanted = [...new Set(heavy.flatMap((c) => newPics(c).map((p) => p.hash)))], there = new Set();
      for (let i = 0; i < wanted.length; i += 200) for (const h of await rpc('melti_have', { names: wanted.slice(i, i + 200) })) there.add(h);
      let count = there.size;
      const tell = () => { if (wanted.length > 1) hooks.progress(`Saving “${rec.name}” to the cloud… ${Math.min(count, wanted.length)} of ${wanted.length} pictures`); };
      if (wanted.length > there.size) hooks.status('syncing');
      tell();
      for (let i = 0; i < heavy.length; i += 12) {
        const group = heavy.slice(i, i + 12), ok = new Set(group);
        const jobs = group.flatMap((c) => newPics(c).filter((p) => !there.has(p.hash)).map((p) => ({ c, p })));
        await parallel(jobs, 4, async ({ c, p }) => {
          if (there.has(p.hash)) return;
          const blob = await store.loadImage(id, p.key).catch(() => null);
          // (Changed since its fingerprint was taken? It goes next time round.)
          const sure = blob && (await mapOf1(id, p.key))?.hash === p.hash;
          if (!sure || !(await upload(p.hash, blob))) { ok.delete(c); skipped++; return; }
          there.add(p.hash); count++; tell();
        });
        await flush([...ok]);
        if (depth === 0) await breathe(id);
      }
    }
  }
  await putThumb(id);
  if (conflict) { wake = true; return; }
  await tx('kv', 'readwrite', (s) => {
    const d = s.get('done'), h = s.get('held');
    d.onsuccess = () => s.put({ ...d.result, [id]: sig }, 'done');
    h.onsuccess = () => { const set = new Set(h.result); if (held.length || skipped) set.add(id); else set.delete(id); s.put([...set], 'held'); };
  });
}
const mapOf1 = (id, key) => tx('pics', 'readonly', (s) => s.get(`${id}/${key}`));

// While a big board is going up, keep the boards on screen up to date.
let breath = 0;
async function breathe(not) {
  if (Date.now() - breath < 3000) return;
  breath = Date.now();
  await pull();
  for (const id of hooks.openIds()) if (id !== not) await syncBoard(id, 1);
}

async function parallel(list, n, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (next < list.length) await work(list[next++]); }));
}

// ---------- Pictures ----------

const objectPath = (name) => `/storage/v1/object/${BUCKET}/${session().uid}/${name}`;
async function upload(name, blob, { replace = false } = {}) {
  if (big.has(name)) return false;
  const res = await call(objectPath(name), { method: 'POST', headers: { 'Content-Type': blob.type || 'application/octet-stream', 'cache-control': replace ? 'no-cache' : 'max-age=31536000', ...(replace ? { 'x-upsert': 'true' } : {}) }, body: blob });
  if (res.ok) return true;
  const why = await res.json().catch(() => ({}));
  const code = String(why.statusCode || res.status);
  if (code === '409' || why.error === 'Duplicate') return true;       // already there
  if (code === '413' || /maximum allowed size/i.test(why.message || '')) { big.add(name); hooks.tooBig?.(big.size); return false; }
  throw new Error(why.message || `The cloud said ${res.status}`);
}
async function download(hash) {
  const res = await call(objectPath(hash).replace('/object/', '/object/authenticated/'));
  if (!res.ok) throw new Error(`Picture not there (${res.status})`);
  const blob = await res.blob();
  if ((await fingerprint(blob)) !== hash) throw new Error('A picture arrived damaged');
  return blob;
}

// Download the pictures of boards that came from another computer, a few at a time.
let filling = null;
function fill() {
  if (!signedIn()) return null;
  filling ??= navigator.locks.request('melti-fill', { ifAvailable: true }, async (lock) => {
    if (!lock) return;
    const d = await db();
    const wants = await new Promise((resolve, reject) => {
      const out = [], req = d.transaction('pics').objectStore('pics').openCursor();
      req.onsuccess = () => { const c = req.result; if (!c) { resolve(out); return; } if (c.value.want) out.push({ board: boardOf(c.key), key: c.key.slice(boardOf(c.key).length + 1), hash: c.value.want }); c.continue(); };
      req.onerror = () => reject(req.error);
    });
    if (!wants.length) return;
    const away = new Set([...await store.listBoards(), ...await store.listTrashed()].filter((r) => r.offloaded).map((r) => r.id));
    const list = wants.filter((w) => !away.has(w.board));
    let n = 0;
    await parallel(list, 5, async (w) => {
      try { await fetchOne(w.board, w.key, w.hash); } catch (err) { if (err instanceof TypeError || err.message === 'signin') throw err; console.warn('Cloud:', err.message); }
      n++;
      if (list.length > 3) hooks.progress(n < list.length ? `Getting your pictures… ${n} of ${list.length}` : '');
    });
  }).catch(() => {}).finally(() => { filling = null; });
  return filling;
}
async function fetchOne(board, key, hash) {
  const blob = await download(hash);
  if ((await mapOf1(board, key))?.hash) return;            // (changed here meanwhile: ours stays)
  await store.saveImage(board, key, blob, { quiet: true });
  await putHash(board, key, hash, (now) => !now?.hash && (!now?.want || now.want === hash));
  hooks.pictureArrived(board, key);
}

// Every picture of a board that isn't on this computer (before opening it).
async function missing(id) {
  const [base, pics, here] = [await mapOf('base', id), await mapOf('pics', id), await store.imageKeys(id)];
  return [...base].flatMap(([k, b]) => picturesOf(k, b.data)).filter((p) => pics.get(p.key)?.want || !here.has(p.key));
}
export async function getPictures(id, onProgress = () => {}) {
  if (!signedIn()) return { failed: 0 };
  const list = await missing(id);
  let n = 0, failed = 0;
  await parallel(list, 6, async (p) => {
    try {
      const blob = await download(p.hash);
      await store.saveImage(id, p.key, blob, { quiet: true });
      await putHash(id, p.key, p.hash, () => true);
    } catch (err) { failed++; console.warn('Cloud:', err.message); }
    onProgress(++n, list.length);
  });
  return { failed };
}
// Is everything on this board safely in the cloud (so its pictures can leave this computer)?
export async function safe(id) {
  const rec = await store.getBoard(id);
  if (!rec) return false;
  const [base, pics] = [await mapOf('base', id), await mapOf('pics', id)];
  const { things, held } = split(rec, base, hashIn(pics));
  if (!base.size || held.length || changesOf(things, held, base).length) return false;
  const all = (rec.board?.items || []).flatMap(pictureKeys);
  return all.every((k) => pics.get(k)?.hash);
}

// The small preview of a board for the home screen.
async function putThumb(id) {
  const blob = await store.loadThumb(id).catch(() => null);
  if (!blob) return;
  const was = await kv(`thumb:${id}`);
  if (hooks.isOpen(id) && Date.now() - (was?.at || 0) < 60000) return;
  const hash = await fingerprint(blob);
  if (was?.hash === hash) return;
  if (await upload(`thumbs/${id}`, blob, { replace: true })) await setKv(`thumb:${id}`, { hash, at: Date.now() });
}
async function getThumb(id) {
  try {
    const res = await call(objectPath(`thumbs/${id}`).replace('/object/', '/object/authenticated/'), { cache: 'no-store' });
    if (!res.ok) return;
    const blob = await res.blob();
    await store.saveThumb(id, blob);
    await setKv(`thumb:${id}`, { hash: await fingerprint(blob), at: Date.now() });
  } catch (err) { if (err.message === 'signin') throw err; }
}

// ---------- Deleting for good ----------

export async function forget(id) {
  if (!signedIn()) return;
  await setKv('forget', [...new Set([...((await kv('forget')) || []), id])]);
  soon();
}
async function clean(id, rows = []) {
  await tx(['base', 'inbox', 'pics', 'kv'], 'readwrite', (b, s, p, k) => {
    b.delete(of(id)); s.delete(of(id)); p.delete(of(id)); k.delete(`thumb:${id}`);
    for (const r of rows) b.put({ rev: r.rev, data: null }, `${id}/${r.key}`);
  });
}
