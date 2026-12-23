import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadEnvFile() {
  try {
    const txt = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
    for (const line of txt.split(/\r?\n/)) {
      if (!line || /^\s*#/.test(line)) continue;
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[m[1]] == null) process.env[m[1]] = v;
    }
  } catch {}
}
loadEnvFile();

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const HTML_FILE = path.join(__dirname, 'kkmdj_v3.html');
const DATA_DIR = path.join(__dirname, 'data');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
const PRESETS_FILE = path.join(__dirname, 'presets.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const EQ_KEYS = ['master', 'bass', 'mid', 'treble', 'gain', 'echo', 'filter', 'reverb'];
const DEFAULT_EQ = { master: 42, bass: 55, mid: 52, treble: 42, gain: 65, echo: 55, filter: 25, reverb: 65 };
const YT_ID = /^[\w-]{11}$/;
const SYNC_HOLD_MS = 1000;

let PRESETS = {};
try { PRESETS = JSON.parse(fs.readFileSync(PRESETS_FILE, 'utf8')); } catch { PRESETS = {}; }

const rooms = new Map();
const searchCache = new Map();
const uid = () => crypto.randomBytes(5).toString('hex');

function normalizeRoom(id) {
  return String(id || '').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16);
}

function genPartyCode() {
  for (let i = 0; i < 100; i++) {
    const code = 'KKM' + crypto.randomBytes(2).toString('hex').toUpperCase();
    if (!rooms.has(code)) return code;
  }
  return 'KKM' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

function newParty(code, hostKey) {
  return {
    id: code,
    createdAt: Date.now(),
    hostKey: hostKey || crypto.randomBytes(18).toString('hex'),
    host: { displayName: 'HOST' },
    now: null,
    playing: false,
    basePosition: 0,
    updatedAt: Date.now(),
    rev: 0,
    controlRev: 0,
    queue: [],
    playlist: [],
    history: [],
    eq: { ...DEFAULT_EQ },
    devices: new Map(),
    clients: new Set(),
    _timer: null,
    _holdTimer: null,
    _holdUntil: 0,
  };
}

function getParty(id) {
  const key = normalizeRoom(id);
  return key ? rooms.get(key) || null : null;
}

function clampEq(eq = {}) {
  const out = {};
  for (const k of EQ_KEYS) {
    const v = Number(eq[k]);
    out[k] = Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : DEFAULT_EQ[k];
  }
  return out;
}

function persistPayload() {
  return {
    parties: [...rooms.values()].map((r) => ({
      id: r.id,
      createdAt: r.createdAt,
      hostKey: r.hostKey,
      host: r.host,
      now: r.now,
      playing: r.playing,
      basePosition: r.basePosition,
      updatedAt: r.updatedAt,
      rev: r.rev,
      controlRev: r.controlRev,
      queue: r.queue,
      playlist: r.playlist,
      history: r.history,
      eq: r.eq,
    })),
  };
}

function loadParties() {
  try {
    const raw = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'));
    for (const r of raw.parties || raw.rooms || []) {
      const id = normalizeRoom(r.id);
      if (!id) continue;
      const room = newParty(id, r.hostKey);
      room.createdAt = Number(r.createdAt) || Date.now();
      room.host = { displayName: 'HOST' };
      room.now = r.now && YT_ID.test(r.now.id) ? { ...r.now, uid: r.now.uid || uid() } : null;
      room.playing = !!r.playing && !!room.now;
      room.basePosition = Math.max(0, Number(r.basePosition) || 0);
      room.updatedAt = Number(r.updatedAt) || Date.now();
      room.rev = Number(r.rev) || 0;
      room.controlRev = Number(r.controlRev) || 0;
      room.queue = (r.queue || []).filter((t) => t && YT_ID.test(t.id)).map((t) => ({ ...t, uid: t.uid || uid() }));
      room.playlist = (r.playlist || []).filter((t) => t && YT_ID.test(t.id)).map((t) => ({ ...t, uid: t.uid || uid() }));
      room.history = (r.history || []).filter((t) => t && YT_ID.test(t.id)).slice(-25);
      room.eq = clampEq(r.eq);
      rooms.set(id, room);
      if (room.playing) {
        const dur = room.now.duration || 0;
        if (dur > 0 && currentPosition(room) >= dur) {
          room.updatedAt = Date.now();
          room.basePosition = 0;
          setTimeout(() => { if (room.playing && room.now) advance(room); }, 50);
        } else scheduleEnd(room);
      }
    }
  } catch {}
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(ROOMS_FILE, JSON.stringify(persistPayload()));
    } catch (e) { console.error('persist failed:', e.message); }
  }, 250);
  saveTimer.unref?.();
}

