// How two copies of a board are combined. No network or screen here, only the rules.
//
// A board is split into things, each with a key: "meta" (name, project, look…),
// "image:12", "note:34", "stroke:56"… For each thing we remember its `base`:
//   { rev, data, seen }   data: what Drive had; seen: how that same version looked on
//                         this computer (left out when it's identical)
// Whatever differs from `seen` was changed here; whatever arrives with a higher rev was
// changed elsewhere. The two are combined property by property, so moving an image on one
// computer and captioning it on another keeps both. Only when both changed the very same
// property does the later one win. A thing deleted on one side and edited on the other
// is kept: nothing you worked on disappears.

const LISTS = [['items', 'image'], ['strokes', 'stroke'], ['notes', 'note'], ['shapes', 'shape'], ['frames', 'frame'], ['palettes', 'palette'], ['storyboards', 'story']];
const META = ['name', 'group', 'look', 'order', 'trashed', 'created'];
// Properties that only make sense together count as one.
const TOGETHER = { pic: 'picture', layers: 'picture', sketch: 'picture', file: 'picture' };

// The same text for the same content, whatever order its properties are in.
export function same(a, b) { return a === b || text(a) === text(b); }
function text(v) {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(text).join()}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined && v[k] !== null).sort().map((k) => `${JSON.stringify(k)}:${text(v[k])}`).join()}}`;
}
const seenOf = (b) => (b ? b.seen || b.data : null);

// The pictures an image needs: [{ key: where it's kept here, hash }].
export function picturesOf(key, data) {
  if (!data || !key.startsWith('image:')) return [];
  return [...(data.pic ? [{ key: key.slice(6), hash: data.pic }] : []), ...Object.entries(data.layers || {}).map(([k, hash]) => ({ key: k, hash }))];
}
export const pictureKeys = (item) => [String(item.id), ...(item.sketch?.layers || []).map((l) => String(l.key))];

// A board's record, split into things: Map key -> data. `hashOf(pictureKey)` gives a
// picture's fingerprint (undefined: not known). Images whose picture isn't known, and that
// Drive doesn't have either, are listed in `held`: they wait until it is.
export function split(record, base, hashOf) {
  const out = new Map(), held = [];
  const meta = {};
  for (const k of META) if (record[k] !== undefined && record[k] !== null && record[k] !== '') meta[k] = record[k];
  out.set('meta', meta);
  for (const [list, kind] of LISTS) {
    const rows = (record.board?.[list] || []).filter((d) => d && d.id !== undefined && d.id !== null);
    const zs = heights(rows.map((d) => seenOf(base.get(`${kind}:${d.id}`))?.z));
    rows.forEach((d, i) => {
      const key = `${kind}:${d.id}`;
      const data = { ...d, z: zs[i] };
      if (kind === 'image') {
        const seen = seenOf(base.get(key));
        const [main, ...layers] = pictureKeys(d).map((k) => [k, hashOf(k) ?? (k === String(d.id) ? seen?.pic : seen?.layers?.[k])]);
        if (!main[1] || layers.some((l) => !l[1])) {
          if (!seen) { held.push(key); return; }
          for (const p of ['pic', 'layers', 'sketch', 'file']) { if (seen[p] === undefined) delete data[p]; else data[p] = seen[p]; }
        } else {
          data.pic = main[1];
          if (layers.length) data.layers = Object.fromEntries(layers);
        }
      }
      out.set(key, data);
    });
  }
  return { things: out, held };
}

// Things are drawn in the order of their `z`. Give each one in a list a z that fits its
// place, changing as few as possible (so bringing one image to the front changes only it).
export function heights(old) {
  const n = old.length, best = [], from = new Array(n).fill(-1);
  for (let i = 0; i < n; i++) {        // the longest run that's already in order stays
    if (typeof old[i] !== 'number') continue;
    let lo = 0, hi = best.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (old[best[m]] < old[i]) lo = m + 1; else hi = m; }
    from[i] = lo ? best[lo - 1] : -1;
    best[lo] = i;
  }
  const keep = new Set();
  for (let i = best.length ? best[best.length - 1] : -1; i >= 0; i = from[i]) keep.add(i);
  const z = new Array(n);
  let prev = null;
  for (let i = 0; i < n;) {
    if (keep.has(i)) { prev = z[i] = old[i]; i++; continue; }
    let j = i;
    while (j < n && !keep.has(j)) j++;
    const next = j < n ? old[j] : null, count = j - i;
    const start = prev ?? (next === null ? 0 : next - count - 1);
    const step = next === null ? 1 : (next - start) / (count + 1);
    if (step < 1e-7) return old.map((_, k) => k + 1);   // no room left between two: number them afresh
    for (let k = 0; k < count; k++) z[i + k] = start + step * (k + 1);
    prev = z[j - 1];
    i = j;
  }
  return z;
}

// Are these two different things that happen to have the same number? (Only possible for
// boards from before numbers were made unique.)
function strangers(key, a, b) {
  const [kind, id] = key.split(':');
  if (Number(id) > 1e9) return false;      // (one of the new, unique numbers)
  if (kind === 'image') return !same(a.pic, b.pic) && !(a.sketch && b.sketch);
  if (kind === 'stroke') return !same(a.points, b.points);
  if (kind === 'note') return !same(a.text, b.text);
  return false;
}

// Combine. things: this computer's; stamp: when it last changed here; base: Map key ->
// base; rows: what arrived, [{ key, rev, data, stamp }]. Returns what to do:
//   set     Map key -> data to put on this board       remove   [keys] to take off it
//   base    Map key -> new base                         renamed  Map old id -> new id
//   gone    the whole board was deleted for good elsewhere
export function combine(things, stamp, base, rows, newId) {
  const out = { set: new Map(), remove: [], base: new Map(), renamed: new Map(), gone: false };
  for (const row of rows) {
    const { key, rev, data } = row;
    const b = base.get(key);
    if (b && b.rev >= rev) continue;
    const mine = things.get(key), seen = seenOf(b);
    if (!data) {
      const changed = mine && (seen ? !same(mine, seen) : stamp > row.stamp);
      out.base.set(key, { rev, data: null });
      if (key === 'meta') { out.gone = true; continue; }
      if (mine && !changed) out.remove.push(key);
      continue;
    }
    if (!mine) {
      // New here; or deleted here but changed elsewhere since: it comes back.
      out.set.set(key, data);
      out.base.set(key, { rev, data });
      continue;
    }
    if (!seen && !same({ ...mine, z: 0 }, { ...data, z: 0 }) && strangers(key, mine, data)) {
      const [kind, old] = key.split(':'), id = newId(key);
      const copy = { ...mine, id };
      if (copy.file) copy.file = copy.file.replace(`/${old}.`, `/${id}.`);
      out.renamed.set(`${kind}:${old}`, id);
      out.set.set(`${kind}:${id}`, copy);
      out.set.set(key, data);
      out.base.set(key, { rev, data });
      continue;
    }
    const later = stamp > row.stamp, before = seen ? b.data : null;
    const result = {}, nowSeen = {};
    const props = new Set([...Object.keys(mine), ...Object.keys(data), ...Object.keys(seen || {})]);
    const units = new Map();
    for (const p of props) { const u = TOGETHER[p] || p; units.set(u, [...(units.get(u) || []), p]); }
    for (const list of units.values()) {
      const here = list.some((p) => !same(mine[p], seen?.[p]));
      const there = list.some((p) => !same(data[p], before?.[p]));
      const keep = here && there ? later : !there;       // keep what's on this computer?
      const pending = here && keep;                      // …and still has to be sent
      for (const p of list) {
        const v = keep ? mine[p] : data[p];
        if (v !== undefined) result[p] = v;
        const s = pending ? data[p] : v;
        if (s !== undefined) nowSeen[p] = s;
      }
    }
    if (!same(result, mine)) out.set.set(key, result);
    out.base.set(key, { rev, data, ...(same(nowSeen, data) ? {} : { seen: nowSeen }) });
  }
  return out;
}

// What this computer has to send: [{ key, base, data (null: deleted), seen }].
export function changesOf(things, held, base) {
  const out = [], waiting = new Set(held);
  for (const [key, mine] of things) {
    const b = base.get(key), seen = seenOf(b);
    if (seen && same(mine, seen)) continue;
    let data = mine;
    if (seen) {
      // Drive's version with only what changed here on top.
      data = { ...b.data };
      for (const p of new Set([...Object.keys(mine), ...Object.keys(seen)])) {
        if (same(mine[p], seen[p])) continue;
        if (mine[p] === undefined) delete data[p]; else data[p] = mine[p];
      }
    }
    out.push({ key, base: b?.rev || 0, data, seen: mine });
  }
  for (const [key, b] of base) if (b.data && !things.has(key) && !waiting.has(key)) out.push({ key, base: b.rev, data: null });
  return out;
}

// Put combined changes into a stored board (one that isn't on screen).
export function applyTo(record, things, result) {
  const all = new Map(things);
  for (const k of result.remove) all.delete(k);
  for (const [k, d] of result.set) all.set(k, d);
  const board = { ...(record.board || {}) };
  const known = new Set(things.keys());
  for (const [list, kind] of LISTS) {
    const rows = [...all].filter(([k]) => k.startsWith(`${kind}:`)).map(([, d]) => d).sort((a, b) => a.z - b.z || (String(a.id) < String(b.id) ? -1 : 1));
    // (Images still waiting for their picture aren't in `things`: they stay as they are.)
    const waiting = (board[list] || []).filter((d) => d && !known.has(`${kind}:${d.id}`) && !all.has(`${kind}:${d.id}`));
    board[list] = [...rows.map(({ z, pic, layers, ...d }) => d), ...waiting];
  }
  renameIn(board, result.renamed);
  const meta = all.get('meta') || {};
  const next = { ...record, board };
  for (const k of META) { if (meta[k] === undefined) { if (k !== 'name' && k !== 'created') delete next[k]; } else next[k] = meta[k]; }
  return next;
}

// Images that got a new number: storyboards, colour scripts and paint-overs follow.
export function renameIn(board, renamed) {
  const to = (id) => renamed.get(`image:${id}`) ?? id;
  if (![...renamed.keys()].some((k) => k.startsWith('image:'))) return;
  for (const sb of board.storyboards || []) for (const p of sb.panels || []) if (p.art != null) p.art = to(p.art);
  for (const it of board.items || []) {
    if (it.script?.ids) it.script = { ...it.script, ids: it.script.ids.map(to) };
    if (it.sketch?.base != null) it.sketch = { ...it.sketch, base: to(it.sketch.base) };
  }
}
