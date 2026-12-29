// Google Drive: your boards in your own Drive, so they follow you to other computers
// and your phone. Nothing goes to us; the app talks to Google directly from your browser.
//
// What's in your Drive:
//   Melti App/                     a folder the app makes
//     Characters/                  one folder per board (renamed with the board)
//       board.json                 where everything sits, captions, notes…
//       hero-12.png …              the images, one file each
//
// Permission: "see and change only the files this app made" (drive.file). The app can't
// see anything else in your Drive.
//
// Sync, a few seconds after a change, every 45 seconds, and when you come back to the tab:
//   - boards changed here are sent up (only new images are uploaded)
//   - boards changed on another device come down (only missing images are downloaded),
//     also on boards that are open
//   - photos saved from the phone page ("incoming") are placed on their board
//
// Nothing is overwritten. If a board changed in two places, the two are combined item by
// item (src/merge.js), comparing each with the version both started from. For that we keep
// the last version of each board seen in Drive (store.getState). Two computers can still
// save at the very same moment, one on top of the other: every save says which saves it
// had seen (`history`), so the one that was missed notices, and puts its changes back in.

import { store } from './storage.js';
import { split, combine, applyTo, renameIn, picturesOf } from './merge.js';

// A board's files in Drive: its images, and its sketches' layers. `key` names the file in
// Drive's list (an edited sketch is a new file each time it's saved: id@rev); `id` is where
// it's kept in this browser.
function boardFiles(board) {
  const out = [];
  for (const item of board?.items || []) {
    const rev = item.sketch?.rev || 0;
    out.push({ key: rev ? `${item.id}@${rev}` : String(item.id), id: item.id, name: item.name, itemId: item.id, rev });
    for (const l of item.sketch?.layers || []) out.push({ key: `L:${l.key}`, id: l.key, name: `${item.name || 'Sketch'} layer` });
  }
  return out;
}

// When a board last changed in any way: its content (updated), or its name, project or
// look (changed).
const touched = (rec) => Math.max(rec?.updated || 0, rec?.changed || 0);

export const CLIENT_ID = '856304417844-lb59l8pm1h56pecdps2rhdfd0mbtkimo.apps.googleusercontent.com';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const KEY = 'refboard.drive';          // { connected, token, expires, rootId, boards: [{id, name}] }

// ---------- Settings kept in this browser ----------

function load() {
  try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; }
}
function save(patch) {
  const next = { ...load(), ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch {}
  return next;
}
export const isConnected = () => !!load().connected;
// Boards seen in Drive last time (for the phone page, which may have no boards of its own).
export const knownBoards = () => load().boards || [];
export const lastError = () => load().lastError || '';

// ---------- Signing in ----------

let gisLoading = null;
function loadGoogle() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  gisLoading ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { gisLoading = null; reject(new Error("Couldn't reach Google. Check your internet connection.")); };
    document.head.appendChild(s);
  });
  return gisLoading;
}

// Ask Google for permission (opens Google's own sign-in window). `interactive` must be
// true when called from a click; otherwise browsers block the window.
async function requestToken(interactive) {
  await loadGoogle();
  return new Promise((resolve, reject) => {
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: CLIENT_ID,
      scope: SCOPE,
      callback: (res) => {
        if (res.error || !res.access_token) {
          reject(new Error(res.error === 'access_denied' ? 'Google said access was denied. Is your Google account listed under Test users in the Google Cloud console?' : `Google sign-in: ${res.error_description || res.error || 'cancelled'}`));
          return;
        }
        const expires = Date.now() + (Number(res.expires_in) || 3600) * 1000 - 60000;
        save({ connected: true, token: res.access_token, expires });
        resolve(res.access_token);
      },
      error_callback: (err) => reject(new Error({
        popup_closed: 'The Google sign-in window was closed before finishing.',
        popup_failed_to_open: 'Chrome blocked the Google sign-in window. Allow pop-ups for melti.io (icon at the right of the address bar) and try again.',
      }[err?.type] || `Google sign-in didn't work (${err?.type || 'unknown'}).`)),
    });
    client.requestAccessToken({ prompt: interactive ? '' : 'none' });
    // If Google never answers (e.g. its window was blocked silently), give up after a while.
    if (!interactive) setTimeout(() => reject(new Error('Google sign-in timed out.')), 20000);
  });
}

