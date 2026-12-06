import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Database } from './db.ts';
import {
  HttpError,
  endCall,
  getWallet,
  heartbeat,
  readCall,
  startCall,
  toView,
  topUp,
  type CallRow,
} from './billing.ts';

export const OTP_TTL_MS = 5 * 60_000;
export const OTP_MAX_ATTEMPTS = 5;
export const MAX_TOPUP = 10_000;

export interface AppOptions {
  db: Database;
  /** Injectable clock so tests can fast-forward time. */
  now?: () => number;
  /** Mock SMS: return the OTP in the response as `dev_code`. Turn off outside development. */
  exposeDevOtp?: boolean;
}

interface User {
  id: number;
  phone: string;
  name: string;
  role: 'caller' | 'listener';
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function validPhone(v: unknown): string {
  if (typeof v !== 'string' || !/^\+?\d{10,15}$/.test(v.trim())) {
    throw new HttpError(400, 'invalid_phone', 'phone must be 10-15 digits, optional leading +');
  }
  return v.trim();
}

export function createApp(opts: AppOptions): Express {
  const { db } = opts;
  const now = opts.now ?? Date.now;
  const exposeDevOtp = opts.exposeDevOtp ?? true;
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '10kb' }));

  // Minimal CORS for browser-based tooling during development.
  app.use((req, res, next) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type, authorization');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return void res.sendStatus(204);
    next();
  });

  async function auth(req: Request): Promise<User> {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) throw new HttpError(401, 'unauthorized');
    const rows = await db.query<User>(
      `SELECT u.id, u.phone, u.name, u.role FROM pulse.sessions s
       JOIN pulse.users u ON u.id = s.user_id WHERE s.token_hash = $1`,
      [sha256(token)],
    );
    if (!rows[0]) throw new HttpError(401, 'unauthorized');
    return rows[0];
  }

  const body = (req: Request): Record<string, unknown> => (req.body ?? {}) as Record<string, unknown>;
  const view = (call: CallRow) => toView(db, call, now());

  app.get('/health', async (_req, res) => {
    await db.query('SELECT 1');
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ Auth (mock SMS)

  app.post('/auth/otp/request', async (req, res) => {
    const phone = validPhone(body(req).phone);
    // Mock SMS: nothing is sent. The code is logged, and returned in `dev_code` in development.
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await db.query(
      `INSERT INTO pulse.otps (phone, code, expires_at, attempts) VALUES ($1, $2, $3, 0)
       ON CONFLICT (phone) DO UPDATE SET code = EXCLUDED.code, expires_at = EXCLUDED.expires_at, attempts = 0`,
      [phone, code, now() + OTP_TTL_MS],
    );
    console.log(`[mock-sms] OTP for ${phone}: ${code}`);
    res.json({ ok: true, expires_in_seconds: OTP_TTL_MS / 1000, ...(exposeDevOtp ? { dev_code: code } : {}) });
  });

  app.post('/auth/otp/verify', async (req, res) => {
    const phone = validPhone(body(req).phone);
    const code = typeof body(req).code === 'string' ? (body(req).code as string).trim() : '';

    const result = await db.tx(async (q) => {
      const otp = (
        await q.query<{ code: string; expires_at: number; attempts: number }>(
          'SELECT code, expires_at, attempts FROM pulse.otps WHERE phone = $1 FOR UPDATE',
          [phone],
        )
      )[0];
      if (!otp || otp.expires_at < now()) {
        throw new HttpError(
          401,
          'otp_expired',
          'No valid code for this number (expired, already used, or sent to a different number). Request a new code.',
        );
      }
      if (otp.attempts >= OTP_MAX_ATTEMPTS) throw new HttpError(429, 'too_many_attempts', 'Request a new code');
      if (!safeEqual(otp.code, code)) {
        await q.query('UPDATE pulse.otps SET attempts = attempts + 1 WHERE phone = $1', [phone]);
        return { wrong: true as const };
      }
      await q.query('DELETE FROM pulse.otps WHERE phone = $1', [phone]); // single use

      // First login for an unknown number creates a caller with a zero balance.
      await q.query(
        "INSERT INTO pulse.users (phone, name, role, balance) VALUES ($1, $1, 'caller', 0) ON CONFLICT (phone) DO NOTHING",
        [phone],
      );
      const user = (await q.query<User>('SELECT id, phone, name, role FROM pulse.users WHERE phone = $1', [phone]))[0]!;
      const token = randomBytes(32).toString('hex');
      await q.query('INSERT INTO pulse.sessions (token_hash, user_id, created_at) VALUES ($1, $2, $3)', [
        sha256(token),
        user.id,
        now(),
      ]);
      return { wrong: false as const, token, user };
    });

    // The failed-attempt counter is committed above; the error is raised after the transaction.
    if (result.wrong) throw new HttpError(401, 'otp_invalid', 'Incorrect code');
    res.json({ token: result.token, user: result.user });
  });

  // ------------------------------------------------------------ Wallet

  app.get('/wallet', async (req, res) => {
    const user = await auth(req);
    const w = await getWallet(db, user.id, now());
    res.json({ balance: w.balance, currency: 'INR', active_call_id: w.active_call_id });
  });

  app.post('/wallet/topups', async (req, res) => {
    const user = await auth(req);
    const amount = body(req).amount;
    if (!Number.isInteger(amount) || (amount as number) < 1 || (amount as number) > MAX_TOPUP) {
      throw new HttpError(400, 'invalid_amount', `amount must be a whole number 1-${MAX_TOPUP}`);
    }
    // Mock payment: credits immediately. A real system would credit on a signed provider webhook.
    const balance = await topUp(db, user.id, amount as number, now());
    res.status(201).json({ balance, currency: 'INR' });
  });

  // ------------------------------------------------------------ Listeners

  app.get('/listeners', async (req, res) => {
    await auth(req);
    const rows = await db.query<{ id: number; name: string; available: boolean }>(
      `SELECT u.id, u.name,
              NOT EXISTS (SELECT 1 FROM pulse.calls c WHERE c.listener_id = u.id AND c.status = 'active') AS available
       FROM pulse.users u WHERE u.role = 'listener' ORDER BY u.id`,
    );
    res.json({ listeners: rows });
  });

  // ------------------------------------------------------------ Calls

  app.post('/calls', async (req, res) => {
    const user = await auth(req);
    const listenerId = body(req).listener_id;
    if (!Number.isSafeInteger(listenerId)) throw new HttpError(400, 'invalid_listener_id');
    const { call, created } = await startCall(db, user.id, listenerId as number, now());
    // 201 for a new call; 200 when a double tap returned the call that already exists.
    res.status(created ? 201 : 200).json(await view(call));
  });

  const callId = (req: Request) => Number(req.params.id);

  app.get('/calls/:id', async (req, res) => {
    const user = await auth(req);
    res.json(await view(await readCall(db, user.id, callId(req), now())));
  });

  app.post('/calls/:id/heartbeat', async (req, res) => {
    const user = await auth(req);
    res.json(await view(await heartbeat(db, user.id, callId(req), now())));
  });

  app.post('/calls/:id/end', async (req, res) => {
    const user = await auth(req);
    res.json(await view(await endCall(db, user.id, callId(req), now())));
  });

  // ------------------------------------------------------------ Errors

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      return void res.status(err.status).json({ error: err.code, message: err.message });
    }
    const e = err as { status?: number; type?: string };
    if (e.status && e.status >= 400 && e.status < 500) {
      return void res.status(e.status).json({ error: 'bad_request', message: e.type ?? 'Bad request' });
    }
    console.error(err);
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}
