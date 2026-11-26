'use strict';
// End-to-end test of the whole SMART BMSIT flow. Run with:  npm test
// Uses a throw-away database folder, so your real data is never touched.

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartbmsit-test-'));
process.env.DATA_DIR = tmp;
process.env.PORT = String(34000 + Math.floor(Math.random() * 2000));

const { server } = require('../server.js');
const BASE = `http://127.0.0.1:${process.env.PORT}`;

async function api(method, url, body, token) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch { /* not json */ }
  return { status: res.status, data };
}

let passed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log(`  ok  - ${name}`); }
  catch (e) { console.error(`  FAIL - ${name}\n${e.stack}`); process.exitCode = 1; throw e; }
}

(async () => {
  console.log('SMART BMSIT flow test');
  const T = {};

  await step('config lists categories and buildings', async () => {
    const r = await api('GET', '/api/config');
    assert.equal(r.status, 200);
    assert.ok(r.data.categories.includes('Plumbing'));
    assert.ok(r.data.vapidPublicKey.length > 50);
  });

  await step('demo logins work (student by USN, plumber by mobile, admin)', async () => {
    let r = await api('POST', '/api/login', { role: 'student', id: '1ab22cs001', password: 'student123' });
    assert.equal(r.status, 200); T.student = r.data.token; assert.equal(r.data.user.login_id, '1AB22CS001');
    r = await api('POST', '/api/login', { role: 'worker', id: '9000000001', password: 'worker123' });
    assert.equal(r.status, 200); T.plumber = r.data.token;
    r = await api('POST', '/api/login', { role: 'worker', id: '9000000002', password: 'worker123' });
    assert.equal(r.status, 200); T.electrician = r.data.token;
    r = await api('POST', '/api/login', { role: 'admin', id: 'Admin', password: 'admin123' });
    assert.equal(r.status, 200); T.admin = r.data.token;
  });

  await step('wrong password and wrong tab are rejected', async () => {
    let r = await api('POST', '/api/login', { role: 'student', id: '1AB22CS001', password: 'nope' });
    assert.equal(r.status, 401);
    r = await api('POST', '/api/login', { role: 'student', id: '9000000001', password: 'worker123' });
    assert.equal(r.status, 403);
  });

  await step('a student can register with USN; duplicates and bad USN fail', async () => {
    let r = await api('POST', '/api/register', { role: 'student', usn: '1xy23is045', name: 'Anita K', password: 'secret1' });
    assert.equal(r.status, 200); T.student2 = r.data.token;
    r = await api('POST', '/api/register', { role: 'student', usn: '1XY23IS045', name: 'Anita K', password: 'secret1' });
    assert.equal(r.status, 409);
    r = await api('POST', '/api/register', { role: 'student', usn: 'ab', name: 'Bad', password: 'secret1' });
    assert.equal(r.status, 400);
  });

  await step('a plumber can register in the app', async () => {
    const r = await api('POST', '/api/register', { role: 'worker', name: 'Mahesh', phone: '9876543210', trade: 'Plumbing', password: 'plumb123' });
    assert.equal(r.status, 200); T.plumber2 = r.data.token; assert.equal(r.data.user.trade, 'Plumbing');
  });

  await step('student reports "no water in toilet" with a photo', async () => {
    const r = await api('POST', '/api/issues', {
      category: 'Plumbing', description: 'Water is not coming in the toilet', building: 'Boys Hostel',
      place: '2nd floor, near room 204', photo: 'data:image/jpeg;base64,/9j/2Q=='
    }, T.student);
    assert.equal(r.status, 201);
    assert.equal(r.data.notified_workers, 2); // both registered plumbers
    assert.equal(r.data.issue.status, 'open');
    T.issueId = r.data.issue.id; T.photoUrl = r.data.issue.photo_url;
    assert.ok(T.photoUrl.startsWith('/uploads/'));
  });

  await step('photo can be fetched', async () => {
    const res = await fetch(BASE + T.photoUrl);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
  });

  await step('only plumbers get the notification (not the electrician)', async () => {
    let r = await api('GET', '/api/notifications', null, T.plumber);
    assert.ok(r.data.unread >= 1);
    assert.match(r.data.notifications[0].message, /Boys Hostel/);
    assert.match(r.data.notifications[0].message, /204/);
    r = await api('GET', '/api/notifications', null, T.electrician);
    assert.equal(r.data.unread, 0);
    r = await api('GET', '/api/notifications', null, T.admin);
    assert.ok(r.data.unread >= 1);
  });

  await step('issue lists are filtered per role', async () => {
    let r = await api('GET', '/api/issues', null, T.plumber);
    assert.ok(r.data.issues.some((i) => i.id === T.issueId));
    r = await api('GET', '/api/issues', null, T.electrician);
    assert.ok(!r.data.issues.some((i) => i.id === T.issueId));
    r = await api('GET', '/api/issues', null, T.student2);
    assert.equal(r.data.issues.length, 0);
    r = await api('GET', `/api/issues/${T.issueId}`, null, T.student2);
    assert.equal(r.status, 403);
  });

  await step('push subscription endpoint accepts a subscription (and never crashes sends)', async () => {
    const r = await api('POST', '/api/push/subscribe', { endpoint: 'https://127.0.0.1:9/unreachable-push' }, T.plumber);
    assert.equal(r.status, 200);
  });

  await step('electrician cannot take a plumbing job; plumber can; second plumber is too late', async () => {
    let r = await api('POST', `/api/issues/${T.issueId}/accept`, {}, T.electrician);
    assert.equal(r.status, 403);
    r = await api('POST', `/api/issues/${T.issueId}/accept`, {}, T.plumber);
    assert.equal(r.status, 200);
    assert.equal(r.data.issue.status, 'in_progress');
    assert.equal(r.data.issue.worker.name, 'Ramesh (Plumber)');
    r = await api('POST', `/api/issues/${T.issueId}/accept`, {}, T.plumber2);
    assert.equal(r.status, 409);
  });

  await step('student is told the work started', async () => {
    const r = await api('GET', '/api/notifications', null, T.student);
    assert.equal(r.data.notifications[0].title, 'Work started');
    const i = await api('GET', `/api/issues/${T.issueId}`, null, T.student);
    assert.equal(i.data.issue.status, 'in_progress');
  });

  await step('only the assigned plumber can mark the work finished', async () => {
    let r = await api('POST', `/api/issues/${T.issueId}/complete`, { note: 'x' }, T.student);
    assert.equal(r.status, 403);
    r = await api('POST', `/api/issues/${T.issueId}/complete`, {}, T.plumber2);
    assert.equal(r.status, 409);
    r = await api('POST', `/api/issues/${T.issueId}/complete`, { note: 'Replaced the broken valve' }, T.plumber);
    assert.equal(r.status, 200);
    assert.equal(r.data.issue.status, 'resolved');
    assert.equal(r.data.issue.completion_note, 'Replaced the broken valve');
  });

  await step('student sees it resolved and gets a notification', async () => {
    const r = await api('GET', '/api/notifications', null, T.student);
    assert.equal(r.data.notifications[0].title, 'Issue resolved');
    const l = await api('GET', '/api/issues', null, T.student);
    assert.equal(l.data.issues[0].status, 'resolved');
    const m = await api('POST', '/api/notifications/read', {}, T.student);
    assert.equal(m.status, 200);
    const again = await api('GET', '/api/notifications', null, T.student);
    assert.equal(again.data.unread, 0);
  });

  await step('admin can assign an open issue to a worker', async () => {
    let r = await api('POST', '/api/issues', { category: 'Electrical', description: 'Fan not working in class', building: 'Main Academic Block' }, T.student2);
    assert.equal(r.status, 201);
    const id = r.data.issue.id;
    const list = await api('GET', '/api/admin/workers', null, T.admin);
    const electrician = list.data.workers.find((w) => w.trade === 'Electrical');
    r = await api('POST', `/api/issues/${id}/assign`, { worker_id: electrician.id }, T.admin);
    assert.equal(r.status, 200);
    assert.equal(r.data.issue.status, 'in_progress');
    assert.equal(r.data.issue.worker.trade, 'Electrical');
    r = await api('POST', `/api/issues/${id}/assign`, { worker_id: electrician.id }, T.student2);
    assert.equal(r.status, 403);
    const n = await api('GET', '/api/notifications', null, T.electrician);
    assert.equal(n.data.notifications[0].title, 'Job assigned to you');
  });

  await step('admin summary and worker list', async () => {
    let r = await api('GET', '/api/admin/summary', null, T.admin);
    assert.equal(r.data.resolved, 1);
    assert.equal(r.data.in_progress, 1);
    assert.ok(r.data.workers >= 3);
    r = await api('GET', '/api/admin/workers', null, T.admin);
    assert.ok(r.data.workers.some((w) => w.name === 'Ramesh (Plumber)' && w.done === 1));
    r = await api('GET', '/api/admin/summary', null, T.student);
    assert.equal(r.status, 403);
  });

  await step('unauthenticated and invalid input are rejected', async () => {
    let r = await api('GET', '/api/issues');
    assert.equal(r.status, 401);
    r = await api('POST', '/api/issues', { category: 'Plumbing', description: 'hi', building: 'Boys Hostel' }, T.student);
    assert.equal(r.status, 400);
    r = await api('POST', '/api/issues', { category: 'Plumbing', description: 'Valid description here', building: 'Boys Hostel', photo: 'data:text/html;base64,AAAA' }, T.student);
    assert.equal(r.status, 400);
  });

  /* ------------------------------------------------ parking */
  const DEVICE = { 'X-Device-Key': 'esp32-demo-key' };
  async function device(url, body, headers = DEVICE) {
    const res = await fetch(BASE + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    let data = null; try { data = await res.json(); } catch { /* */ }
    return { status: res.status, data };
  }

  await step('parking starts with 6 free spots and no live sensor', async () => {
    const r = await api('GET', '/api/parking', null, T.student);
    assert.equal(r.status, 200);
    assert.equal(r.data.parking.total, 6);
    assert.equal(r.data.parking.free, 6);
    assert.equal(r.data.parking.live, false);
    assert.equal((await api('GET', '/api/parking')).status, 401);
  });

  await step('ESP32 parking endpoint needs the device key and valid data', async () => {
    let r = await device('/api/device/parking', { slots: { P1: 1 } }, {});
    assert.equal(r.status, 401);
    r = await device('/api/device/parking', { slots: { P1: 1 } }, { 'X-Device-Key': 'wrong' });
    assert.equal(r.status, 401);
    r = await device('/api/device/parking', {});
    assert.equal(r.status, 400);
  });

  await step('sensor report updates spots, marks sensors live, ignores unknown codes', async () => {
    const r = await device('/api/device/parking', { slots: { P1: 1, P2: true, P9: 1 } });
    assert.equal(r.status, 200);
    assert.equal(r.data.changed, 2);
    assert.deepEqual(r.data.unknown, ['P9']);
    assert.equal(r.data.free, 4);
    const g = await api('GET', '/api/parking', null, T.plumber);
    assert.equal(g.data.parking.free, 4);
    assert.equal(g.data.parking.live, true);
    assert.equal(g.data.parking.slots.find((x) => x.code === 'P1').occupied, true);
    const again = await device('/api/device/parking', { slots: { P1: 1, P2: 1 } });
    assert.equal(again.data.changed, 0); // same state is only a heartbeat
  });

  await step('only admin can toggle a spot by hand; admin is told when parking becomes full', async () => {
    let r = await api('POST', '/api/parking/P3/toggle', {}, T.student);
    assert.equal(r.status, 403);
    r = await api('POST', '/api/parking/P3/toggle', {}, T.admin);
    assert.equal(r.status, 200); assert.equal(r.data.parking.free, 3);
    await api('POST', '/api/parking/P4/toggle', { occupied: true }, T.admin);
    await api('POST', '/api/parking/P5/toggle', { occupied: true }, T.admin);
    r = await api('POST', '/api/parking/P6/toggle', { occupied: true }, T.admin);
    assert.equal(r.data.parking.free, 0);
    r = await api('POST', '/api/parking/P6/toggle', { occupied: true }, T.admin); // setting the same state again
    assert.equal(r.data.parking.free, 0);
    r = await api('POST', '/api/parking/P99/toggle', {}, T.admin);
    assert.equal(r.status, 404);
    const n = await api('GET', '/api/notifications', null, T.admin);
    const full = n.data.notifications.filter((x) => x.title === 'Parking is full');
    assert.equal(full.length, 1);           // only once, on the transition
    assert.equal(full[0].link, '/parking');
    await api('POST', '/api/parking/P6/toggle', { occupied: false }, T.admin);
  });

  await step('admin can add any number of parking slots at any time; others cannot', async () => {
    let r = await api('POST', '/api/parking/slots', { count: 3 }, T.student);
    assert.equal(r.status, 403);
    r = await api('POST', '/api/parking/slots', { count: 0 }, T.admin);
    assert.equal(r.status, 400);
    r = await api('POST', '/api/parking/slots', { count: 'abc' }, T.admin);
    assert.equal(r.status, 400);
    r = await api('POST', '/api/parking/slots', { count: 2, zone: 'Library parking' }, T.admin);
    assert.equal(r.status, 201); assert.equal(r.data.added, 2); assert.equal(r.data.parking.total, 8);
    const lib = r.data.parking.slots.filter((x) => x.zone === 'Library parking').map((x) => x.code);
    assert.deepEqual(lib, ['P7', 'P8']);
    r = await api('POST', '/api/parking/slots', { count: 250 }, T.admin);   // far past the old limit of 40
    assert.equal(r.data.parking.total, 258);
    r = await api('POST', '/api/parking/slots', { count: 5000 }, T.admin);
    assert.equal(r.status, 400);
    const g = await api('GET', '/api/parking', null, T.student);
    assert.equal(g.data.parking.total, 258);
    const d = await device('/api/device/parking', { slots: { P258: 1 } }); // new slots work with sensors too
    assert.deepEqual(d.data.unknown, []);
  });

  await step('admin can remove a spot; new codes never reuse an old one', async () => {
    let r = await api('POST', '/api/parking/P258/remove', {}, T.student);
    assert.equal(r.status, 403);
    r = await api('POST', '/api/parking/P258/remove', {}, T.admin);
    assert.equal(r.status, 200); assert.equal(r.data.parking.total, 257);
    r = await api('POST', '/api/parking/P258/remove', {}, T.admin);
    assert.equal(r.status, 404);
    r = await api('POST', '/api/parking/slots', { count: 1 }, T.admin);
    assert.ok(r.data.parking.slots.some((x) => x.code === 'P258'));
    for (let k = 7; k <= 258; k++) await api('POST', `/api/parking/P${k}/remove`, {}, T.admin); // back to the original 6
    const g = await api('GET', '/api/parking', null, T.admin);
    assert.equal(g.data.parking.total, 6);
  });

  /* ------------------------------------------------ lost & found */
  await step('student posts a lost item (with photo); bad input is rejected', async () => {
    let r = await api('POST', '/api/lostfound', { kind: 'lost', category: 'Wallet', title: 'Black wallet with college ID', description: 'Leather, torn corner', building: 'Library', place: 'Reading hall', contact: '9000000000', photo: 'data:image/jpeg;base64,/9j/2Q==' }, T.student);
    assert.equal(r.status, 201); assert.equal(r.data.matches, 0); assert.equal(r.data.item.mine, true);
    T.lostId = r.data.item.id;
    assert.ok(r.data.item.photo_url.startsWith('/uploads/'));
    r = await api('POST', '/api/lostfound', { kind: 'stolen', category: 'Wallet', title: 'Wallet', building: 'Library' }, T.student);
    assert.equal(r.status, 400);
    r = await api('POST', '/api/lostfound', { kind: 'lost', category: 'Spaceship', title: 'Wallet', building: 'Library' }, T.student);
    assert.equal(r.status, 400);
    r = await api('POST', '/api/lostfound', { kind: 'lost', category: 'Wallet', title: 'ab', building: 'Library' }, T.student);
    assert.equal(r.status, 400);
    r = await api('POST', '/api/lostfound', { kind: 'lost', category: 'Wallet', title: 'Wallet', building: 'Library', contact: 'call me' }, T.student);
    assert.equal(r.status, 400);
    assert.equal((await api('POST', '/api/lostfound', { kind: 'lost' })).status, 401);
  });

  await step('posting a matching found item alerts the owner with a link to it', async () => {
    const r = await api('POST', '/api/lostfound', { kind: 'found', category: 'Wallet', title: 'Black wallet found', building: 'Library', place: 'Near the stairs' }, T.student2);
    assert.equal(r.status, 201);
    assert.equal(r.data.matches, 1);
    T.foundId = r.data.item.id;
    const n = await api('GET', '/api/notifications', null, T.student);
    const hit = n.data.notifications.find((x) => x.title.startsWith('Possible match'));
    assert.ok(hit);
    assert.equal(hit.link, `/lostitem/${T.foundId}`);
    // a different category in a different building does not match
    const o = await api('POST', '/api/lostfound', { kind: 'found', category: 'Keys', title: 'Bike key', building: 'Canteen' }, T.student2);
    assert.equal(o.data.matches, 0);
  });

  await step('everyone can see items; only poster sees mine=true', async () => {
    let r = await api('GET', '/api/lostfound', null, T.plumber);
    assert.ok(r.data.items.length >= 3);
    assert.ok(r.data.items.every((i) => i.mine === false));
    r = await api('GET', '/api/lostfound', null, T.student);
    assert.equal(r.data.items.find((i) => i.id === T.lostId).mine, true);
    r = await api('GET', `/api/lostfound/${T.lostId}`, null, T.student2);
    assert.equal(r.data.item.title, 'Black wallet with college ID');
    assert.equal((await api('GET', '/api/lostfound/9999', null, T.student)).status, 404);
  });

  await step('responding to a post notifies the poster; you cannot respond to your own', async () => {
    let r = await api('POST', `/api/lostfound/${T.foundId}/respond`, { message: 'It has my photo ID inside', contact: '9876501234' }, T.student);
    assert.equal(r.status, 200);
    const n = await api('GET', '/api/notifications', null, T.student2);
    const hit = n.data.notifications.find((x) => x.title === 'Someone says this is theirs');
    assert.ok(hit); assert.match(hit.message, /9876501234/); assert.match(hit.message, /photo ID/);
    r = await api('POST', `/api/lostfound/${T.foundId}/respond`, {}, T.student2);
    assert.equal(r.status, 400);
  });

  await step('only the poster or admin can mark an item returned', async () => {
    let r = await api('POST', `/api/lostfound/${T.lostId}/resolve`, {}, T.student2);
    assert.equal(r.status, 403);
    r = await api('POST', `/api/lostfound/${T.lostId}/resolve`, {}, T.student);
    assert.equal(r.status, 200); assert.equal(r.data.item.status, 'returned');
    r = await api('POST', `/api/lostfound/${T.lostId}/resolve`, {}, T.student);
    assert.equal(r.status, 409);
    r = await api('POST', `/api/lostfound/${T.foundId}/respond`, {}, T.plumber);
    assert.equal(r.status, 200);
    r = await api('POST', `/api/lostfound/${T.foundId}/resolve`, {}, T.admin);
    assert.equal(r.status, 200);
    const n = await api('GET', '/api/notifications', null, T.student2);
    assert.ok(n.data.notifications.some((x) => x.title === 'Marked as returned'));
    r = await api('POST', `/api/lostfound/${T.foundId}/respond`, {}, T.student);
    assert.equal(r.status, 409); // already returned
  });

  await step('admin summary includes parking and lost & found counts', async () => {
    const r = await api('GET', '/api/admin/summary', null, T.admin);
    assert.equal(r.data.parking_total, 6);
    assert.equal(r.data.parking_free, 1);
    assert.equal(typeof r.data.lost_open, 'number');
    assert.equal(r.data.found_open, 1);
    assert.ok((await api('GET', '/api/config')).data.lfCategories.includes('Wallet'));
  });

  await step('sensor can file an issue; duplicates for the same spot are skipped', async () => {
    const body = { category: 'Plumbing', description: 'Water leak detected by sensor', building: 'Boys Hostel', place: 'Block A washroom' };
    let r = await device('/api/device/issue', body);
    assert.equal(r.status, 201); assert.ok(r.data.issue_id);
    r = await device('/api/device/issue', body);
    assert.equal(r.data.duplicate, true);
    r = await device('/api/device/issue', body, { 'X-Device-Key': 'nope' });
    assert.equal(r.status, 401);
  });

  await step('static app shell is served', async () => {
    const res = await fetch(BASE + '/');
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /SMART BMSIT/);
  });

  console.log(`\nAll ${passed} checks passed.`);
})().catch(() => {}).finally(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode || 0), 100);
});
