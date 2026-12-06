import type { Database, Queryable } from './db.ts';
import { uniqueViolation } from './db.ts';

export const MINUTE_MS = 60_000;
export const RATE_PER_MINUTE = 1; // rupees per *started* minute

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

export interface CallRow {
  id: number;
  caller_id: number;
  listener_id: number;
  status: 'active' | 'ended';
  end_reason: string | null;
  started_at: number;
  ended_at: number | null;
  billed_minutes: number;
  last_heartbeat_at: number | null;
}

/*
 * LOCKING RULE (prevents deadlocks and double charges across concurrent requests):
 * every money-touching operation first locks the CALLER's user row (SELECT ... FOR UPDATE),
 * then reads/locks the call. Concurrent heartbeats, start, end and top-ups for one caller
 * therefore run one at a time, and each sees the previous one's committed result.
 */
async function lockUser(q: Queryable, userId: number): Promise<{ id: number; role: string; balance: number }> {
  const rows = await q.query<{ id: number; role: string; balance: number }>(
    'SELECT id, role, balance FROM pulse.users WHERE id = $1 FOR UPDATE',
    [userId],
  );
  if (!rows[0]) throw new HttpError(401, 'unauthorized');
  return rows[0];
}

async function getCall(q: Queryable, callId: number): Promise<CallRow | undefined> {
  return (await q.query<CallRow>('SELECT * FROM pulse.calls WHERE id = $1', [callId]))[0];
}

async function getOwnedCallForUpdate(q: Queryable, callId: number, callerId: number): Promise<CallRow> {
  const rows = Number.isSafeInteger(callId)
    ? await q.query<CallRow>('SELECT * FROM pulse.calls WHERE id = $1 AND caller_id = $2 FOR UPDATE', [callId, callerId])
    : [];
  // 404 (not 403) for someone else's call, so call ids cannot be probed.
  if (!rows[0]) throw new HttpError(404, 'call_not_found');
  return rows[0];
}

async function getBalance(q: Queryable, userId: number): Promise<number> {
  return (await q.query<{ balance: number }>('SELECT balance FROM pulse.users WHERE id = $1', [userId]))[0]!.balance;
}

async function debitMinute(q: Queryable, call: CallRow, minuteNo: number, now: number): Promise<void> {
  await q.query('UPDATE pulse.users SET balance = balance - $1 WHERE id = $2', [RATE_PER_MINUTE, call.caller_id]);
  await q.query(
    `INSERT INTO pulse.ledger (user_id, amount, kind, call_id, minute_no, created_at)
     VALUES ($1, $2, 'call_charge', $3, $4, $5)`,
    [call.caller_id, -RATE_PER_MINUTE, call.id, minuteNo, now],
  );
}

async function markEnded(q: Queryable, call: CallRow, at: number, reason: string, billed: number): Promise<void> {
  await q.query(
    `UPDATE pulse.calls SET status = 'ended', ended_at = $1, end_reason = $2, billed_minutes = $3
     WHERE id = $4 AND status = 'active'`,
    [at, reason, billed, call.id],
  );
}

/**
 * THE billing function. Everything that charges a wallet goes through here.
 *
 * Rule: the caller owes RATE_PER_MINUTE for every *started* minute.
 *   minutes_due = floor(elapsed / 60s) + 1     (elapsed measured by the SERVER clock)
 * Only minutes not yet billed (minutes_due - billed_minutes) are charged, so calling this
 * any number of times within the same minute is a no-op. That is what makes a duplicate
 * heartbeat harmless.
 *
 * If the wallet cannot pay for the next started minute, the call ends at the moment the
 * already-paid time runs out (started_at + billed_minutes * 60s): no extra debit, and the
 * balance never goes below zero.
 *
 * Precondition: caller's user row is locked in this transaction (see LOCKING RULE).
 */
