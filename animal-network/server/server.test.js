// Run: node --test server/
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'an-'));
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.INVITE_CODE = 'woof';
const { server } = require('./server.js');

let base;
test.before(() => new Promise((r) => server.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
test.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

async function api(method, p, body, token) {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}
const DAY = '2026-12-09';

test('two coworkers become friends, play, trade gifts and share an event', async () => {
  const h = await api('GET', '/api/health');
  assert.equal(h.body.inviteRequired, true);

  assert.equal((await api('POST', '/api/join', { inviteCode: 'nope', name: 'x', breed: 'gsd' })).status, 403);
  const shakira = (await api('POST', '/api/join', { inviteCode: 'woof', name: '夏雨荷', nameEn: 'Shakira', breed: 'gsd', company: 'Dogwood', dept: '工程部', bday: '04-12' })).body;
  const bella = (await api('POST', '/api/join', { inviteCode: 'woof', name: '贝拉', nameEn: 'Bella', breed: 'aussie', dept: '产品部', bday: '12-09' })).body;
  assert.ok(shakira.token && bella.token);
  assert.equal((await api('GET', '/api/sync?day=' + DAY)).status, 401);

  // friend request then accept
  assert.equal((await api('POST', '/api/friends/request', { to: bella.id }, shakira.token)).body.pending, true);
  let sync = (await api('GET', '/api/sync?day=' + DAY, null, bella.token)).body;
  assert.deepEqual(sync.incoming.map((r) => r.id), [shakira.id]);
  assert.equal(sync.players.length, 2);
  assert.equal(sync.players.find((p) => p.id === shakira.id).company, 'Dogwood');
  assert.equal((await api('POST', '/api/friends/accept', { from: shakira.id }, bella.token)).body.friends, true);

  // play needs both in the same place today
  assert.equal((await api('POST', '/api/play', { with: bella.id, day: DAY }, shakira.token)).status, 409);
  await api('PUT', '/api/me/state', { day: DAY, loc: 'rainier', health: 90, happiness: 80, state: { coins: 1 } }, shakira.token);
  await api('PUT', '/api/me/state', { day: DAY, loc: 'rainier', health: 70, happiness: 60, state: {} }, bella.token);
  const play = await api('POST', '/api/play', { with: bella.id, day: DAY }, shakira.token);
  assert.equal(play.status, 200); assert.equal(play.body.level, 18);
  assert.equal((await api('POST', '/api/play', { with: shakira.id, day: DAY }, bella.token)).body.error, 'already_played');

  // birthday gift counts extra and lands in the inbox
  const gift = (await api('POST', '/api/gifts', { to: bella.id, item: 'frisbee', day: DAY }, shakira.token)).body;
  assert.equal(gift.birthday, true); assert.equal(gift.level, 38);
  sync = (await api('GET', '/api/sync?day=' + DAY, null, bella.token)).body;
  assert.equal(sync.gifts.length, 1);
  assert.equal((await api('POST', `/api/gifts/${sync.gifts[0].id}/claim`, null, bella.token)).body.item, 'frisbee');
  assert.equal((await api('POST', `/api/gifts/${sync.gifts[0].id}/claim`, null, bella.token)).status, 404);

  // shared event: host, RSVP, attend together
  const ev = (await api('POST', '/api/events', { title: '雨天茶话会', date: DAY, loc: 'dogwood', invite: [bella.id] }, shakira.token)).body;
  await api('POST', `/api/events/${ev.id}/rsvp`, { going: true }, bella.token);
  sync = (await api('GET', '/api/sync?day=' + DAY, null, bella.token)).body;
  const shared = sync.events.find((e) => e.id === ev.id);
  assert.deepEqual(shared.going.sort(), [shakira.id, bella.id].sort());
  await api('POST', `/api/events/${ev.id}/attend`, { day: DAY }, shakira.token);
  const att = (await api('POST', `/api/events/${ev.id}/attend`, { day: DAY }, bella.token)).body;
  assert.deepEqual(att.met, [shakira.id]);
  sync = (await api('GET', '/api/sync?day=' + DAY, null, bella.token)).body;
  assert.equal(sync.friends[0].level, 44);
  assert.ok(sync.activity.some((a) => a.kind === 'gift'));

  // whereabouts and saved game come back
  const me = (await api('GET', '/api/me', null, shakira.token)).body;
  assert.deepEqual(me.state, { coins: 1 });
  assert.equal(sync.players.find((p) => p.id === shakira.id).loc, 'rainier');
  // photos load without a token, so <img> tags work
  await api('PUT', '/api/me', { photo: 'data:image/png;base64,iVBORw0KGgo=' }, shakira.token);
  const photoUrl = (await api('GET', '/api/sync?day=' + DAY, null, bella.token)).body.players.find((p) => p.id === shakira.id).photo;
  const img = await fetch(base + '/' + photoUrl);
  assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/png');
});

test('a login code signs the same dog in on a second phone', async () => {
  const first = (await api('POST', '/api/join', { inviteCode: 'woof', name: 'Momo', breed: 'shiba' })).body;
  const { code } = (await api('POST', '/api/login-code', null, first.token)).body;
  assert.match(code, /^\d{6}$/);
  assert.equal((await api('POST', '/api/login', { code: '000000' === code ? '111111' : '000000' })).status, 401);
  const second = (await api('POST', '/api/login', { code })).body;
  assert.equal(second.id, first.id);
  assert.notEqual(second.token, first.token);
  assert.equal((await api('GET', '/api/me', null, second.token)).body.id, first.id);
  assert.equal((await api('GET', '/api/me', null, first.token)).status, 200);
  assert.equal((await api('POST', '/api/login', { code })).status, 401);
});

test('the calendar feed carries signed-up events and friends\' birthdays for Apple Calendar', async () => {
  const host = (await api('POST', '/api/join', { inviteCode: 'woof', name: '夏雨荷', nameEn: 'Shakira', breed: 'gsd', bday: '04-12', lang: 'zh' })).body;
  const guest = (await api('POST', '/api/join', { inviteCode: 'woof', name: '贝拉', nameEn: 'Bella', breed: 'aussie', bday: '12-09', lang: 'en' })).body;
  await api('POST', '/api/friends/request', { to: guest.id }, host.token);
  await api('POST', '/api/friends/accept', { from: host.id }, guest.token);
  const ev = (await api('POST', '/api/events', { title: '家庭聚餐, 周六见', date: '2026-12-12', loc: 'rainier' }, host.token)).body;
  await api('POST', `/api/events/${ev.id}/rsvp`, { going: true }, guest.token);
  const other = (await api('POST', '/api/events', { title: 'Not for Bella', date: '2026-12-13', loc: 'dogwood' }, host.token)).body;

  const { path: feed } = (await api('GET', '/api/me/calendar', null, guest.token)).body;
  assert.match(feed, /^api\/cal\/[A-Za-z0-9_-]+\.ics$/);
  const res = await fetch(base + '/' + feed);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/calendar/);
  const ics = await res.text();
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n') && ics.endsWith('END:VCALENDAR\r\n'));
  assert.ok(ics.includes('SUMMARY:家庭聚餐\\, 周六见'));
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20261212') && ics.includes('DTEND;VALUE=DATE:20261213'));
  assert.ok(ics.includes('LOCATION:Mount Rainier\\, Washington'));
  assert.ok(!ics.includes('Not for Bella'));
  assert.ok(ics.includes("SUMMARY:Shakira's birthday") && ics.includes('RRULE:FREQ=YEARLY'));
  for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, 'line too long: ' + line);
  void other;

  const { path: fresh } = (await api('POST', '/api/me/calendar/reset', null, guest.token)).body;
  assert.notEqual(fresh, feed);
  assert.equal((await fetch(base + '/' + feed)).status, 404);
  assert.equal((await fetch(base + '/api/cal/nope.ics')).status, 404);
});

