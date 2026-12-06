import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp, OTP_TTL_MS } from '../src/app.ts';
import { PgliteDatabase, migrate, SEED_CALLER_PHONE } from '../src/db.ts';

const SEC = 1000;
const ASHA = 2; // seeded listener id

const opened: PgliteDatabase[] = [];
after(async () => {
  for (const db of opened) await db.close();
});

/** Fresh real-Postgres (PGlite) database + app + fake clock for every test. */
async function setup() {
  let t = 1_800_000_000_000; // fake clock, fully controlled by the test
  const clock = { now: () => t, advance: (ms: number) => void (t += ms) };
  const db = new PgliteDatabase();
  opened.push(db);
  await migrate(db);
  const api = request(createApp({ db, now: clock.now }));

  async function login(phone = SEED_CALLER_PHONE): Promise<string> {
    const r = await api.post('/auth/otp/request').send({ phone });
    const v = await api.post('/auth/otp/verify').send({ phone, code: r.body.dev_code });
    assert.equal(v.status, 200);
    return v.body.token;
  }

  const as = (token: string) => ({
    get: (url: string) => api.get(url).set('authorization', `Bearer ${token}`),
    post: (url: string, body: object = {}) => api.post(url).set('authorization', `Bearer ${token}`).send(body),
  });

  const balance = async (token: string): Promise<number> => (await as(token).get('/wallet')).body.balance;
  const chargeRows = async (callId: number): Promise<number> =>
    (await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM pulse.ledger WHERE call_id = $1 AND kind = 'call_charge'", [callId]))[0]!.n;

  return { api, db, clock, login, as, balance, chargeRows };
}

// ---------------------------------------------------------------------------
// REQUIRED TEST 1: a double heartbeat in the same minute results in only one charge
// ---------------------------------------------------------------------------
test('REQUIRED: double heartbeat in the same minute is charged once', async () => {
  const s = await setup();
  const token = await s.login();
  const me = s.as(token);
  await me.post('/wallet/topups', { amount: 5 });

  const started = await me.post('/calls', { listener_id: ASHA });
  assert.equal(started.status, 201);
  const id = started.body.id;
  assert.equal(await s.balance(token), 4, 'minute 1 is debited on connect');

  s.clock.advance(15 * SEC);
  const [a, b] = await Promise.all([me.post(`/calls/${id}/heartbeat`), me.post(`/calls/${id}/heartbeat`)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(await s.balance(token), 4, 'two heartbeats inside minute 1 charge nothing extra');
  assert.equal(await s.chargeRows(id), 1);

  // Cross into minute 2 and send two heartbeats in that same minute: exactly one new charge.
  s.clock.advance(46 * SEC); // t = 61s
  await me.post(`/calls/${id}/heartbeat`);
  await me.post(`/calls/${id}/heartbeat`);
  assert.equal(await s.balance(token), 3);
  assert.equal(await s.chargeRows(id), 2);
});

// ---------------------------------------------------------------------------
// REQUIRED TEST 2: the call auto-ends at zero balance, with no extra debit
// ---------------------------------------------------------------------------
test('REQUIRED: call auto-ends at zero balance with no extra debit', async () => {
  const s = await setup();
  const token = await s.login();
  const me = s.as(token);
  await me.post('/wallet/topups', { amount: 2 });

  const started = (await me.post('/calls', { listener_id: ASHA })).body;
  const id = started.id;
  const t0 = started.started_at;
  assert.equal(started.balance, 1);

  s.clock.advance(60 * SEC); // minute 2 starts and uses the last rupee
  let hb = (await me.post(`/calls/${id}/heartbeat`)).body;
  assert.equal(hb.status, 'active');
  assert.equal(hb.balance, 0);

  s.clock.advance(59 * SEC); // still inside the paid minute 2
  hb = (await me.post(`/calls/${id}/heartbeat`)).body;
  assert.equal(hb.status, 'active');

  s.clock.advance(2 * SEC); // t = 121s: minute 3 would need money that does not exist
  hb = (await me.post(`/calls/${id}/heartbeat`)).body;
  assert.equal(hb.status, 'ended');
  assert.equal(hb.end_reason, 'balance_exhausted');
  assert.equal(hb.ended_at, t0 + 120 * SEC, 'ends exactly when the paid time ran out');
  assert.equal(hb.balance, 0, 'balance never goes negative');
  assert.equal(await s.chargeRows(id), 2, 'no third charge');

  // Further heartbeats / end calls on the finished call change nothing.
  s.clock.advance(300 * SEC);
  assert.equal((await me.post(`/calls/${id}/heartbeat`)).body.status, 'ended');
  await me.post(`/calls/${id}/end`);
  assert.equal(await s.balance(token), 0);
  assert.equal(await s.chargeRows(id), 2);
});

// ---------------------------------------------------------------------------
// Spec examples and edge cases
// ---------------------------------------------------------------------------
test('a 61-second call bills ₹2', async () => {
  const s = await setup();
  const token = await s.login();
  const me = s.as(token);
  await me.post('/wallet/topups', { amount: 5 });
  const id = (await me.post('/calls', { listener_id: ASHA })).body.id;
  s.clock.advance(61 * SEC);
  const ended = (await me.post(`/calls/${id}/end`)).body;
  assert.equal(ended.status, 'ended');
  assert.equal(ended.end_reason, 'user_ended');
  assert.equal(ended.charged_total, 2);
  assert.equal(await s.balance(token), 3);
});

test('a 10-second call bills ₹1, and ending twice does not charge twice', async () => {
  const s = await setup();
  const token = await s.login();
  const me = s.as(token);
  await me.post('/wallet/topups', { amount: 5 });
  const id = (await me.post('/calls', { listener_id: ASHA })).body.id;
  s.clock.advance(10 * SEC);
  await me.post(`/calls/${id}/end`);
  await me.post(`/calls/${id}/end`);
  assert.equal(await s.balance(token), 4);
  assert.equal(await s.chargeRows(id), 1);
});

test('double tap on Start creates one call and one charge', async () => {
  const s = await setup();
  const token = await s.login();
  const me = s.as(token);
  await me.post('/wallet/topups', { amount: 5 });
  const [a, b] = await Promise.all([me.post('/calls', { listener_id: ASHA }), me.post('/calls', { listener_id: ASHA })]);
  assert.equal(a.body.id, b.body.id, 'the same call is returned');
  assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  assert.equal(await s.balance(token), 4, 'only the first minute was debited');
  const n = (await s.db.query<{ n: number }>('SELECT COUNT(*) AS n FROM pulse.calls'))[0]!.n;
  assert.equal(n, 1);
});

test('database refuses a second active call for the same caller', async () => {
  const s = await setup();
  const token = await s.login();
  await s.as(token).post('/wallet/topups', { amount: 5 });
  await s.as(token).post('/calls', { listener_id: ASHA });
  await assert.rejects(
    s.db.query(
      "INSERT INTO pulse.calls (caller_id, listener_id, status, started_at) SELECT id, 2, 'active', 0 FROM pulse.users WHERE phone = $1",
      [SEED_CALLER_PHONE],
    ),
    /one_active_call_per_caller|duplicate key/,
  );
});

test('database refuses a negative balance', async () => {
  const s = await setup();
  await assert.rejects(s.db.query('UPDATE pulse.users SET balance = -1 WHERE phone = $1', [SEED_CALLER_PHONE]), /balance|check/i);
});

test('cannot start a call with an empty wallet', async () => {
  const s = await setup();
  const token = await s.login();
  const r = await s.as(token).post('/calls', { listener_id: ASHA });
  assert.equal(r.status, 402);
  assert.equal(r.body.error, 'insufficient_balance');
});

test('an expired call does not block starting a new one, and a late top-up cannot pay for dead minutes', async () => {
  const s = await setup();
  const token = await s.login();
  const me = s.as(token);
  await me.post('/wallet/topups', { amount: 1 });
  await me.post('/calls', { listener_id: ASHA }); // uses the only rupee
  s.clock.advance(5 * 60 * SEC); // the call ran out of money long ago; nobody sent a heartbeat
  await me.post('/wallet/topups', { amount: 3 }); // must NOT retroactively pay for minutes 2..6
  assert.equal(await s.balance(token), 3);
  const r = await me.post('/calls', { listener_id: ASHA });
  assert.equal(r.status, 201);
  assert.equal(r.body.balance, 2);
});

test('top-up during the paid last minute extends the call', async () => {
  const s = await setup();
  const token = await s.login();
  const me = s.as(token);
  await me.post('/wallet/topups', { amount: 1 });
  const id = (await me.post('/calls', { listener_id: ASHA })).body.id;
  s.clock.advance(30 * SEC);
  await me.post('/wallet/topups', { amount: 1 });
  s.clock.advance(31 * SEC); // t = 61s: minute 2 is paid for by the new top-up
  const hb = (await me.post(`/calls/${id}/heartbeat`)).body;
  assert.equal(hb.status, 'active');
  assert.equal(hb.balance, 0);
  assert.equal(hb.billed_minutes, 2);
});

test('top-up validation', async () => {
  const s = await setup();
  const token = await s.login();
  for (const amount of [0, -5, 1.5, 'abc', 10_001, null]) {
    const r = await s.as(token).post('/wallet/topups', { amount } as object);
    assert.equal(r.status, 400, `amount ${amount} rejected`);
  }
  assert.equal(await s.balance(token), 0);
  assert.equal((await s.as(token).post('/wallet/topups', { amount: 5 })).body.balance, 5);
});

test('auth: OTP expiry, wrong code, single use, lockout, and protected routes', async () => {
  const s = await setup();
  assert.equal((await s.api.get('/wallet')).status, 401);
  assert.equal((await s.api.get('/wallet').set('authorization', 'Bearer nope')).status, 401);

  const phone = SEED_CALLER_PHONE;
  let code = (await s.api.post('/auth/otp/request').send({ phone })).body.dev_code as string;
  const wrong = code === '000000' ? '111111' : '000000';

  assert.equal((await s.api.post('/auth/otp/verify').send({ phone, code: wrong })).status, 401);
  assert.equal((await s.api.post('/auth/otp/verify').send({ phone, code })).status, 200);
  assert.equal((await s.api.post('/auth/otp/verify').send({ phone, code })).status, 401, 'code is single use');

  code = (await s.api.post('/auth/otp/request').send({ phone })).body.dev_code;
  s.clock.advance(OTP_TTL_MS + 1);
  const expired = await s.api.post('/auth/otp/verify').send({ phone, code });
  assert.equal(expired.status, 401);
  assert.equal(expired.body.error, 'otp_expired');

  // Five wrong guesses lock the code out, even if the sixth is right.
  code = (await s.api.post('/auth/otp/request').send({ phone })).body.dev_code;
  for (let i = 0; i < 5; i++) await s.api.post('/auth/otp/verify').send({ phone, code: wrong });
  const locked = await s.api.post('/auth/otp/verify').send({ phone, code });
  assert.equal(locked.status, 429);
});

test('the OTP is hidden when dev exposure is off', async () => {
  const db = new PgliteDatabase();
  opened.push(db);
  await migrate(db);
  const r = await request(createApp({ db, exposeDevOtp: false })).post('/auth/otp/request').send({ phone: SEED_CALLER_PHONE });
  assert.equal(r.status, 200);
  assert.equal(r.body.dev_code, undefined);
});

test("a caller cannot see or end someone else's call", async () => {
  const s = await setup();
  const alice = await s.login();
  const bob = await s.login('+919999999999');
  await s.as(alice).post('/wallet/topups', { amount: 5 });
  const id = (await s.as(alice).post('/calls', { listener_id: ASHA })).body.id;
  assert.equal((await s.as(bob).get(`/calls/${id}`)).status, 404);
  assert.equal((await s.as(bob).post(`/calls/${id}/heartbeat`)).status, 404);
  assert.equal((await s.as(bob).post(`/calls/${id}/end`)).status, 404);
});

test('a second caller cannot call a listener who is busy', async () => {
  const s = await setup();
  const alice = await s.login();
  const bob = await s.login('+919999999999');
  await s.as(alice).post('/wallet/topups', { amount: 5 });
  await s.as(bob).post('/wallet/topups', { amount: 5 });
  assert.equal((await s.as(alice).post('/calls', { listener_id: ASHA })).status, 201);
  const r = await s.as(bob).post('/calls', { listener_id: ASHA });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'listener_busy');
  assert.equal(await s.balance(await bob), 5, 'a refused call costs nothing');
});

test('only the seeded phone shape is accepted and bad JSON is a 400', async () => {
  const s = await setup();
  assert.equal((await s.api.post('/auth/otp/request').send({ phone: 'abc' })).status, 400);
  const bad = await s.api.post('/auth/otp/request').set('content-type', 'application/json').send('{not json');
  assert.equal(bad.status, 400);
});