export async function settle(q: Queryable, call: CallRow, now: number): Promise<CallRow> {
  if (call.status !== 'active') return call;

  const minutesDue = Math.floor((now - call.started_at) / MINUTE_MS) + 1;
  let billed = call.billed_minutes;
  let balance = await getBalance(q, call.caller_id);

  while (billed < minutesDue) {
    if (balance < RATE_PER_MINUTE) {
      const paidUntil = call.started_at + billed * MINUTE_MS;
      await markEnded(q, call, Math.min(now, paidUntil), 'balance_exhausted', billed);
      return (await getCall(q, call.id))!;
    }
    billed += 1;
    balance -= RATE_PER_MINUTE;
    await debitMinute(q, call, billed, now);
  }

  await q.query('UPDATE pulse.calls SET billed_minutes = $1 WHERE id = $2', [billed, call.id]);
  return (await getCall(q, call.id))!;
}

async function activeCallOf(q: Queryable, callerId: number): Promise<CallRow | undefined> {
  return (
    await q.query<CallRow>("SELECT * FROM pulse.calls WHERE caller_id = $1 AND status = 'active' FOR UPDATE", [callerId])
  )[0];
}

// ---------------------------------------------------------------- operations

export async function startCall(
  db: Database,
  callerId: number,
  listenerId: number,
  now: number,
): Promise<{ call: CallRow; created: boolean }> {
  try {
    return await db.tx(async (q) => {
      const caller = await lockUser(q, callerId);
      if (caller.role !== 'caller') throw new HttpError(403, 'only_callers_can_start_calls');

      const listener = await q.query("SELECT id FROM pulse.users WHERE id = $1 AND role = 'listener'", [listenerId]);
      if (!listener[0]) throw new HttpError(404, 'listener_not_found');

      // Idempotent start: if the caller already has an active call, settle it first (it may have
      // run out of money) and, if it is still live, return that same call instead of a new one.
      const existing = await activeCallOf(q, callerId);
      if (existing) {
        const settled = await settle(q, existing, now);
        if (settled.status === 'active') {
          if (settled.listener_id !== listenerId) {
            throw new HttpError(409, 'already_in_call', 'End your current call first');
          }
          return { call: settled, created: false };
        }
      }

      const busy = await q.query("SELECT 1 FROM pulse.calls WHERE listener_id = $1 AND status = 'active'", [listenerId]);
      if (busy[0]) throw new HttpError(409, 'listener_busy', 'Listener is on another call');

      // POLICY: the first minute is debited on connect. A caller with no money cannot start.
      if ((await getBalance(q, callerId)) < RATE_PER_MINUTE) {
        throw new HttpError(402, 'insufficient_balance', 'Top up your wallet to start a call');
      }

      const inserted = await q.query<{ id: number }>(
        `INSERT INTO pulse.calls (caller_id, listener_id, status, started_at, billed_minutes, last_heartbeat_at)
         VALUES ($1, $2, 'active', $3, 0, $3) RETURNING id`,
        [callerId, listenerId, now],
      );
      const created = (await getCall(q, inserted[0]!.id))!;
      return { call: await settle(q, created, now), created: true }; // charges minute 1
    });
  } catch (err) {
    // Backstop: the unique indexes are the final guard if two requests ever race past the checks.
    const violated = uniqueViolation(err);
    if (violated?.includes('one_active_call_per_listener')) throw new HttpError(409, 'listener_busy', 'Listener is on another call');
    if (violated?.includes('one_active_call_per_caller')) {
      return db.tx(async (q) => {
        await lockUser(q, callerId);
        const existing = await activeCallOf(q, callerId);
        if (!existing) throw err;
        return { call: await settle(q, existing, now), created: false };
      });
    }
    throw err;
  }
}

export function heartbeat(db: Database, callerId: number, callId: number, now: number): Promise<CallRow> {
  return db.tx(async (q) => {
    await lockUser(q, callerId);
    const call = await getOwnedCallForUpdate(q, callId, callerId);
    const settled = await settle(q, call, now);
    if (settled.status === 'active') {
      await q.query('UPDATE pulse.calls SET last_heartbeat_at = $1 WHERE id = $2', [now, callId]);
    }
    return (await getCall(q, callId))!;
  });
}