// Connect (from a click). Returns true when connected.
export async function connect() {
  await requestToken(true);
  return true;
}

export function disconnect() {
  const { token } = load();
  if (token) window.google?.accounts?.oauth2?.revoke?.(token, () => {});
  try { localStorage.removeItem(KEY); } catch {}
}

// A working access token, or null if you need to click "Reconnect" (Google's sign-in
// lasts about an hour; after that a click is needed to renew it).
async function token() {
  const s = load();
  if (!s.connected) return null;
  if (s.token && s.expires > Date.now()) return s.token;
  try { return await requestToken(false); } catch { return null; }
}
export const needsReconnect = () => isConnected() && !(load().expires > Date.now());

// ---------- Talking to Drive ----------

class DriveError extends Error {}

async function call(url, opts = {}, retry = true) {
  const t = await token();
  if (!t) throw new DriveError('reconnect');
  const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${t}` } });
  if (res.status === 401 && retry) { save({ token: null, expires: 0 }); return call(url, opts, false); }
  if (!res.ok) {
    // Google explains what's wrong in the reply; pass that on.
    let why = '';
    try { const j = await res.json(); why = j.error?.message || j.error_description || ''; } catch {}
    throw new DriveError(`Google Drive said ${res.status}${why ? `: ${why}` : ''}`);
  }
  return res;
}
const json = async (url, opts) => (await call(url, opts)).json();

// Files matching a search, with the details we use.
async function list(q) {
  const out = [];
  let page = '';
  do {
    const params = new URLSearchParams({ q, spaces: 'drive', pageSize: '1000', fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,parents,appProperties,size)' });
    if (page) params.set('pageToken', page);
    const r = await json(`${API}/files?${params}`);
    out.push(...(r.files || []));
    page = r.nextPageToken || '';
  } while (page);
  return out;
}
const tagged = (_, value) => `appProperties has { key='refboard' and value='${value}' } and trashed = false`;

async function createFolder(name, parent, props) {
  return json(`${API}/files?fields=id,name`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER, parents: parent ? [parent] : undefined, appProperties: props }),
  });
}

// Upload a new file (metadata and contents in one go).
async function upload(blob, meta) {
  const boundary = `rb${Math.random().toString(36).slice(2)}`;
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
    `--${boundary}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`, blob,
    `\r\n--${boundary}--`,
  ]);
  return json(`${UPLOAD}/files?uploadType=multipart&fields=id,modifiedTime`, {
    method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body,
  });
}
// Replace a file's contents.
const replace = (id, blob) => json(`${UPLOAD}/files/${id}?uploadType=media&fields=id,modifiedTime`, { method: 'PATCH', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob });
const patch = (id, meta) => json(`${API}/files/${id}?fields=id,name,modifiedTime`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(meta) });
const trash = (id) => patch(id, { trashed: true });
const download = async (id) => (await call(`${API}/files/${id}?alt=media`)).blob();

const ROOT_NAME = 'Melti App';
async function rootFolder() {
  const s = load();
  if (s.rootId && s.rootName === ROOT_NAME) return s.rootId;
  const id = s.rootId || (await list(tagged('refboard', 'root')))[0]?.id || (await createFolder(ROOT_NAME, null, { refboard: 'root' })).id;
  // The folder used to be called "Art Direction": rename it once (only if it still has
  // that name, so a name you gave it yourself is left alone).
  try {
    const now = await json(`${API}/files/${id}?fields=name`);
    if (now?.name === 'Art Direction') await patch(id, { name: ROOT_NAME });
  } catch (err) { console.warn('Drive: could not rename the folder', err); }
  save({ rootId: id, rootName: ROOT_NAME });
  return id;
}

// ---------- Sync ----------

// Run `work` on every item, `n` at a time.
async function inParallel(list, n, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (next < list.length) await work(list[next++]);
  }));
}

const extOf = (type) => ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif' }[type] || 'png');
const safeName = (s) => String(s || 'image').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 60) || 'image';

// One thing at a time for each board (opening it, or putting changes on it), in any tab.
export const holdBoard = (id, fn) => navigator.locks.request(`melti-board-${id}`, fn);
// Is it open in another tab? Then that tab looks after it.
async function openElsewhere(id, hooks) {
  if (hooks.isOpen(id)) return !hooks.mine(id);
  return ((await navigator.locks.query()).held || []).some((l) => l.name === `melti-open-${id}`);
}
const canTouch = async (id, hooks) => !(await openElsewhere(id, hooks)) && (!hooks.isOpen(id) || hooks.ready(id));

// hooks: see driveHooks in main.js.
let running = null, again = false;
export function sync(hooks) {
  if (running) { again = true; return running; }
  running = navigator.locks.request('melti-drive', { ifAvailable: true }, async (lock) => {
    if (!lock) return;     // (another tab is doing it)
    let n = 0;
    do { again = false; await doSync(hooks); } while (again && ++n < 4);
  }).finally(() => { running = null; });
  return running;
}

async function doSync(hooks) {
  if (!isConnected()) return;
  try {
    if (!(await token())) { hooks.onStatus('reconnect'); return; }
    await hooks.beforeSync?.();
    const root = await rootFolder();
    const [folders, datas, incoming] = await Promise.all([
      list(tagged('refboard', 'board')),
      list(tagged('refboard', 'data')),
      list(tagged('refboard', 'incoming')),
    ]);
    const dataOf = new Map(datas.map((f) => [f.parents?.[0], f]));
    const remote = new Map(folders.map((f) => [f.appProperties?.boardId, f]));
    save({ boards: folders.map((f) => ({ id: f.appProperties?.boardId, name: f.name, folderId: f.id })) });
    let changed = false;

    // 0. Boards deleted here (in Melti's trash, or deleted for good): their Drive folder goes
    //    to Drive's bin too. This is done here, at every sync, so it still happens when the
    //    board was deleted while Drive wasn't reachable. They are never brought back down.
    const gone = new Set(load().gone || []);
    const leftovers = [];
    for (const [boardId, folder] of [...remote]) {
      if (!boardId) continue;
      const local = await store.getBoard(boardId);
      // A folder with pictures but no board in it, that isn't a board here: an upload that
      // never finished. It's left alone (it may be another computer sending it right now,
      // or you may want it). If you bring that board back into Melti (same name), the
      // folder is picked up again and the upload carries on from where it stopped; the
      // Drive menu offers to remove it otherwise.
      if (!dataOf.get(folder.id) && !local && !gone.has(boardId)) { leftovers.push(folder); remote.delete(boardId); continue; }
      if (!local?.trashed && !gone.has(boardId)) continue;
      // Saved in Drive after it was deleted here: brought back, or still in use, on another
      // computer. Then it comes back here too.
      const saved = Date.parse(dataOf.get(folder.id)?.modifiedTime) || 0;
      const binned = local?.drive?.binned || 0;     // when its folder was put in Drive's bin
      if (local?.trashed && !gone.has(boardId) && (saved > local.trashed || (binned && Date.now() - binned > 60000))) {
        await store.updateBoard(boardId, (now) => { if (!now) return undefined; const { trashed, ...rest } = now; return { ...rest, drive: { ...rest.drive, binned: 0 } }; });
        changed = true;
        continue;
      }
      remote.delete(boardId);
      try { await trash(folder.id); gone.delete(boardId); await noteBinned(boardId); } catch (err) { console.warn(`Drive: couldn't remove "${folder.name}"`, err); if (err.message === 'reconnect') throw err; }
    }
    save({ gone: [...gone].filter((id) => folders.some((f) => f.appProperties?.boardId === id)), boards: folders.filter((f) => remote.has(f.appProperties?.boardId)).map((f) => ({ id: f.appProperties?.boardId, name: f.name, folderId: f.id })) });

    // 1. Boards on Drive: bring down what's new there, combining it with what changed here.
    //    Each board appears as soon as it's in; smaller boards first.
    const toGet = [], wait = new Set();
    for (const [boardId, folder] of remote) {
      if (!boardId) continue;
      const data = dataOf.get(folder.id);
      if (!data) continue;
      const local = await store.getBoard(boardId);
      const remoteTime = Date.parse(data.modifiedTime);
      if (local?.drive?.remoteTime >= remoteTime) continue;              // nothing new up there
      if (!(await canTouch(boardId, hooks))) { wait.add(boardId); if (hooks.isOpen(boardId)) hooks.later(); continue; }   // (in a moment)
      toGet.push({ boardId, folder, data, remoteTime });
    }
    toGet.sort((a, b) => (Number(a.data.size) || 0) - (Number(b.data.size) || 0));
    if (toGet.length) hooks.onStatus('syncing');
    const count = { boards: 0, of: toGet.length, images: 0, total: 0 };
    const progress = () => hooks.onProgress?.(toGet.length && (toGet.length > 1 || count.total > 3) ? `Getting your boards from Drive… ${count.boards} of ${count.of}${count.total ? ` · ${count.images} of ${count.total} images` : ''}` : '');
    for (const job of toGet) {
      try {
        if (await pullBoard(job, hooks, count, progress)) { changed = true; hooks.boardsChanged?.(); } else { wait.add(job.boardId); hooks.later(); }
      } catch (err) {
        console.warn(`Drive: couldn't get "${job.folder.name}"`, err);
        wait.add(job.boardId);           // never send a board on top of one we couldn't read
        if (err.message === 'reconnect') throw err;
      }
      count.boards++;
      progress();
    }
    hooks.onProgress?.('');

    // 2. Boards changed here: send them up.
    for (const rec of await store.listBoards()) {
      const d = rec.drive || {};
      if (wait.has(rec.id)) continue;
      const here = remote.has(rec.id);
      if (d.syncedAt && touched(rec) <= d.syncedAt && here) continue;
      // Removed from this computer, and its Drive folder is gone too: nothing to send.
      if (rec.offloaded && !here) continue;
      if (!(await canTouch(rec.id, hooks))) continue;
      const fresh = await store.getBoard(rec.id);   // the latest, in case it was just saved
      let folder = remote.get(rec.id);
      if (!folder && d.folderId) {
        // It was in Drive and isn't any more: deleted on another computer? Then it goes to the
        // trash here too (unless it changed here since: then it's sent up afresh).
        const was = await json(`${API}/files/${d.folderId}?fields=id,name,trashed`).catch((err) => { if (/said 404/.test(err.message)) return null; throw err; });
        if (was && !was.trashed) folder = was;
        else if (was && touched(rec) <= (d.syncedAt || 0) && !hooks.isOpen(rec.id)) {
          await store.updateBoard(rec.id, (now) => now && { ...now, trashed: Date.now(), drive: { ...now.drive, binned: Date.now() } });
          changed = true;
          continue;
        } else if (was) {
          folder = await patch(d.folderId, { trashed: false });     // brought back: its folder too
        } else { delete fresh.drive; await store.dropState(`drive:${rec.id}`); }
      }
      if (!folder) {
        // An unfinished upload of this same board is waiting in Drive: carry on with it.
        const i = leftovers.findIndex((l) => l.name === safeName(fresh.name));
        if (i >= 0) {
          folder = leftovers.splice(i, 1)[0];
          await patch(folder.id, { appProperties: { refboard: 'board', boardId: fresh.id } });
          const there = new Map((await list(`'${folder.id}' in parents and trashed = false`)).filter((f) => f.appProperties?.refboard === 'image').map((f) => [String(f.name).replace(/\.[a-z0-9]{2,4}$/i, ''), f.id]));
          const images = { ...(fresh.drive?.images || {}) };
          // (Only pictures whose name and number both match are taken as already sent.)
          for (const f of boardFiles(fresh.board)) {
            const id = there.get(`${safeName(String(f.name || 'image').replace(/\.[a-z0-9]{2,4}$/i, ''))}-${safeName(f.key)}`);
            if (id && !images[f.key]) images[f.key] = id;
          }
          fresh.drive = { ...(fresh.drive || {}), images };
        }
      }
      hooks.onStatus('syncing');
      await pushBoard(fresh, root, folder, dataOf, hooks);
      changed = true;
    }
    hooks.onProgress?.('');

    // 3. Photos saved from the phone page: put them on their boards.
    for (const f of incoming) {
      const folder = folders.find((x) => x.id === f.parents?.[0]);
      const boardId = folder?.appProperties?.boardId;
      if (!boardId || !(await store.getBoard(boardId))) continue;
      const blob = await download(f.id);
      await hooks.queueForBoard(boardId, blob, f.appProperties?.name || f.name.replace(/\.[a-z0-9]+$/i, ''), '');
      await trash(f.id);
      changed = true;
    }

    if (changed) hooks.boardsChanged?.();
    save({ lastError: '', leftovers: leftovers.map((f) => ({ id: f.id, name: f.name })) });
    hooks.onStatus('synced');
  } catch (err) {
    hooks.onProgress?.('');
    console.warn('Drive sync', err);
    save({ lastError: err.message, lastErrorAt: Date.now() });
    hooks.onStatus(err.message === 'reconnect' ? 'reconnect' : 'error', err.message);
  }
}