test('timed events carry address, notes, a reminder and edits into the calendar feed', async () => {
  const h = (await api('POST', '/api/join', { inviteCode: 'woof', name: 'Mom', breed: 'golden', lang: 'en' })).body;
  const ev = (await api('POST', '/api/events', { title: 'Family dinner', date: '2026-12-24', loc: 'dogwood', start: '18:00', end: '20:30', address: '1 Pike St, Seattle', notes: 'Bring dessert', reminder: 60, tz: 'America/Los_Angeles' }, h.token)).body;
  assert.equal((await api('POST', '/api/events', { title: 'x', date: '2026-12-24', loc: 'dogwood', start: '18:00', end: '17:00' }, h.token)).status, 400);
  assert.equal((await api('POST', '/api/events', { title: 'x', date: '2026-12-24', loc: 'dogwood', start: '25:00' }, h.token)).status, 400);
  const { path: feed } = (await api('GET', '/api/me/calendar', null, h.token)).body;
  let ics = await (await fetch(base + '/' + feed)).text();
  assert.ok(ics.includes('DTSTART:20261225T020000Z'), 'Dec 24 18:00 Pacific is 02:00 UTC next day');
  assert.ok(ics.includes('DTEND:20261225T043000Z'));
  assert.ok(ics.includes('LOCATION:1 Pike St\\, Seattle'));
  assert.ok(ics.includes('DESCRIPTION:Bring dessert\\n\\nHosted by you'));
  assert.ok(ics.includes('TRIGGER:-PT60M'));
  assert.ok(ics.includes('SEQUENCE:0'));
  // summer time shifts the offset
  await api('POST', '/api/events', { title: 'BBQ', date: '2027-07-04', loc: 'dogwood', start: '12:00', tz: 'America/Los_Angeles' }, h.token);
  ics = await (await fetch(base + '/' + feed)).text();
  assert.ok(ics.includes('DTSTART:20270704T190000Z') && ics.includes('DTEND:20270704T200000Z'));
  // only the host can edit; edits bump the sequence so calendars refresh
  const other = (await api('POST', '/api/join', { inviteCode: 'woof', name: 'Kid', breed: 'pom' })).body;
  assert.equal((await api('PUT', `/api/events/${ev.id}`, { start: '19:00' }, other.token)).status, 403);
  assert.equal((await api('PUT', `/api/events/${ev.id}`, { start: '19:00', end: '21:00', notes: 'Dessert and gifts' }, h.token)).status, 200);
  ics = await (await fetch(base + '/' + feed)).text();
  assert.ok(ics.includes('DTSTART:20261225T030000Z') && ics.includes('SEQUENCE:1') && ics.includes('Dessert and gifts'));
  const sync = (await api('GET', '/api/sync?day=2026-12-24', null, h.token)).body;
  const e = sync.events.find((x) => x.id === ev.id);
  assert.equal(e.start, '19:00'); assert.equal(e.address, '1 Pike St, Seattle'); assert.equal(e.reminder, 60);
});