function clearTimer(room) {
  if (room._timer) { clearTimeout(room._timer); room._timer = null; }
}

function currentPosition(room, at = Date.now()) {
  if (!room.now) return 0;
  let pos = Number(room.basePosition) || 0;
  if (room.playing) pos += Math.max(0, (at - room.updatedAt) / 1000);
  const dur = room.now.duration || 0;
  if (dur > 0) pos = Math.min(pos, dur);
  return Math.max(0, pos);
}

function scheduleEnd(room) {
  clearTimer(room);
  if (!room.playing || !room.now) return;
  const dur = room.now.duration || 0;
  if (dur <= 0) return;
  const wait = Math.min(24 * 60 * 60 * 1000, Math.max(200, (dur - currentPosition(room)) * 1000) + 1200);
  room._timer = setTimeout(() => { if (room.playing && room.now) advance(room); }, wait);
  room._timer.unref?.();
}

function cancelHold(room) {
  const had = !!(room._holdTimer || room._holdUntil);
  if (room._holdTimer) { clearTimeout(room._holdTimer); room._holdTimer = null; }
  room._holdUntil = 0;
  return had;
}

function scheduleHoldResume(room) {
  if (room._holdTimer) clearTimeout(room._holdTimer);
  const delay = Math.max(50, room._holdUntil - Date.now());
  room._holdTimer = setTimeout(() => {
    room._holdTimer = null;
    room._holdUntil = 0;
    if (!room.now) return;
    if (!room.playing) {
      room.playing = true;
      room.updatedAt = Date.now();
      room.controlRev = (room.controlRev || 0) + 1;
      room.rev++;
      scheduleEnd(room);
      save();
      broadcast(room);
    }
  }, delay);
  room._holdTimer.unref?.();
}

function startSyncHold(room) {
  if (!room.now) return;
  if (room._holdTimer) {
    room._holdUntil = Date.now() + SYNC_HOLD_MS;
    scheduleHoldResume(room);
    room.rev++;
    save();
    broadcast(room);
    return;
  }
  if (!room.playing) return;
  room.basePosition = currentPosition(room);
  room.playing = false;
  room.updatedAt = Date.now();
  clearTimer(room);
  room._holdUntil = Date.now() + SYNC_HOLD_MS;
  scheduleHoldResume(room);
  room.controlRev = (room.controlRev || 0) + 1;
  room.rev++;
  save();
  broadcast(room);
}

function snapshot(room) {
  const serverNow = Date.now();
  return {
    room: room.id,
    code: room.id,
    host: { displayName: (room.host && room.host.displayName) || 'HOST' },
    now: room.now,
    playing: room.playing,
    position: currentPosition(room, serverNow),
    serverNow,
    rev: room.rev,
    controlRev: room.controlRev || 0,
    syncHold: !!room._holdUntil,
    holdRemaining: room._holdUntil ? Math.max(0, room._holdUntil - serverNow) : 0,
    queue: room.queue,
    playlist: room.playlist,
    eq: room.eq,
    devices: [...room.devices.values()].map((d) => ({ id: d.deviceId, name: d.name, role: d.role })),
    history: room.history.length,
  };
}