// Where each of a board's pictures is in Drive, by the name it's kept under here.
const places = (board, images) => { const out = new Map(); for (const f of boardFiles(board)) if (images?.[f.key]) out.set(String(f.id), images[f.key]); return out; };
const NONE = new Map();
// A version of a board as the starting point for comparing.
function baseOf(version) {
  const at = places(version.record.board, version.images);
  return new Map([...split(version.record, NONE, (k) => at.get(k)).things].map(([key, data]) => [key, { rev: 1, data }]));
}
// Only what's shared: the order on the home screen and the trash are each computer's own.
const shared = ({ id, name, group, look, created, board }) => ({ id, name, group, look, created, board });

// Bring one board down. Returns false if it has to wait.
async function pullBoard({ boardId: id, folder, data, remoteTime }, hooks, count, progress) {
  const parsed = JSON.parse(await (await download(data.id)).text());
  const images = parsed.driveImages || {};
  const theirs = { record: { id, name: parsed.name || folder.name, group: parsed.group || '', look: parsed.look, created: parsed.created, board: parsed.board || {} }, images, write: parsed.write || null, history: parsed.history || [] };
  const seen = await store.getState(`drive:${id}`);
  const first = await store.getBoard(id);
  // The version both sides started from: the last one we know of that they had seen too.
  const saw = (v) => !!v?.write && (theirs.write === v.write || theirs.history.includes(v.write));
  const start = !seen ? null : !parsed.write || saw(seen) ? seen : saw(seen.prev) ? seen.prev : null;
  const missedOurs = !!seen && !!parsed.write && !saw(seen);
  const base = start ? baseOf(start) : NONE;
  const at = places(theirs.record.board, images);
  const { things: want } = split(theirs.record, base, (k) => at.get(k));
  const stamp = Math.max(parsed.updated || 0, parsed.changed || 0) || remoteTime;
  // What changed there since a version.
  const rowsSince = (from) => {
    const { things, held } = split(theirs.record, from, (k) => at.get(k));
    return [
      ...[...things].map(([key, data]) => ({ key, rev: 2, data, stamp })),
      // (Their pictures still being uploaded aren't "deleted".)
      ...[...from.keys()].filter((key) => !things.has(key) && !held.includes(key)).map((key) => ({ key, rev: 2, data: null, stamp })),
    ];
  };

  const numbers = new Map(), newId = (key) => { if (!numbers.has(key)) numbers.set(key, hooks.newId()); return numbers.get(key); };
  const live = hooks.isOpen(id);
  const here = await store.imageKeys(id);
  // Put theirs together with a version of ours.
  const together = (record) => {
    const ours = places(record.board, record.drive?.images);
    const hashOf = (k) => ours.get(k) || (here.has(k) ? `new:${k}` : undefined);
    const changedHere = missedOurs || touched(record) > (record.drive?.syncedAt || 0);
    if (changedHere) {
      const mine = split(shared(record), base, hashOf);
      return { ours, mine, changedHere, result: combine(mine.things, touched(record), base, rowsSince(base), newId) };
    }
    // Not changed here, and they had seen everything of ours: it becomes theirs, as it is.
    const mine = split(shared(record), NONE, hashOf), from = new Map([...mine.things].map(([key, data]) => [key, { rev: 1, data }]));
    return { ours, mine, changedHere, result: combine(mine.things, 0, from, rowsSince(from), newId) };
  };

  // First the pictures, so the board is complete when it changes.
  const now = live ? hooks.describe(id) : first || hooks.newRecord(id);
  const plan = together(now);
  const got = new Map();
  for (const [k, to] of plan.result.renamed) {        // a picture that gets a new number moves along
    const blob = k.startsWith('image:') && await store.loadImage(id, k.slice(6));
    if (!blob) continue;
    await store.saveImage(id, to, blob);
    if (live) got.set(String(to), { blob, bitmap: await hooks.decode(blob, '') });
  }
  const renamed = new Set([...plan.result.renamed.values()].map(String));
  const need = [];
  for (const [key, d] of plan.result.set) {
    if (renamed.has(key.slice(6))) continue;
    for (const p of picturesOf(key, d)) {
      const have = here.has(p.key) && plan.ours.get(p.key) === p.hash, main = p.key === key.slice(6);
      if (!have) need.push({ ...p, name: d.name, main });
      else if (live && main && !hooks.shows(id, p.key)) got.set(p.key, { blob: await store.loadImage(id, p.key), bitmap: null, name: d.name });
    }
  }
  // Also any picture that should be here and isn't (a download that was cut short).
  if (!live) for (const [key, d] of want) for (const p of picturesOf(key, d)) if (!here.has(p.key) && !need.some((n) => n.key === p.key)) need.push({ ...p, main: false });
  if (first?.offloaded) need.length = 0;     // (a board removed from this computer stays that way)
  count.total += need.length;
  progress();
  await inParallel(need, 6, async (p) => {
    try {
      const blob = await download(p.hash);
      await store.saveImage(id, p.key, blob);
      if (live && p.main) got.set(p.key, { blob, bitmap: null, name: p.name });
    } catch (err) { if (err.message === 'reconnect' || err instanceof TypeError) throw err; console.warn('Drive: image skipped', err); }
    count.images++;
    if (count.images % 5 === 0) progress();
  });
  for (const g of got.values()) g.bitmap ??= g.blob && await hooks.decode(g.blob, g.name || '');

  // Then the board, in one step. (Compared again with how it is this instant.)
  let done = false;
  await holdBoard(id, async () => {
    if (hooks.isOpen(id) !== live || (live && !hooks.ready(id))) return;
    const finish = (record, t) => {
      const updated = Math.max(record.updated || 0, parsed.updated || 0), changed = Math.max(record.changed || 0, parsed.changed || 0);
      const top = Math.max(updated, changed);
      return { updated, changed, drive: { folderId: folder.id, dataId: data.id, images: { ...(record.drive?.images || {}), ...images }, remoteTime, syncedAt: t.changedHere ? 0 : top } };
    };
    if (live) {
      const record = hooks.describe(id), t = together(record);
      renameIn(hooks.model(id), t.result.renamed);
      hooks.applyLive(id, t.result, t.mine.things, got, stamp);
      const next = finish(record, t);
      await hooks.save(id, next);
    } else {
      await store.updateBoard(id, (stored) => {
        const record = stored || hooks.newRecord(id), t = together(record);
        const next = applyTo(record, t.mine.things, t.result);
        for (const k of ['order', 'trashed']) if (record[k] !== undefined) next[k] = record[k];
        next.board.incoming = record.board?.incoming || [];
        return { ...next, ...finish(record, t) };
      });
    }
    await store.putState(`drive:${id}`, theirs);
    done = true;
  });
  return done;
}