test('a person can have up to three dogs, and coworkers see who owns each dog', async () => {
  const owner = { id: 'person-xyz', name: '小林', look: { skin: '2', hair: 'bob', hairColor: '1', top: '0', glasses: 'round', evil: '<script>' } };
  const dogs = [];
  for (const n of ['A', 'B', 'C']) dogs.push((await api('POST', '/api/join', { inviteCode: 'woof', name: n, breed: 'corgi', owner })).body);
  const fourth = await api('POST', '/api/join', { inviteCode: 'woof', name: 'D', breed: 'corgi', owner });
  assert.equal(fourth.status, 409); assert.equal(fourth.body.error, 'too_many_dogs');
  const sync = (await api('GET', '/api/sync?day=2026-12-05', null, dogs[0].token)).body;
  const b = sync.players.find((x) => x.id === dogs[1].id);
  assert.equal(b.owner.name, '小林'); assert.equal(b.owner.look.hair, 'bob'); assert.ok(!('evil' in b.owner.look));
});

test('rejects bad input', async () => {
  const p = (await api('POST', '/api/join', { inviteCode: 'woof', name: 'Rex', breed: 'gsd' })).body;
  assert.equal((await api('POST', '/api/join', { inviteCode: 'woof', name: '', breed: 'gsd' })).status, 400);
  assert.equal((await api('POST', '/api/join', { inviteCode: 'woof', name: 'a', breed: 'cat' })).status, 400);
  assert.equal((await api('PUT', '/api/me', { photo: 'javascript:alert(1)' }, p.token)).status, 400);
  assert.equal((await api('POST', '/api/gifts', { to: p.id, item: 'bone', day: DAY }, p.token)).status, 403);
  assert.equal((await api('POST', '/api/events', { title: 'x', date: 'tomorrow', loc: 'dogwood' }, p.token)).status, 400);
});