function broadcast(room, snap, except) {
  const payload = `event: state\ndata: ${JSON.stringify(snap || snapshot(room))}\n\n`;
  for (const c of room.clients) {
    if (except && c.res === except) continue;
    try { c.res.write(payload); } catch {}
  }
}

function bump(room, bumpRev = true) {
  if (bumpRev) room.rev++;
  save();
  broadcast(room);
}

function sanitizeTrack(input) {
  if (!input || typeof input !== 'object') return null;
  const id = parseVideoId(input.id || input.videoId || input.url);
  if (!id) return null;
  const duration = Number(input.duration);
  return {
    uid: uid(),
    id,
    title: String(input.title || 'Song').replace(/[<>]/g, '').trim().slice(0, 200) || 'Song',
    author: String(input.author || 'YouTube').replace(/[<>]/g, '').trim().slice(0, 120) || 'YouTube',
    duration: Number.isFinite(duration) ? Math.max(0, Math.min(60 * 60 * 12, Math.round(duration))) : 0,
    thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
  };
}

function startTrack(room, track, { keepUid = false, pushHistory = true } = {}) {
  if (pushHistory && room.now) {
    room.history.push(room.now);
    if (room.history.length > 25) room.history = room.history.slice(-25);
  }
  room.now = { ...track, uid: keepUid && track.uid ? track.uid : uid() };
  room.playing = true;
  room.basePosition = 0;
  room.updatedAt = Date.now();
  room.controlRev = (room.controlRev || 0) + 1;
  scheduleEnd(room);
  bump(room);
}

function advance(room) {
  if (room.now) {
    room.history.push(room.now);
    if (room.history.length > 25) room.history = room.history.slice(-25);
  }
  if (room.queue.length) {
    const next = room.queue.shift();
    room.now = { ...next, uid: next.uid || uid() };
    room.playing = true;
    room.basePosition = 0;
    room.updatedAt = Date.now();
    scheduleEnd(room);
  } else {
    room.now = null;
    room.playing = false;
    room.basePosition = 0;
    room.updatedAt = Date.now();
    clearTimer(room);
  }
  room.controlRev = (room.controlRev || 0) + 1;
  bump(room);
}

function playPlaylistIdx(room, idx) {
  const item = room.playlist[idx];
  const upcoming = room.playlist.slice(idx + 1).map((t) => ({ ...t, uid: uid() }));
  if (upcoming.length) room.queue.push(...upcoming);
  startTrack(room, item, { keepUid: true });
}

function moveItem(list, index, dir) {
  const target = index + (dir < 0 ? -1 : 1);
  if (index < 0 || target < 0 || target >= list.length) return false;
  const [item] = list.splice(index, 1);
  list.splice(target, 0, item);
  return true;
}

function reorderTracks(list, order) {
  if (!Array.isArray(order) || !order.length) return null;
  const byUid = new Map(list.map((t) => [t.uid, t]));
  const next = [];
  for (const u of order.map(String)) {
    if (byUid.has(u)) { next.push(byUid.get(u)); byUid.delete(u); }
  }
  for (const t of list) if (byUid.has(t.uid)) next.push(t);
  if (next.length !== list.length) return null;
  if (!next.some((t, i) => t.uid !== list[i].uid)) return null;
  return next;
}

/* ---------------- youtube ---------------- */

function parseDur(text) {
  if (!text) return 0;
  const parts = String(text).split(':').map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

function extractVideos(data) {
  const out = [];
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.videoRenderer) {
      const v = node.videoRenderer;
      const id = v.videoId;
      const title = (v.title?.runs?.map((r) => r.text).join('') || v.title?.simpleText || '').trim();
      const duration = parseDur(v.lengthText?.simpleText);
      const live = !!v.badges?.some((b) => b.metadataBadgeRenderer?.style === 'BADGE_STYLE_TYPE_LIVE_NOW');
      const upcoming = v.upcomingEventData;
      if (id && YT_ID.test(id) && title && duration > 0 && !live && !upcoming && !seen.has(id)) {
        seen.add(id);
        out.push({
          id,
          title,
          author: (v.ownerText?.runs?.[0]?.text || v.longBylineText?.runs?.[0]?.text || 'YouTube').trim(),
          duration,
          thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
        });
      }
    }
    for (const k in node) walk(node[k]);
  };
  walk(data);
  return out;
}