export function endCall(db: Database, callerId: number, callId: number, now: number): Promise<CallRow> {
  return db.tx(async (q) => {
    await lockUser(q, callerId);
    const call = await getOwnedCallForUpdate(q, callId, callerId);
    const settled = await settle(q, call, now); // charge any started minute first
    if (settled.status === 'active') {
      await markEnded(q, settled, now, 'user_ended', settled.billed_minutes);
    }
    return (await getCall(q, callId))!;
  });
}

/** Read a call, settling it first so the answer is always current. */
export function readCall(db: Database, callerId: number, callId: number, now: number): Promise<CallRow> {
  return db.tx(async (q) => {
    await lockUser(q, callerId);
    return settle(q, await getOwnedCallForUpdate(q, callId, callerId), now);
  });
}

export async function getWallet(
  db: Database,
  userId: number,
  now: number,
): Promise<{ balance: number; active_call_id: number | null }> {
  return db.tx(async (q) => {
    await lockUser(q, userId);
    const active = await activeCallOf(q, userId);
    if (active) await settle(q, active, now); // reflect a call that has just run out of money
    const stillActive = await q.query<{ id: number }>(
      "SELECT id FROM pulse.calls WHERE caller_id = $1 AND status = 'active'",
      [userId],
    );
    return { balance: await getBalance(q, userId), active_call_id: stillActive[0]?.id ?? null };
  });
}

export function topUp(db: Database, userId: number, amount: number, now: number): Promise<number> {
  return db.tx(async (q) => {
    await lockUser(q, userId);
    // Settle any active call BEFORE crediting. Otherwise money arriving late would retroactively
    // pay for minutes the call had already run out of funds for.
    const active = await activeCallOf(q, userId);
    if (active) await settle(q, active, now);
    await q.query('UPDATE pulse.users SET balance = balance + $1 WHERE id = $2', [amount, userId]);
    await q.query("INSERT INTO pulse.ledger (user_id, amount, kind, created_at) VALUES ($1, $2, 'topup', $3)", [
      userId,
      amount,
      now,
    ]);
    return getBalance(q, userId);
  });
}

/** Background safety net: end calls whose paid time ran out even if no heartbeat arrives. */
export async function sweep(db: Database, now: number): Promise<number> {
  const rows = await db.query<{ id: number; caller_id: number }>(
    "SELECT id, caller_id FROM pulse.calls WHERE status = 'active'",
  );
  for (const r of rows) {
    await db.tx(async (q) => {
      await lockUser(q, r.caller_id);
      const call = (await q.query<CallRow>('SELECT * FROM pulse.calls WHERE id = $1 FOR UPDATE', [r.id]))[0];
      if (call) await settle(q, call, now);
    });
  }
  return rows.length;
}

// ---------------------------------------------------------------- what the client sees

export interface CallView {
  id: number;
  listener_id: number;
  status: 'active' | 'ended';
  end_reason: string | null;
  started_at: number;
  ended_at: number | null;
  elapsed_seconds: number;
  billed_minutes: number;
  charged_total: number;
  balance: number;
  paid_until: number;
  paid_seconds_remaining: number;
  server_time: number;
}

/** All numbers here are computed on the server; the client only displays them. */
export async function toView(db: Database, call: CallRow, now: number): Promise<CallView> {
  const balance = (await db.query<{ balance: number }>('SELECT balance FROM pulse.users WHERE id = $1', [call.caller_id]))[0]!
    .balance;
  const endRef = call.ended_at ?? now;
  const paidUntil = call.started_at + call.billed_minutes * MINUTE_MS;
  return {
    id: call.id,
    listener_id: call.listener_id,
    status: call.status,
    end_reason: call.end_reason,
    started_at: call.started_at,
    ended_at: call.ended_at,
    elapsed_seconds: Math.max(0, Math.floor((endRef - call.started_at) / 1000)),
    billed_minutes: call.billed_minutes,
    charged_total: call.billed_minutes * RATE_PER_MINUTE,
    balance,
    paid_until: paidUntil,
    paid_seconds_remaining: call.status === 'active' ? Math.max(0, Math.ceil((paidUntil - now) / 1000)) : 0,
    server_time: now,
  };
}