const writeId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

// Send one board up: its folder (renamed if needed), new images, then board.json.
async function pushBoard(rec, root, folder, dataOf, hooks) {
  const id = rec.id;
  const d = { images: {}, ...(rec.drive || {}), binned: 0 };
  if (!folder) {
    folder = await createFolder(safeName(rec.name), root, { refboard: 'board', boardId: id });
    delete d.dataId;
  } else if (folder.name !== safeName(rec.name)) {
    await patch(folder.id, { name: safeName(rec.name) });
  }
  d.folderId = folder.id;
  // Note where things are, without touching anything else that may have changed meanwhile.
  const remember = async (more = {}) => {
    const drive = { ...d, ...more, images: { ...d.images } };
    driveUpdated(id, drive);
    await store.updateBoard(id, (now) => now && { ...now, drive });
  };
  await remember({ syncedAt: 0 });

  // New images, several at once. What's sent is noted as it goes, so if Melti is closed
  // halfway it carries on from there.
  const sendImages = async (board) => {
    const todo = boardFiles(board).filter((f) => !d.images[f.key]);
    let n = 0;
    await inParallel(todo, 4, async (f) => {
      const blob = await store.loadImage(id, f.id).catch(() => null);
      if (blob) {
        const up = await upload(blob, { name: `${safeName(String(f.name || 'image').replace(/\.[a-z0-9]{2,4}$/i, ''))}-${safeName(f.key)}.${extOf(blob.type)}`, parents: [folder.id], appProperties: { refboard: 'image', itemId: f.key } });
        d.images[f.key] = up.id;
      }
      n++;
      if (todo.length > 3) hooks.onProgress?.(`Sending “${rec.name}” to Drive… ${n} of ${todo.length} images`);
      if (n % 12 === 0) await remember({ syncedAt: 0 });
    });
    if (todo.length) await remember({ syncedAt: 0 });
  };
  await sendImages(rec.board);
  // The board as it is now: it may have changed while the images were going up.
  if (hooks.isOpen(id)) await hooks.beforeSync?.();
  const latest = await store.getBoard(id);
  if (!latest) return;
  await sendImages(latest.board);

  // Someone else saved it meanwhile? Then get theirs first, and combine.
  const dataId = d.dataId || dataOf.get(folder.id)?.id;
  if (dataId) {
    const there = await json(`${API}/files/${dataId}?fields=modifiedTime`);
    if (Date.parse(there.modifiedTime) > (d.remoteTime || 0)) { again = true; return; }
  }
  const seen = await store.getState(`drive:${id}`);
  const write = writeId(), history = seen?.write ? [...(seen.history || []), seen.write].slice(-60) : [];
  const { incoming, ...board } = latest.board || {};
  const images = Object.fromEntries(boardFiles(board).filter((f) => d.images[f.key]).map((f) => [f.key, d.images[f.key]]));
  const payload = new Blob([JSON.stringify({ name: latest.name, created: latest.created, updated: latest.updated, changed: latest.changed || 0, group: latest.group || '', look: latest.look, board, driveImages: images, write, history })], { type: 'application/json' });
  // Written down before sending: if the answer never arrives, we still know it was ours.
  const { prev, ...before } = seen || {};
  await store.putState(`drive:${id}`, { record: shared({ ...latest, board }), images, write, history, prev: seen ? before : null });
  let res;
  try {
    res = dataId ? await replace(dataId, payload) : await upload(payload, { name: 'board.json', parents: [folder.id], appProperties: { refboard: 'data' } });
  } catch (err) {
    if (!(err instanceof TypeError)) { if (seen) await store.putState(`drive:${id}`, seen); else await store.dropState(`drive:${id}`); }
    throw err;
  }
  // Images removed from the board go to Drive's bin (recoverable for 30 days).
  for (const [key, fileId] of Object.entries(d.images)) {
    if (!images[key]) { await trash(fileId).catch(() => {}); delete d.images[key]; }
  }
  d.dataId = res.id;
  d.remoteTime = Date.parse(res.modifiedTime) || Date.now();
  // Up to here it's sent. (Not "now": anything changed in the last seconds goes next time.)
  d.syncedAt = touched(latest);
  await remember();
}