function parseInitial(html) {
  let i = html.indexOf('var ytInitialData = ');
  if (i < 0) i = html.indexOf('window["ytInitialData"] = ');
  if (i < 0) i = html.indexOf('ytInitialData');
  if (i < 0) return null;
  const start = html.indexOf('{', i);
  const end = html.indexOf(';</script>', start);
  if (start < 0 || end < 0) return null;
  try { return JSON.parse(html.slice(start, end)); } catch { return null; }
}

async function ytSearchHtml(query) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAQ%253D%253D&hl=en&gl=US`;
  const r = await fetch(url, {
    headers: {
      'user-agent': UA,
      'accept-language': 'en-US,en;q=0.9',
      cookie: 'CONSENT=YES+cb.20210328-17-p0.en+FX+000; SOCS=CAI',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error('YouTube responded ' + r.status);
  const html = await r.text();
  const data = parseInitial(html);
  if (!data) throw new Error('Could not parse YouTube results');
  return extractVideos(data);
}

async function ytSearchInnertube(query) {
  const r = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': UA },
    body: JSON.stringify({
      context: { client: { clientName: 'WEB', clientVersion: '2.20241201.00.00', hl: 'en', gl: 'US' } },
      query,
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error('Innertube responded ' + r.status);
  return extractVideos(await r.json());
}

async function searchYouTube(query, limit = 20) {
  const key = query.trim().toLowerCase();
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.items.slice(0, limit);
  let items = [];
  try { items = await ytSearchHtml(query); } catch {}
  if (!items.length) {
    try { items = await ytSearchInnertube(query); } catch {}
  }
  if (items.length) {
    searchCache.set(key, { at: Date.now(), items });
    if (searchCache.size > 200) searchCache.delete([...searchCache.keys()][0]);
  }
  return items.slice(0, limit);
}

function parseVideoId(input) {
  if (!input) return null;
  const s = String(input).trim();
  if (YT_ID.test(s)) return s;
  try {
    const u = new URL(s);
    const v = u.searchParams.get('v');
    if (v && YT_ID.test(v)) return v;
    const m = u.pathname.match(/\/(?:shorts|embed|live)\/([\w-]{11})/);
    if (m) return m[1];
  } catch {}
  const m = s.match(/(?:v=|\/shorts\/|\/embed\/|\/live\/|youtu\.be\/)([\w-]{11})/);
  return m ? m[1] : null;
}

async function resolveVideo(input) {
  const id = parseVideoId(input);
  if (!id) return null;
  let title = 'Song';
  let author = 'YouTube';
  let duration = 0;
  try {
    const r = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}&format=json`, {
      signal: AbortSignal.timeout(8000),
    });
    if (r.ok) {
      const j = await r.json();
      title = j.title || title;
      author = j.author_name || author;
    }
  } catch {}
  try {
    const r = await fetch(`https://www.youtube.com/watch?v=${id}&hl=en`, {
      headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9', cookie: 'CONSENT=YES+' },
      signal: AbortSignal.timeout(8000),
    });
    if (r.ok) {
      const html = await r.text();
      const m = html.match(/"lengthSeconds":"(\d+)"/);
      if (m) duration = Number(m[1]);
    }
  } catch {}
  return { id, title, author, duration, thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg` };
}

/* ---------------- http helpers ---------------- */

function lanUrls() {
  const out = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(`http://${a.address}:${PORT}`);
    }
  }
  return out;
}

