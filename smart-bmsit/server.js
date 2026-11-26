'use strict';
/**
 * SMART BMSIT - Campus Issue Reporting System (backend)
 *
 * Zero npm dependencies: uses only Node.js built-in modules
 *   http / https / crypto / fs / node:sqlite  (Node 22.5+ required)
 *
 * Roles
 *   student : logs in with USN + password, reports campus issues
 *   worker  : registered staff (plumber, electrician...), gets notified, accepts and completes jobs
 *   admin   : sees everything, can assign jobs to workers
 */

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

/* ------------------------------------------------------------------ config */

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:smartbmsit@example.com';

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const CATEGORIES = ['Plumbing', 'Electrical', 'Carpentry', 'Cleaning', 'Network', 'Other'];
const LF_CATEGORIES = ['Phone', 'Wallet', 'ID card', 'Keys', 'Books', 'Bag', 'Bottle', 'Other'];
const BUILDINGS = [
  'Boys Hostel', 'Girls Hostel', 'Main Academic Block', 'Library', 'Canteen',
  'Computer Labs', 'Workshop / Labs', 'Sports Ground', 'Auditorium', 'Parking Area', 'Other'
];

/* ------------------------------------------------------------------ crypto helpers */

const b64u = (buf) => Buffer.from(buf).toString('base64url');

function loadSecret() {
  if (process.env.APP_SECRET) return process.env.APP_SECRET;
  const file = path.join(DATA_DIR, 'secret.key');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  const s = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, s, { mode: 0o600 });
  return s;
}
const SECRET = loadSecret();