// ---------- Boards kept only in Drive ----------
//
// A board can be removed from this computer to free space: its pictures are deleted here
// and stay in Drive, and come back when the board is opened.

// Is everything of this board safely in Drive (so its local pictures can go)?
export function fullyInDrive(rec) {
  const d = rec?.drive;
  if (!isConnected() || !d?.folderId || !d.dataId) return false;
  if (touched(rec) > (d.syncedAt || 0)) return false;
  return boardFiles(rec.board).every((f) => d.images?.[f.key]);
}

// Bring a board's pictures back from Drive. onProgress(done, total). Throws
// Error('reconnect') when Google needs a click to sign in again.
export async function downloadBoardFiles(rec, onProgress = () => {}) {
  if (!(await token())) throw new DriveError('reconnect');
  const files = boardFiles(rec.board).filter((f) => rec.drive?.images?.[f.key]);
  let done = 0, failed = 0;
  onProgress(0, files.length);
  await inParallel(files, 6, async (f) => {
    try {
      if (!(await store.loadImage(rec.id, f.id).catch(() => null))) await store.saveImage(rec.id, f.id, await download(rec.drive.images[f.key]));
    } catch (err) {
      if (err.message === 'reconnect') throw err;
      failed++;
    }
    onProgress(++done, files.length);
  });
  return { total: files.length, failed };
}