function json(res, status, obj) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, authorization, x-host-key',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
  });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 200000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => {
      buf += c;
      if (buf.length > limit) { req.destroy(); reject(new Error('Body too large')); }
    });
    req.on('end', () => {
      if (!buf) return resolve({});
      try { resolve(JSON.parse(buf)); } catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function serveHtml(res) {
  try {
    const html = fs.readFileSync(HTML_FILE, 'utf8');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(html);
  } catch {
    json(res, 500, { error: 'kkmdj_v3.html not found' });
  }
}

function presetsPublic() {
  return Object.entries(PRESETS).map(([id, p]) => ({
    id,
    name: p.name,
    desc: p.desc || '',
    count: (p.tracks || []).length,
    preview: (p.tracks || []).slice(0, 4).map((t) => ({ title: t.title, author: t.author, duration: t.duration, thumb: `https://i.ytimg.com/vi/${t.id}/mqdefault.jpg` })),
  }));
}

function getHostKey(req, url, body) {
  let key = '';
  const h = req.headers.authorization;
  if (h && /^Bearer\s+/i.test(h)) key = h.replace(/^Bearer\s+/i, '').trim();
  if (!key && req.headers['x-host-key']) key = String(req.headers['x-host-key']).trim();
  if (!key && body && typeof body.key === 'string') key = body.key.trim();
  if (!key && url) key = String(url.searchParams.get('key') || '').trim();
  return key;
}

/* ---------------- sse ---------------- */

function handleEvents(req, res, room, url) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'access-control-allow-origin': '*',
  });
  res.flushHeaders?.();
  res.write('retry: 1500\n\n');
  const deviceId = String(url.searchParams.get('device') || '').replace(/[^\w-]/g, '').slice(0, 40) || 'anon-' + uid();
  const key = String(url.searchParams.get('key') || '');
  const role = key && room.hostKey && key === room.hostKey ? 'host' : 'player';
  const name = String(url.searchParams.get('name') || (role === 'host' ? 'HOST' : 'PHONE')).replace(/[<>]/g, '').trim().slice(0, 32) || 'PHONE';
  const client = { res, deviceId };
  room.clients.add(client);
  room.devices.set(deviceId, { deviceId, id: deviceId, name, role, lastSeen: Date.now() });
  try { res.write(`event: state\ndata: ${JSON.stringify(snapshot(room))}\n\n`); } catch {}
  broadcast(room, null, res);
  req.on('close', () => {
    room.clients.delete(client);
    if (![...room.clients].some((c) => c.deviceId === deviceId)) room.devices.delete(deviceId);
    bump(room, false);
  });
}

/* ---------------- mutations ---------------- */