function signToken(payload) {
  const body = b64u(JSON.stringify({ ...payload, exp: Date.now() + 30 * 24 * 3600 * 1000 }));
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    return payload.exp > Date.now() ? payload : null;
  } catch {
    return null;
  }
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 32);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function checkPassword(pw, stored) {
  const [saltHex, hashHex] = String(stored).split(':');
  if (!saltHex || !hashHex) return false;
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 32);
  const expected = Buffer.from(hashHex, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

/* ------------------------------------------------------------------ database */

const db = new DatabaseSync(path.join(DATA_DIR, 'smartbmsit.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    role          TEXT NOT NULL CHECK (role IN ('student','worker','admin')),
    login_id      TEXT NOT NULL UNIQUE,      -- USN for students, mobile for workers, username for admin
    name          TEXT NOT NULL,
    phone         TEXT,
    trade         TEXT,                      -- workers only (Plumbing, Electrical ...)
    password_hash TEXT NOT NULL,
    created_at    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS issues (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id      INTEGER NOT NULL REFERENCES users(id),
    category        TEXT NOT NULL,
    description     TEXT NOT NULL,
    building        TEXT NOT NULL,
    place           TEXT,
    photo           TEXT,
    status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved')),
    worker_id       INTEGER REFERENCES users(id),
    created_at      TEXT NOT NULL,
    accepted_at     TEXT,
    completed_at    TEXT,
    completion_note TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_issues_status   ON issues(status);
  CREATE INDEX IF NOT EXISTS idx_issues_student  ON issues(student_id);
  CREATE INDEX IF NOT EXISTS idx_issues_worker   ON issues(worker_id);

  CREATE TABLE IF NOT EXISTS notifications (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    issue_id   INTEGER REFERENCES issues(id),
    title      TEXT NOT NULL,
    message    TEXT NOT NULL,
    is_read    INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, is_read);

  CREATE TABLE IF NOT EXISTS push_subs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    endpoint   TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );
`);

const now = () => new Date().toISOString();
const one = (sql, ...p) => db.prepare(sql).get(...p);
const all = (sql, ...p) => db.prepare(sql).all(...p);
const run = (sql, ...p) => db.prepare(sql).run(...p);

/* ---- parking + lost & found tables, and a link column on notifications (safe on existing databases) ---- */
db.exec(`
  CREATE TABLE IF NOT EXISTS parking_slots (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    code       TEXT NOT NULL UNIQUE,            -- P1, P2 ... (the ESP32 uses these codes)
    zone       TEXT NOT NULL,
    occupied   INTEGER NOT NULL DEFAULT 0,
    changed_at TEXT NOT NULL,
    seen_at    TEXT,                            -- last time a sensor reported this slot
    source     TEXT NOT NULL DEFAULT 'manual'   -- 'sensor' or 'manual'
  );

  CREATE TABLE IF NOT EXISTS lost_found (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id),
    kind        TEXT NOT NULL CHECK (kind IN ('lost','found')),
    category    TEXT NOT NULL,
    title       TEXT NOT NULL,
    description TEXT,
    building    TEXT NOT NULL,
    place       TEXT,
    photo       TEXT,
    contact     TEXT,
    status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','returned')),
    created_at  TEXT NOT NULL,
    resolved_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_lf_status ON lost_found(status, kind);
`);
if (!all('PRAGMA table_info(notifications)').some((c) => c.name === 'link')) {
  db.exec('ALTER TABLE notifications ADD COLUMN link TEXT');
}

function seed() {
  if (!one("SELECT 1 AS x FROM users WHERE role = 'admin'")) {
    run(
      'INSERT INTO users (role, login_id, name, password_hash, created_at) VALUES (?,?,?,?,?)',
      'admin', 'admin', 'Campus Admin', hashPassword(process.env.ADMIN_PASSWORD || 'admin123'), now()
    );
  }
  if (process.env.SEED_DEMO !== '0' && !one("SELECT 1 AS x FROM users WHERE role IN ('student','worker')")) {
    const ins = 'INSERT INTO users (role, login_id, name, phone, trade, password_hash, created_at) VALUES (?,?,?,?,?,?,?)';
    run(ins, 'student', '1AB22CS001', 'Demo Student', '9000000000', null, hashPassword('student123'), now());
    run(ins, 'worker', '9000000001', 'Ramesh (Plumber)', '9000000001', 'Plumbing', hashPassword('worker123'), now());
    run(ins, 'worker', '9000000002', 'Suresh (Electrician)', '9000000002', 'Electrical', hashPassword('worker123'), now());
  }
}
seed();

function seedParking() {
  if (Number(one('SELECT COUNT(*) AS c FROM parking_slots').c) > 0) return;
  const n = Math.min(500, Math.max(1, Number(process.env.PARKING_SLOTS) || 6));
  for (let k = 1; k <= n; k++) {
    run('INSERT INTO parking_slots (code, zone, occupied, changed_at) VALUES (?,?,0,?)', `P${k}`, 'Main gate parking', now());
  }
}
seedParking();

/* ------------------------------------------------------------------ web push (empty-payload VAPID push) */

function loadVapid() {
  const file = path.join(DATA_DIR, 'vapid.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  const keys = { privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), publicKey: b64u(raw) };
  fs.writeFileSync(file, JSON.stringify(keys), { mode: 0o600 });
  return keys;
}
const VAPID = loadVapid();

function vapidAuthHeader(endpoint) {
  const aud = new URL(endpoint).origin;
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT }));
  const data = `${header}.${claims}`;
  const sig = crypto.sign('sha256', Buffer.from(data), { key: VAPID.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${data}.${b64u(sig)}, k=${VAPID.publicKey}`;
}

function sendPushTo(userId) {
  const subs = all('SELECT id, endpoint FROM push_subs WHERE user_id = ?', userId);
  for (const sub of subs) {
    try {
      const req = https.request(
        new URL(sub.endpoint),
        {
          method: 'POST',
          timeout: 10000,
          headers: { TTL: '86400', Urgency: 'high', 'Content-Length': '0', Authorization: vapidAuthHeader(sub.endpoint) }
        },
        (res) => {
          res.resume();
          if (res.statusCode === 404 || res.statusCode === 410) run('DELETE FROM push_subs WHERE id = ?', sub.id);
        }
      );
      req.on('timeout', () => req.destroy());
      req.on('error', () => {});
      req.end();
    } catch { /* push is best-effort; in-app notifications always work */ }
  }
}

function notify(userId, issueId, title, message, link = null) {
  run(
    'INSERT INTO notifications (user_id, issue_id, title, message, link, created_at) VALUES (?,?,?,?,?,?)',
    userId, issueId, title, message, link, now()
  );
  sendPushTo(userId);
}

/* ------------------------------------------------------------------ small utilities */

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 6 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Request too large (photo must be under ~4 MB)')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch { reject(new HttpError(400, 'Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

const attempts = new Map(); // simple login rate limit
function rateLimit(key, max = 10, windowMs = 10 * 60 * 1000) {
  const t = Date.now();
  const rec = (attempts.get(key) || []).filter((x) => t - x < windowMs);
  if (rec.length >= max) throw new HttpError(429, 'Too many attempts. Please wait a few minutes and try again.');
  rec.push(t);
  attempts.set(key, rec);
}

const str = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function publicUser(u) {
  return { id: Number(u.id), role: u.role, name: u.name, login_id: u.login_id, phone: u.phone || null, trade: u.trade || null };
}

function savePhoto(dataUrl) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) throw new HttpError(400, 'Photo must be a JPEG, PNG or WebP image');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 4 * 1024 * 1024) throw new HttpError(413, 'Photo is too large (max 4 MB)');
  const magicOk =
    (m[1] === 'image/jpeg' && buf[0] === 0xff && buf[1] === 0xd8) ||
    (m[1] === 'image/png' && buf[0] === 0x89 && buf[1] === 0x50) ||
    (m[1] === 'image/webp' && buf.slice(0, 4).toString() === 'RIFF');
  if (!magicOk) throw new HttpError(400, 'Invalid image file');
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[m[1]];
  const name = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  return name;
}

const ISSUE_SELECT = `
  SELECT i.*, s.name AS student_name, s.login_id AS student_usn, s.phone AS student_phone,
         w.name AS worker_name, w.phone AS worker_phone, w.trade AS worker_trade
  FROM issues i
  JOIN users s ON s.id = i.student_id
  LEFT JOIN users w ON w.id = i.worker_id`;

function shapeIssue(r) {
  if (!r) return null;
  return {
    id: Number(r.id), category: r.category, description: r.description, building: r.building, place: r.place || '',
    photo_url: r.photo ? `/uploads/${r.photo}` : null, status: r.status,
    created_at: r.created_at, accepted_at: r.accepted_at, completed_at: r.completed_at, completion_note: r.completion_note || '',
    student: { name: r.student_name, usn: r.student_usn, phone: r.student_phone },
    worker: r.worker_id ? { id: Number(r.worker_id), name: r.worker_name, phone: r.worker_phone, trade: r.worker_trade } : null
  };
}