// main.js keeps the open boards' details in memory; it listens for this.
function driveUpdated(boardId, drive) {
  window.dispatchEvent(new CustomEvent('drive-updated', { detail: { boardId, drive } }));
}

// Unfinished uploads waiting in Drive (folders with pictures but no board), as last seen.
export const leftovers = () => load().leftovers || [];
export async function removeLeftover(folderId) {
  await trash(folderId);
  save({ leftovers: leftovers().filter((l) => l.id !== folderId) });
}

// A board was deleted for good here: remember it, so its Drive folder is removed at the
// next sync and it's never downloaded again.
export function markGone(boardId) {
  store.dropState(`drive:${boardId}`).catch(() => {});
  if (!isConnected()) return;
  save({ gone: [...new Set([...(load().gone || []), boardId])] });
}

const noteBinned = (id) => store.updateBoard(id, (now) => (now?.trashed ? { ...now, drive: { ...now.drive, binned: Date.now() } } : undefined));

// A board was deleted here: send its Drive folder to the bin too.
export async function removeBoard(rec) {
  if (!isConnected() || !rec?.drive?.folderId) return;
  try { await trash(rec.drive.folderId); await noteBinned(rec.id); } catch (err) { console.warn('Drive: could not remove folder', err); }
}

// ---------- The phone page: save photos to a board's folder ----------

export async function sendPhoto(boardId, file) {
  const s = load();
  let folderId = (s.boards || []).find((b) => b.id === boardId)?.folderId;
  if (!folderId) {
    const local = await store.getBoard(boardId);
    folderId = local?.drive?.folderId;
  }
  if (!folderId) throw new Error('That board isn\'t in Drive yet. Open Melti on your computer once so it syncs.');
  const name = safeName(file.name.replace(/\.[a-z0-9]+$/i, '')) || 'photo';
  await upload(file, { name: `${name}.${extOf(file.type)}`, parents: [folderId], appProperties: { refboard: 'incoming', name } });
}

// Refresh the list of boards in Drive (for the phone page).
export async function listDriveBoards() {
  const folders = await list(tagged('refboard', 'board'));
  const boards = folders.map((f) => ({ id: f.appProperties?.boardId, name: f.name, folderId: f.id, modified: f.modifiedTime })).filter((b) => b.id);
  save({ boards });
  return boards;
}

export const driveFolderUrl = () => (load().rootId ? `https://drive.google.com/drive/folders/${load().rootId}` : 'https://drive.google.com/');