async function handleMutation(req, res, room, rest, body, key) {
  const action = rest[0];
  const sub = rest[1];
  const deviceId = String(body.device || '').replace(/[^\w-]/g, '').slice(0, 40);
  const isHost = !!key && !!room.hostKey && key === room.hostKey;
  const hostOnly = ['play', 'pause', 'resume', 'toggle', 'seek', 'next', 'prev', 'queue', 'playlist', 'eq', 'volume'];
  if (hostOnly.includes(action) && !isHost) {
    return json(res, 403, { error: 'Only the party host can control the music' });
  }
  const revBefore = room.rev;
  const holdCancelled = isHost && hostOnly.includes(action) ? cancelHold(room) : false;

  switch (action) {
    case 'ready': {
      startSyncHold(room);
      return json(res, 200, { ok: true, state: snapshot(room) });
    }
    case 'join':
    case 'name': {
      const name = String(body.name || '').replace(/[<>]/g, '').trim().slice(0, 32);
      if (deviceId && name) room.devices.set(deviceId, { deviceId, id: deviceId, name, role: isHost ? 'host' : 'player', lastSeen: Date.now() });
      broadcast(room, null);
      return json(res, 200, { ok: true, state: snapshot(room) });
    }
    case 'play': {
      if (body.source === 'playlist' || body.source === 'playlist-play') {
        const idx = room.playlist.findIndex((t) => t.uid === body.uid);
        if (idx < 0) return json(res, 404, { error: 'Track not found in playlist' });
        playPlaylistIdx(room, idx);
      } else if (body.source === 'queue') {
        const idx = room.queue.findIndex((t) => t.uid === body.uid);
        if (idx < 0) return json(res, 404, { error: 'Track not found in queue' });
        const [item] = room.queue.splice(idx, 1);
        startTrack(room, item, { keepUid: true });
      } else {
        const track = sanitizeTrack(body.track);
        if (!track) return json(res, 400, { error: 'Invalid song' });
        startTrack(room, track);
      }
      break;
    }
    case 'pause': {
      if (room.now && room.playing) {
        room.basePosition = currentPosition(room);
        room.playing = false;
        room.updatedAt = Date.now();
        room.controlRev = (room.controlRev || 0) + 1;
        clearTimer(room);
        bump(room);
      }
      break;
    }
    case 'resume': {
      if (!room.now) {
        if (room.queue.length) {
          const next = room.queue.shift();
          startTrack(room, next, { keepUid: true, pushHistory: false });
        } else if (room.playlist.length) {
          playPlaylistIdx(room, 0);
        }
      } else if (!room.playing) {
        room.basePosition = currentPosition(room);
        room.playing = true;
        room.updatedAt = Date.now();
        room.controlRev = (room.controlRev || 0) + 1;
        scheduleEnd(room);
        bump(room);
      }
      break;
    }
    case 'toggle': {
      if (room.playing) {
        if (room.now) {
          room.basePosition = currentPosition(room);
          room.playing = false;
          room.updatedAt = Date.now();
          room.controlRev = (room.controlRev || 0) + 1;
          clearTimer(room);
          bump(room);
        }
      } else if (room.now) {
        room.basePosition = currentPosition(room);
        room.playing = true;
        room.updatedAt = Date.now();
        room.controlRev = (room.controlRev || 0) + 1;
        scheduleEnd(room);
        bump(room);
      } else if (room.queue.length) {
        const next = room.queue.shift();
        startTrack(room, next, { keepUid: true, pushHistory: false });
      } else if (room.playlist.length) {
        playPlaylistIdx(room, 0);
      }
      break;
    }
    case 'seek': {
      if (!room.now) break;
      let pos = Number(body.position);
      if (!Number.isFinite(pos)) return json(res, 400, { error: 'Invalid position' });
      const dur = room.now.duration || 0;
      pos = Math.max(0, dur > 0 ? Math.min(pos, Math.max(0, dur - 0.05)) : pos);
      room.basePosition = pos;
      room.updatedAt = Date.now();
      room.controlRev = (room.controlRev || 0) + 1;
      if (room.playing) scheduleEnd(room);
      bump(room);
      break;
    }
    case 'next': {
      if (room.now || room.queue.length) advance(room);
      break;
    }
    case 'prev': {
      if (room.history.length) {
        const prev = room.history.pop();
        if (room.now) room.queue.unshift(room.now);
        room.now = { ...prev, uid: prev.uid || uid() };
        room.playing = true;
        room.basePosition = 0;
        room.updatedAt = Date.now();
        room.controlRev = (room.controlRev || 0) + 1;
        scheduleEnd(room);
        bump(room);
      } else if (room.now) {
        room.basePosition = 0;
        room.updatedAt = Date.now();
        room.controlRev = (room.controlRev || 0) + 1;
        if (room.playing) scheduleEnd(room);
        bump(room);
      }
      break;
    }
    case 'ended': {
      if (room.now && body.uid && body.uid === room.now.uid) advance(room);
      break;
    }
    case 'queue': {
      if (sub === 'add') {
        const track = sanitizeTrack(body.track);
        if (!track) return json(res, 400, { error: 'Invalid song' });
        if (body.next) room.queue.unshift(track);
        else room.queue.push(track);
        bump(room);
      } else if (sub === 'remove') {
        const idx = room.queue.findIndex((t) => t.uid === body.uid);
        if (idx >= 0) { room.queue.splice(idx, 1); bump(room); }
      } else if (sub === 'move') {
        const idx = room.queue.findIndex((t) => t.uid === body.uid);
        if (idx >= 0 && moveItem(room.queue, idx, Number(body.dir) < 0 ? -1 : 1)) bump(room);
      } else if (sub === 'clear') {
        if (room.queue.length) { room.queue = []; bump(room); }
      } else if (sub === 'reorder') {
        const next = reorderTracks(room.queue, body.order);
        if (next) { room.queue = next; bump(room); }
      } else if (sub === 'play') {
        const idx = room.queue.findIndex((t) => t.uid === body.uid);
        if (idx >= 0) {
          const [item] = room.queue.splice(idx, 1);
          startTrack(room, item, { keepUid: true });
        }
      } else return json(res, 404, { error: 'Unknown queue action' });
      break;
    }
    case 'playlist': {
      if (sub === 'add') {
        const track = sanitizeTrack(body.track);
        if (!track) return json(res, 400, { error: 'Invalid song' });
        if (room.playlist.some((t) => t.id === track.id)) {
          return json(res, 200, { ok: true, duplicate: true, state: snapshot(room) });
        }
        room.playlist.push(track);
        bump(room);
      } else if (sub === 'remove') {
        const idx = room.playlist.findIndex((t) => t.uid === body.uid);
        if (idx >= 0) { room.playlist.splice(idx, 1); bump(room); }
      } else if (sub === 'move') {
        const idx = room.playlist.findIndex((t) => t.uid === body.uid);
        if (idx >= 0 && moveItem(room.playlist, idx, Number(body.dir) < 0 ? -1 : 1)) bump(room);
      } else if (sub === 'clear') {
        if (room.playlist.length) { room.playlist = []; bump(room); }
      } else if (sub === 'reorder') {
        const next = reorderTracks(room.playlist, body.order);
        if (next) { room.playlist = next; bump(room); }
      } else if (sub === 'queue') {
        const from = body.uid ? room.playlist.findIndex((t) => t.uid === body.uid) : 0;
        if (from < 0) return json(res, 404, { error: 'Track not found in playlist' });
        const items = room.playlist.slice(from).map((t) => ({ ...t, uid: uid() }));
        if (!items.length) return json(res, 200, { ok: true, state: snapshot(room) });
        room.queue.push(...items);
        bump(room);
      } else if (sub === 'play') {
        const idx = room.playlist.findIndex((t) => t.uid === body.uid);
        if (idx < 0) return json(res, 404, { error: 'Track not found in playlist' });
        playPlaylistIdx(room, idx);
      } else return json(res, 404, { error: 'Unknown playlist action' });
      break;
    }
    case 'eq': {
      room.eq = clampEq({ ...room.eq, ...(body.patch || body) });
      bump(room);
      break;
    }
    case 'volume': {
      const v = Number(body.volume);
      if (!Number.isFinite(v)) return json(res, 400, { error: 'Invalid volume' });
      room.eq = clampEq({ ...room.eq, master: v });
      bump(room);
      break;
    }
    default:
      return json(res, 404, { error: 'Unknown action' });
  }
  if (holdCancelled && room.rev === revBefore) {
    room.rev++;
    save();
    broadcast(room);
  }
  return json(res, 200, { ok: true, state: snapshot(room) });
}