const shortText = (s, n = 70) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const whereText = (i) => `${i.building}${i.place ? ' - ' + i.place : ''}`;

function canWorkerHandle(worker, category) {
  return worker.trade === 'Other' || worker.trade === category;
}

/* ------------------------------------------------------------------ route handlers */

const routes = [];
const route = (method, pattern, handler, opts = {}) => {
  const keys = [];
  const rx = new RegExp('^' + pattern.replace(/:([a-z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, rx, keys, handler, ...opts });
};

route('GET', '/api/health', () => ({ ok: true, time: now() }));

route('GET', '/api/config', () => ({
  categories: CATEGORIES, buildings: BUILDINGS, trades: CATEGORIES, lfCategories: LF_CATEGORIES, vapidPublicKey: VAPID.publicKey
}));

route('POST', '/api/register', ({ body, ip }) => {
  rateLimit(`reg:${ip}`, 20);
  const role = body.role;
  const name = str(body.name, 60);
  const password = typeof body.password === 'string' ? body.password : '';
  if (name.length < 2) throw new HttpError(400, 'Please enter your full name');
  if (password.length < 6) throw new HttpError(400, 'Password must be at least 6 characters');

  if (role === 'student') {
    const usn = str(body.usn, 20).toUpperCase();
    if (!/^[A-Z0-9]{6,15}$/.test(usn)) throw new HttpError(400, 'Enter a valid USN (letters and digits only)');
    const phone = str(body.phone, 10);
    if (phone && !/^[6-9]\d{9}$/.test(phone)) throw new HttpError(400, 'Enter a valid 10-digit mobile number or leave it blank');
    if (one('SELECT 1 AS x FROM users WHERE login_id = ?', usn)) throw new HttpError(409, 'This USN is already registered. Please log in.');
    const r = run(
      'INSERT INTO users (role, login_id, name, phone, password_hash, created_at) VALUES (?,?,?,?,?,?)',
      'student', usn, name, phone || null, hashPassword(password), now()
    );
    const user = one('SELECT * FROM users WHERE id = ?', Number(r.lastInsertRowid));
    return { token: signToken({ uid: Number(user.id) }), user: publicUser(user) };
  }

  if (role === 'worker') {
    const phone = str(body.phone, 10);
    const trade = str(body.trade, 20);
    if (!/^[6-9]\d{9}$/.test(phone)) throw new HttpError(400, 'Enter a valid 10-digit mobile number');
    if (!CATEGORIES.includes(trade)) throw new HttpError(400, 'Choose your trade');
    if (one('SELECT 1 AS x FROM users WHERE login_id = ?', phone)) throw new HttpError(409, 'This mobile number is already registered. Please log in.');
    const r = run(
      'INSERT INTO users (role, login_id, name, phone, trade, password_hash, created_at) VALUES (?,?,?,?,?,?,?)',
      'worker', phone, name, phone, trade, hashPassword(password), now()
    );
    const user = one('SELECT * FROM users WHERE id = ?', Number(r.lastInsertRowid));
    return { token: signToken({ uid: Number(user.id) }), user: publicUser(user) };
  }

  throw new HttpError(400, 'Choose whether you are a student or staff');
});

route('POST', '/api/login', ({ body, ip }) => {
  const role = str(body.role, 10);
  let id = str(body.id, 40);
  const password = typeof body.password === 'string' ? body.password : '';
  if (!id || !password) throw new HttpError(400, 'Enter your ID and password');
  if (role === 'student') id = id.toUpperCase();
  rateLimit(`login:${ip}:${id}`);
  const user = one('SELECT * FROM users WHERE login_id = ?', role === 'admin' ? id.toLowerCase() : id);
  if (!user || !checkPassword(password, user.password_hash)) throw new HttpError(401, 'Wrong ID or password');
  if (role && user.role !== role) {
    const where = { student: 'Student', worker: 'Staff', admin: 'Admin' }[user.role];
    throw new HttpError(403, `This account is a ${where} account. Use the "${where}" tab to log in.`);
  }
  return { token: signToken({ uid: Number(user.id) }), user: publicUser(user) };
});

route('GET', '/api/me', ({ user }) => ({ user: publicUser(user) }), { auth: true });

route('POST', '/api/me/password', ({ user, body }) => {
  const oldPw = typeof body.old === 'string' ? body.old : '';
  const newPw = typeof body.new === 'string' ? body.new : '';
  if (!checkPassword(oldPw, user.password_hash)) throw new HttpError(400, 'Current password is wrong');
  if (newPw.length < 6) throw new HttpError(400, 'New password must be at least 6 characters');
  run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(newPw), user.id);
  return { ok: true };
}, { auth: true });


/* ---- IoT devices (ESP32 sensors file issues automatically) ---- */

const DEVICE_KEY = process.env.DEVICE_KEY || 'esp32-demo-key';

function sensorUser() {
  let u = one("SELECT * FROM users WHERE login_id = 'IOT-SENSOR'");
  if (!u) {
    run(
      'INSERT INTO users (role, login_id, name, password_hash, created_at) VALUES (?,?,?,?,?)',
      'student', 'IOT-SENSOR', 'Smart Sensor (auto)', hashPassword(crypto.randomBytes(16).toString('hex')), now()
    );
    u = one("SELECT * FROM users WHERE login_id = 'IOT-SENSOR'");
  }
  return u;
}

route('POST', '/api/device/issue', ({ body, headers, ip }) => {
  rateLimit(`dev:${ip}`, 60);
  if (headers['x-device-key'] !== DEVICE_KEY) throw new HttpError(401, 'Bad device key');
  const category = str(body.category, 20);
  const description = str(body.description, 1000);
  const building = str(body.building, 60);
  const place = str(body.place, 120);
  if (!CATEGORIES.includes(category)) throw new HttpError(400, 'Bad category');
  if (!BUILDINGS.includes(building)) throw new HttpError(400, 'Bad building');
  if (description.length < 5) throw new HttpError(400, 'Description too short');

  // do not spam: skip if the same sensor already has an unresolved issue
  const dup = one(
    "SELECT id FROM issues WHERE status != 'resolved' AND category = ? AND building = ? AND COALESCE(place,'') = ?",
    category, building, place
  );
  if (dup) return { ok: true, duplicate: true, issue_id: dup.id };

  const su = sensorUser();
  const r = run(
    'INSERT INTO issues (student_id, category, description, building, place, created_at) VALUES (?,?,?,?,?,?)',
    su.id, category, `[AUTO] ${description}`, building, place || null, now()
  );
  const issueId = Number(r.lastInsertRowid);
  const issue = { building, place, category };
  const workers = all("SELECT * FROM users WHERE role = 'worker' AND (trade = ? OR trade = 'Other')", category);
  for (const w of workers) notify(w.id, issueId, `Sensor alert: ${category}`, `${whereText(issue)}: ${shortText(description)}`);
  for (const a of all("SELECT id FROM users WHERE role = 'admin'")) {
    notify(a.id, issueId, `Sensor alert: ${category}`, `${whereText(issue)}: ${shortText(description)}`);
  }
  return { ok: true, issue_id: issueId, notified_workers: workers.length };
}, { status: 201 });


/* ================================================================== PARKING */

function parkingState() {
  const rows = all('SELECT * FROM parking_slots ORDER BY zone, id');
  const cutoff = Date.now() - 90 * 1000;
  const slots = rows.map((r) => ({
    code: r.code, zone: r.zone, occupied: !!Number(r.occupied), changed_at: r.changed_at, source: r.source
  }));
  const lastSeen = rows.reduce((m, r) => (r.seen_at && r.seen_at > m ? r.seen_at : m), '');
  return {
    slots,
    free: slots.filter((x) => !x.occupied).length,
    total: slots.length,
    live: !!lastSeen && new Date(lastSeen).getTime() > cutoff,
    last_seen: lastSeen || null
  };
}

function notifyParkingFull(before, after) {
  if (before.free > 0 && after.free === 0 && after.total > 0) {
    for (const a of all("SELECT id FROM users WHERE role = 'admin'")) {
      notify(a.id, null, 'Parking is full', `All ${after.total} parking spots are taken right now.`, '/parking');
    }
  }
}

const parkingCode = (v) => str(String(v ?? ''), 10).toUpperCase();

// ESP32 parking sensors report here: {"slots":{"P1":1,"P2":0}}  (1 = car present)
route('POST', '/api/device/parking', ({ body, headers, ip }) => {
  rateLimit(`devp:${ip}`, 600);
  if (headers['x-device-key'] !== DEVICE_KEY) throw new HttpError(401, 'Bad device key');
  let list = [];
  if (Array.isArray(body.slots)) list = body.slots.map((x) => [x && x.code, x && x.occupied]);
  else if (body.slots && typeof body.slots === 'object') list = Object.entries(body.slots);
  if (!list.length) throw new HttpError(400, 'Send slots like {"slots":{"P1":1,"P2":0}}');

  const before = parkingState();
  const unknown = [];
  let changed = 0;
  for (const [rawCode, val] of list.slice(0, 2000)) {
    const code = parkingCode(rawCode);
    const occ = (val === true || val === 1 || val === '1' || val === 'occupied') ? 1 : 0;
    const row = one('SELECT * FROM parking_slots WHERE code = ?', code);
    if (!row) { unknown.push(code); continue; }
    if (Number(row.occupied) !== occ) {
      run('UPDATE parking_slots SET occupied = ?, changed_at = ?, seen_at = ?, source = ? WHERE id = ?', occ, now(), now(), 'sensor', row.id);
      changed++;
    } else {
      run('UPDATE parking_slots SET seen_at = ? WHERE id = ?', now(), row.id);
    }
  }
  const after = parkingState();
  notifyParkingFull(before, after);
  return { ok: true, changed, unknown, free: after.free, total: after.total };
});

route('GET', '/api/parking', () => ({ parking: parkingState() }), { auth: true });

// Admin can flip a slot by hand (useful when a sensor is offline, or to demo without hardware)
route('POST', '/api/parking/:code/toggle', ({ user, params, body }) => {
  if (user.role !== 'admin') throw new HttpError(403, 'Admin only');
  const row = one('SELECT * FROM parking_slots WHERE code = ?', parkingCode(params.code));
  if (!row) throw new HttpError(404, 'Parking spot not found');
  const before = parkingState();
  const occ = typeof body.occupied === 'boolean' ? (body.occupied ? 1 : 0) : (Number(row.occupied) ? 0 : 1);
  run('UPDATE parking_slots SET occupied = ?, changed_at = ?, source = ? WHERE id = ?', occ, now(), 'manual', row.id);
  const after = parkingState();
  notifyParkingFull(before, after);
  return { parking: after };
}, { auth: true });

// Admin adds any number of new parking spots, whenever needed (no upper limit on the total).
// Body: {"count": 5, "zone": "Library parking"}  -> creates the next free codes, e.g. P7..P11
route('POST', '/api/parking/slots', ({ user, body }) => {
  if (user.role !== 'admin') throw new HttpError(403, 'Admin only');
  const count = Math.floor(Number(body.count));
  if (!Number.isFinite(count) || count < 1) throw new HttpError(400, 'Enter how many spots to add (1 or more)');
  if (count > 1000) throw new HttpError(400, 'Add up to 1000 spots at a time (you can add more again afterwards)');
  const zone = str(body.zone, 40) || 'Main gate parking';
  let next = all('SELECT code FROM parking_slots').reduce((m, r) => {
    const k = /^P(\d+)$/.exec(r.code);
    return k ? Math.max(m, Number(k[1])) : m;
  }, 0);
  db.exec('BEGIN');
  try {
    for (let k = 0; k < count; k++) {
      next++;
      run('INSERT INTO parking_slots (code, zone, occupied, changed_at) VALUES (?,?,0,?)', `P${next}`, zone, now());
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { parking: parkingState(), added: count };
}, { auth: true, status: 201 });

// Admin removes a spot he no longer needs
route('POST', '/api/parking/:code/remove', ({ user, params }) => {
  if (user.role !== 'admin') throw new HttpError(403, 'Admin only');
  const row = one('SELECT * FROM parking_slots WHERE code = ?', parkingCode(params.code));
  if (!row) throw new HttpError(404, 'Parking spot not found');
  run('DELETE FROM parking_slots WHERE id = ?', row.id);
  return { parking: parkingState() };
}, { auth: true });

/* ================================================================== LOST & FOUND */

const LF_SELECT = `
  SELECT l.*, u.name AS poster_name, u.role AS poster_role
  FROM lost_found l JOIN users u ON u.id = l.user_id`;

function shapeLF(r, viewer) {
  if (!r) return null;
  return {
    id: Number(r.id), kind: r.kind, category: r.category, title: r.title, description: r.description || '',
    building: r.building, place: r.place || '', photo_url: r.photo ? `/uploads/${r.photo}` : null,
    contact: r.contact || '', status: r.status, created_at: r.created_at, resolved_at: r.resolved_at,
    poster: { name: r.poster_name, role: r.poster_role },
    mine: Number(r.user_id) === Number(viewer.id)
  };
}

const LF_STOP = new Set(['the', 'and', 'with', 'near', 'lost', 'found', 'has', 'have', 'from', 'this', 'that', 'for', 'one', 'not', 'left', 'my', 'is', 'in', 'at', 'on']);
const lfWords = (s) => new Set((String(s || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter((w) => !LF_STOP.has(w)));

route('GET', '/api/lostfound', ({ user }) => {
  const rows = all(`${LF_SELECT} ORDER BY l.id DESC LIMIT 300`);
  return { items: rows.map((r) => shapeLF(r, user)) };
}, { auth: true });

route('GET', '/api/lostfound/:id', ({ user, params }) => {
  const r = one(`${LF_SELECT} WHERE l.id = ?`, Number(params.id));
  if (!r) throw new HttpError(404, 'Item not found');
  return { item: shapeLF(r, user) };
}, { auth: true });

route('POST', '/api/lostfound', ({ user, body }) => {
  rateLimit(`lfpost:${user.id}`, 30);
  const kind = str(body.kind, 8);
  const category = str(body.category, 20);
  const title = str(body.title, 80);
  const description = str(body.description, 600);
  const building = str(body.building, 60);
  const place = str(body.place, 120);
  const contact = str(body.contact, 20);
  if (!['lost', 'found'].includes(kind)) throw new HttpError(400, 'Choose whether you lost or found something');
  if (!LF_CATEGORIES.includes(category)) throw new HttpError(400, 'Choose what kind of item it is');
  if (title.length < 3) throw new HttpError(400, 'Give the item a short name, for example "Black wallet"');
  if (!BUILDINGS.includes(building)) throw new HttpError(400, 'Choose where it was ' + kind);
  if (contact && !/^[0-9+\- ]{6,20}$/.test(contact)) throw new HttpError(400, 'Contact must be a phone number');
  const photo = body.photo ? savePhoto(body.photo) : null;

  const r = run(
    'INSERT INTO lost_found (user_id, kind, category, title, description, building, place, photo, contact, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    user.id, kind, category, title, description || null, building, place || null, photo, contact || null, now()
  );
  const id = Number(r.lastInsertRowid);

  // look for the opposite kind of post that could be the same item
  const mine = lfWords(`${title} ${description}`);
  const other = kind === 'lost' ? 'found' : 'lost';
  const candidates = all(
    `${LF_SELECT} WHERE l.kind = ? AND l.status = 'open' AND l.category = ? AND l.user_id != ? ORDER BY l.id DESC LIMIT 100`,
    other, category, user.id
  );
  const matches = candidates.filter((c) => {
    const theirs = lfWords(`${c.title} ${c.description}`);
    const shared = [...mine].some((w) => theirs.has(w));
    return shared || c.building === building;
  }).slice(0, 5);
  for (const m of matches) {
    notify(
      m.user_id, null, `Possible match for your ${other} item`,
      kind === 'found'
        ? `Someone found "${title}" at ${building}${place ? ' - ' + place : ''}. Is it your "${m.title}"?`
        : `Someone lost "${title}" near ${building}${place ? ' - ' + place : ''}. Could it be the "${m.title}" you found?`,
      `/lostitem/${id}`
    );
  }
  return { item: shapeLF(one(`${LF_SELECT} WHERE l.id = ?`, id), user), matches: matches.length };
}, { auth: true, status: 201 });

// "This is mine" (on a found item) or "I found this" (on a lost item)
route('POST', '/api/lostfound/:id/respond', ({ user, params, body }) => {
  const id = Number(params.id);
  rateLimit(`lfresp:${user.id}:${id}`, 3);
  const r = one(`${LF_SELECT} WHERE l.id = ?`, id);
  if (!r) throw new HttpError(404, 'Item not found');
  if (Number(r.user_id) === Number(user.id)) throw new HttpError(400, 'This is your own post');
  if (r.status !== 'open') throw new HttpError(409, 'This item has already been returned');
  const message = str(body.message, 200);
  const contact = str(body.contact, 20) || user.phone || '';
  if (contact && !/^[0-9+\- ]{6,20}$/.test(contact)) throw new HttpError(400, 'Contact must be a phone number');
  const who = `${user.name}${contact ? ' (' + contact + ')' : ''}`;
  notify(
    r.user_id, null,
    r.kind === 'found' ? 'Someone says this is theirs' : 'Someone may have found your item',
    r.kind === 'found'
      ? `${who} says "${r.title}" belongs to them.${message ? ' Message: ' + message : ''}`
      : `${who} says they found "${r.title}".${message ? ' Message: ' + message : ''}`,
    `/lostitem/${id}`
  );
  return { ok: true };
}, { auth: true });

route('POST', '/api/lostfound/:id/resolve', ({ user, params }) => {
  const id = Number(params.id);
  const r = one(`${LF_SELECT} WHERE l.id = ?`, id);
  if (!r) throw new HttpError(404, 'Item not found');
  const owner = Number(r.user_id) === Number(user.id);
  if (!owner && user.role !== 'admin') throw new HttpError(403, 'Only the person who posted this (or the admin) can close it');
  if (r.status !== 'open') throw new HttpError(409, 'Already marked as returned');
  run("UPDATE lost_found SET status = 'returned', resolved_at = ? WHERE id = ?", now(), id);
  if (!owner) notify(r.user_id, null, 'Marked as returned', `The admin marked "${r.title}" as returned.`, `/lostitem/${id}`);
  return { item: shapeLF(one(`${LF_SELECT} WHERE l.id = ?`, id), user) };
}, { auth: true });

/* ---- issues ---- */

route('POST', '/api/issues', ({ user, body }) => {
  if (user.role !== 'student') throw new HttpError(403, 'Only students can report issues');
  const category = str(body.category, 20);
  const description = str(body.description, 1000);
  const building = str(body.building, 60);
  const place = str(body.place, 120);
  if (!CATEGORIES.includes(category)) throw new HttpError(400, 'Choose a category');
  if (description.length < 5) throw new HttpError(400, 'Please describe the problem (at least a few words)');
  if (!BUILDINGS.includes(building)) throw new HttpError(400, 'Choose the building or area');
  const photo = body.photo ? savePhoto(body.photo) : null;

  const r = run(
    'INSERT INTO issues (student_id, category, description, building, place, photo, created_at) VALUES (?,?,?,?,?,?,?)',
    user.id, category, description, building, place || null, photo, now()
  );
  const issueId = Number(r.lastInsertRowid);
  const issue = { building, place, category };

  const workers = all(
    "SELECT * FROM users WHERE role = 'worker' AND (trade = ? OR trade = 'Other')", category
  );
  for (const w of workers) {
    notify(w.id, issueId, `New ${category} issue`, `${whereText(issue)}: ${shortText(description)}`);
  }
  for (const a of all("SELECT id FROM users WHERE role = 'admin'")) {
    notify(
      a.id, issueId, `New ${category} issue`,
      `${whereText(issue)}: ${shortText(description)}${workers.length ? '' : ' (no registered ' + category + ' worker!)'}`
    );
  }
  return { issue: shapeIssue(one(`${ISSUE_SELECT} WHERE i.id = ?`, issueId)), notified_workers: workers.length };
}, { auth: true, status: 201 });

route('GET', '/api/issues', ({ user, query }) => {
  let rows;
  if (user.role === 'student') {
    rows = all(`${ISSUE_SELECT} WHERE i.student_id = ? ORDER BY i.id DESC LIMIT 200`, user.id);
  } else if (user.role === 'worker') {
    rows = all(
      `${ISSUE_SELECT} WHERE i.worker_id = ? OR (i.status = 'open' AND (? = 'Other' OR i.category = ?))
       ORDER BY i.id DESC LIMIT 200`, user.id, user.trade, user.trade
    );
  } else {
    const st = str(query.get('status') || '', 12);
    rows = st
      ? all(`${ISSUE_SELECT} WHERE i.status = ? ORDER BY i.id DESC LIMIT 500`, st)
      : all(`${ISSUE_SELECT} ORDER BY i.id DESC LIMIT 500`);
  }
  return { issues: rows.map(shapeIssue) };
}, { auth: true });

route('GET', '/api/issues/:id', ({ user, params }) => {
  const r = one(`${ISSUE_SELECT} WHERE i.id = ?`, Number(params.id));
  if (!r) throw new HttpError(404, 'Issue not found');
  if (user.role === 'student' && Number(r.student_id) !== Number(user.id)) throw new HttpError(403, 'Not your issue');
  if (user.role === 'worker' && Number(r.worker_id) !== Number(user.id) && !(r.status === 'open' && canWorkerHandle(user, r.category))) {
    throw new HttpError(403, 'This issue is not assigned to you');
  }
  return { issue: shapeIssue(r) };
}, { auth: true });

route('POST', '/api/issues/:id/accept', ({ user, params }) => {
  if (user.role !== 'worker') throw new HttpError(403, 'Only staff can accept jobs');
  const id = Number(params.id);
  const r = one('SELECT * FROM issues WHERE id = ?', id);
  if (!r) throw new HttpError(404, 'Issue not found');
  if (!canWorkerHandle(user, r.category)) throw new HttpError(403, `This is a ${r.category} issue. Your trade is ${user.trade}.`);
  const upd = run("UPDATE issues SET status = 'in_progress', worker_id = ?, accepted_at = ? WHERE id = ? AND status = 'open'", user.id, now(), id);
  if (!upd.changes) throw new HttpError(409, 'This job was already taken by someone else');
  notify(r.student_id, id, 'Work started', `${user.name} has accepted your ${r.category} issue and is on the way. Call: ${user.phone || '-'}`);
  return { issue: shapeIssue(one(`${ISSUE_SELECT} WHERE i.id = ?`, id)) };
}, { auth: true });

route('POST', '/api/issues/:id/complete', ({ user, params, body }) => {
  if (user.role !== 'worker') throw new HttpError(403, 'Only staff can complete jobs');
  const id = Number(params.id);
  const note = str(body.note, 500);
  const r = one('SELECT * FROM issues WHERE id = ?', id);
  if (!r) throw new HttpError(404, 'Issue not found');
  const upd = run(
    "UPDATE issues SET status = 'resolved', completed_at = ?, completion_note = ? WHERE id = ? AND worker_id = ? AND status = 'in_progress'",
    now(), note || null, id, user.id
  );
  if (!upd.changes) throw new HttpError(409, 'You can only finish a job that you accepted and that is still in progress');
  notify(r.student_id, id, 'Issue resolved', `Your ${r.category} issue "${shortText(r.description, 50)}" has been fixed by ${user.name}.${note ? ' Note: ' + note : ''}`);
  for (const a of all("SELECT id FROM users WHERE role = 'admin'")) {
    notify(a.id, id, 'Job finished', `${user.name} finished: ${r.category} at ${whereText(r)}`);
  }
  return { issue: shapeIssue(one(`${ISSUE_SELECT} WHERE i.id = ?`, id)) };
}, { auth: true });

route('POST', '/api/issues/:id/assign', ({ user, params, body }) => {
  if (user.role !== 'admin') throw new HttpError(403, 'Admin only');
  const id = Number(params.id);
  const r = one('SELECT * FROM issues WHERE id = ?', id);
  if (!r) throw new HttpError(404, 'Issue not found');
  if (r.status === 'resolved') throw new HttpError(409, 'This issue is already resolved');
  const w = one("SELECT * FROM users WHERE id = ? AND role = 'worker'", Number(body.worker_id));
  if (!w) throw new HttpError(400, 'Choose a worker');
  run("UPDATE issues SET status = 'in_progress', worker_id = ?, accepted_at = ? WHERE id = ?", w.id, now(), id);
  notify(w.id, id, 'Job assigned to you', `${r.category} at ${whereText(r)}: ${shortText(r.description)}`);
  notify(r.student_id, id, 'Worker assigned', `${w.name} has been assigned to your ${r.category} issue. Call: ${w.phone || '-'}`);
  return { issue: shapeIssue(one(`${ISSUE_SELECT} WHERE i.id = ?`, id)) };
}, { auth: true });

/* ---- notifications ---- */

route('GET', '/api/notifications', ({ user }) => {
  const rows = all(
    'SELECT id, issue_id, title, message, link, is_read, created_at FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 60',
    user.id
  );
  const unread = one('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND is_read = 0', user.id).c;
  return {
    unread: Number(unread),
    notifications: rows.map((n) => ({ ...n, id: Number(n.id), issue_id: n.issue_id ? Number(n.issue_id) : null, is_read: !!n.is_read }))
  };
}, { auth: true });

route('POST', '/api/notifications/read', ({ user, body }) => {
  if (Array.isArray(body.ids) && body.ids.length) {
    for (const id of body.ids.slice(0, 100)) run('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?', Number(id), user.id);
  } else {
    run('UPDATE notifications SET is_read = 1 WHERE user_id = ?', user.id);
  }
  return { ok: true };
}, { auth: true });

route('POST', '/api/push/subscribe', ({ user, body }) => {
  const endpoint = str(body.endpoint, 1000);
  if (!/^https:\/\//.test(endpoint)) throw new HttpError(400, 'Invalid subscription');
  run('DELETE FROM push_subs WHERE endpoint = ?', endpoint);
  run('INSERT INTO push_subs (user_id, endpoint, created_at) VALUES (?,?,?)', user.id, endpoint, now());
  return { ok: true };
}, { auth: true });

/* ---- admin ---- */

route('GET', '/api/admin/summary', ({ user }) => {
  if (user.role !== 'admin') throw new HttpError(403, 'Admin only');
  const byStatus = Object.fromEntries(all('SELECT status, COUNT(*) AS c FROM issues GROUP BY status').map((r) => [r.status, Number(r.c)]));
  const byCategory = all('SELECT category, COUNT(*) AS c FROM issues GROUP BY category ORDER BY c DESC')
    .map((r) => ({ category: r.category, count: Number(r.c) }));
  const avg = one("SELECT AVG((julianday(completed_at) - julianday(created_at)) * 24) AS h FROM issues WHERE status = 'resolved'");
  return {
    open: byStatus.open || 0, in_progress: byStatus.in_progress || 0, resolved: byStatus.resolved || 0,
    students: Number(one("SELECT COUNT(*) AS c FROM users WHERE role = 'student'").c),
    workers: Number(one("SELECT COUNT(*) AS c FROM users WHERE role = 'worker'").c),
    avg_resolution_hours: avg && avg.h != null ? Math.round(avg.h * 10) / 10 : null,
    by_category: byCategory,
    parking_free: parkingState().free, parking_total: parkingState().total,
    lost_open: Number(one("SELECT COUNT(*) AS c FROM lost_found WHERE kind = 'lost' AND status = 'open'").c),
    found_open: Number(one("SELECT COUNT(*) AS c FROM lost_found WHERE kind = 'found' AND status = 'open'").c)
  };
}, { auth: true });

route('GET', '/api/admin/workers', ({ user }) => {
  if (user.role !== 'admin') throw new HttpError(403, 'Admin only');
  const rows = all(`
    SELECT u.id, u.name, u.phone, u.trade,
      (SELECT COUNT(*) FROM issues WHERE worker_id = u.id AND status = 'in_progress') AS active,
      (SELECT COUNT(*) FROM issues WHERE worker_id = u.id AND status = 'resolved') AS done
    FROM users u WHERE u.role = 'worker' ORDER BY u.trade, u.name`);
  return { workers: rows.map((r) => ({ id: Number(r.id), name: r.name, phone: r.phone, trade: r.trade, active: Number(r.active), done: Number(r.done) })) };
}, { auth: true });

/* ------------------------------------------------------------------ static files */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8'
};

function serveFile(res, file, extraHeaders = {}) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', ...extraHeaders });
    res.end(data);
  });
}

function serveStatic(req, res, pathname) {
  if (pathname.startsWith('/uploads/')) {
    const name = pathname.slice('/uploads/'.length);
    if (!/^[a-f0-9]{32}\.(jpg|png|webp)$/.test(name)) { res.writeHead(404); return res.end(); }
    return serveFile(res, path.join(UPLOAD_DIR, name), { 'Cache-Control': 'public, max-age=31536000, immutable' });
  }
  let rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    if (path.extname(rel)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    return serveFile(res, path.join(PUBLIC_DIR, 'index.html'), { 'Cache-Control': 'no-cache' });
  }
  const noCache = ['/sw.js', '/index.html', '/manifest.webmanifest', '/app.js', '/style.css'].includes(rel);
  return serveFile(res, file, { 'Cache-Control': noCache ? 'no-cache' : 'public, max-age=3600' });
}

/* ------------------------------------------------------------------ server */

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);

  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return serveStatic(req, res, pathname);
  }

  try {
    const r = routes.find((x) => x.method === req.method && x.rx.test(pathname));
    if (!r) throw new HttpError(404, 'Unknown API endpoint');
    const m = r.rx.exec(pathname);
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    const ctx = {
      params, query: url.searchParams, ip: req.socket.remoteAddress || 'ip', headers: req.headers,
      body: req.method === 'POST' ? await readBody(req) : {}
    };
    if (r.auth) {
      const header = req.headers.authorization || '';
      const payload = verifyToken(header.startsWith('Bearer ') ? header.slice(7) : '');
      const u = payload && one('SELECT * FROM users WHERE id = ?', payload.uid);
      if (!u) throw new HttpError(401, 'Please log in again');
      ctx.user = u;
    }
    sendJson(res, r.status || 200, r.handler(ctx));
  } catch (e) {
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message });
    console.error(e);
    sendJson(res, 500, { error: 'Something went wrong on the server' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`SMART BMSIT running on http://localhost:${PORT}`);
  console.log('Demo logins -> admin/admin123 | student 1AB22CS001/student123 | plumber 9000000001/worker123');
});

module.exports = { server, vapidAuthHeader, VAPID };