/* ---------------- api router ---------------- */

async function handleApi(req, res, p, url) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type, authorization, x-host-key',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
    });
    return res.end();
  }
  const parts = p.split('/').filter(Boolean);

  if (parts[1] === 'time' && req.method === 'GET') return json(res, 200, { t: Date.now() });
  if (parts[1] === 'info' && req.method === 'GET') return json(res, 200, { lanUrls: lanUrls(), port: PORT });
  if (parts[1] === 'presets' && req.method === 'GET') return json(res, 200, { presets: presetsPublic() });

  if (parts[1] === 'search' && req.method === 'GET') {
    const q = String(url.searchParams.get('q') || '').trim();
    if (!q) return json(res, 400, { error: 'Missing query' });
    const limit = Math.max(1, Math.min(30, Number(url.searchParams.get('limit')) || 20));
    if (/^https?:\/\//i.test(q) || /(?:youtube\.com|youtu\.be)\//i.test(q)) {
      const video = await resolveVideo(q);
      if (!video) return json(res, 400, { error: 'Could not read that link' });
      return json(res, 200, { items: [video] });
    }
    const items = await searchYouTube(q, limit);
    if (!items.length) return json(res, 200, { items: [], error: 'No playable results found — try another search' });
    return json(res, 200, { items });
  }
  if (parts[1] === 'video' && req.method === 'GET') {
    const video = await resolveVideo(url.searchParams.get('id') || url.searchParams.get('url'));
    if (!video) return json(res, 400, { error: 'Invalid song id or URL' });
    return json(res, 200, { item: video });
  }

  if (parts[1] === 'parties') {
    if (parts.length === 2 && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const code = genPartyCode();
      const hostKey = crypto.randomBytes(18).toString('hex');
      const room = newParty(code, hostKey);
      const preset = body.presetId && PRESETS[body.presetId];
      if (preset && Array.isArray(preset.tracks)) {
        room.playlist = preset.tracks.map((t) => sanitizeTrack(t)).filter(Boolean);
      }
      rooms.set(code, room);
      save();
      return json(res, 200, { ok: true, party: { code, preset: preset ? { id: body.presetId, name: preset.name } : null }, hostKey, state: snapshot(room) });
    }
    if (parts.length >= 3) {
      const room = getParty(parts[2]);
      const rest = parts.slice(3);
      if (!room) return json(res, 404, { error: 'No party found with that code' });
      if (req.method === 'GET' && rest[0] === 'events') return handleEvents(req, res, room, url);
      if (req.method === 'GET' && rest[0] === 'state') {
        const key = getHostKey(req, url, null);
        const role = key && room.hostKey && key === room.hostKey ? 'host' : 'player';
        return json(res, 200, { state: snapshot(room), role });
      }
      if (req.method === 'POST' && rest[0] === 'join') {
        const body = await readBody(req).catch(() => ({}));
        const key = getHostKey(req, url, body);
        const role = key && room.hostKey && key === room.hostKey ? 'host' : 'player';
        return json(res, 200, { ok: true, role, state: snapshot(room) });
      }
      if (req.method === 'POST' && rest.length) {
        let body;
        try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
        return handleMutation(req, res, room, rest, body, getHostKey(req, url, body));
      }
    }
    return json(res, 404, { error: 'Party route not found' });
  }

  return json(res, 404, { error: 'Route not found' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const p = decodeURIComponent(url.pathname);
    if (req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/kkmdj_v3.html' || /^\/(?:party|room)\/[^/]+\/?$/.test(p))) {
      return serveHtml(res);
    }
    if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (p.startsWith('/api/')) return await handleApi(req, res, p, url);
    return json(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: 'Server error' });
    else try { res.end(); } catch {}
  }
});

setInterval(() => {
  for (const room of rooms.values()) {
    for (const c of room.clients) {
      try { c.res.write(': hb\n\n'); } catch {}
    }
  }
}, 20000).unref();

loadParties();
server.listen(PORT, HOST, () => {
  console.log(`POCKET DJ server running on http://localhost:${PORT}`);
  for (const u of lanUrls()) console.log(`  LAN: ${u}`);
});
