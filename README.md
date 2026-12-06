# Pulse

A small paid audio-call app: a caller spends wallet credits to talk to a listener, billed per minute.
Media is mocked (no WebRTC or audio vendor). **The server is the source of truth for balance and billing**; the app only displays what the server returns.

**Chosen track: Android, native Kotlin + Jetpack Compose** (no Mac available).

| Part | Tech |
|---|---|
| `android/` | Kotlin, Jetpack Compose (Material 3), OkHttp, kotlinx.serialization |
| `backend/` | Node.js, Express 5, TypeScript, `pg` |
| Database | PostgreSQL on Supabase (free tier). Tests use PGlite, a real Postgres engine running in-process |

## Quick start

You need: Node 22 or newer. To build the app: JDK 17 and the Android SDK (or Android Studio).

### 1. Backend

```powershell
cd backend
npm install
npm start
```

With no `DATABASE_URL` the server uses an **in-memory Postgres (PGlite)** so you can try everything immediately. Data is lost on restart. To use Supabase, see the next section.

### 2. Supabase (PostgreSQL)

1. In the Supabase dashboard open your project, then **Project Settings → Database → Connection string → Session pooler**. Use the **pooler** string. The direct `db.<ref>.supabase.co` host is IPv6-only on the free plan and often unreachable from home networks.
2. Copy `backend/.env.example` to `backend/.env` and paste the string into `DATABASE_URL` (with your database password). `.env` is git-ignored: never commit it.
3. Create the schema and seed data (also done automatically on every server start; it is idempotent):

   ```powershell
   cd backend
   npm run migrate
   npm start
   ```

All tables live in a dedicated **`pulse` schema**, which Supabase's public REST API does not expose, with Row Level Security enabled as a second layer. The backend connects as the database owner. The SQL is in [`backend/migrations/001_init.sql`](backend/migrations/001_init.sql); you can also paste it into the Supabase SQL editor.

> Free-tier Supabase projects pause after about a week of inactivity. If the server cannot connect, restore the project in the dashboard.

### 3. Android app

```powershell
cd android
.\gradlew.bat assembleDebug          # builds android\app\build\outputs\apk\debug\app-debug.apk
```

`android/local.properties` must contain `sdk.dir=<path to your Android SDK>` (Android Studio creates it for you). Or just open the `android` folder in Android Studio and press Run.

**Run on an emulator:** the app defaults to `http://10.0.2.2:3000` (the host PC).

**Run on a real phone (USB debugging on):**

```powershell
adb install -r android\app\build\outputs\apk\debug\app-debug.apk
adb reverse tcp:3000 tcp:3000
```

Then on the login screen set **Server URL** to `http://localhost:3000`. `adb reverse` tunnels the phone's port 3000 to your PC over USB, so no Wi-Fi or firewall setup is needed. Alternative without USB: put the phone on the same Wi-Fi and use `http://<PC-LAN-IP>:3000` (allow Node through Windows Firewall).

## Test accounts

| Who | Phone | Notes |
|---|---|---|
| Seeded caller | `+910000000001` | starts with **₹0** |
| Seeded listener | "Asha" (id `2`, phone `+910000000002`) | auto-accepts calls |

**OTP (mock SMS):** no real SMS is sent. The code is returned in the `dev_code` field of `POST /auth/otp/request`, shown on the app's login screen, and logged to the server console. Set `EXPOSE_DEV_OTP=false` to hide it from the response. A code expires after 5 minutes, is single use, and locks after 5 wrong attempts. Any other phone number that logs in is created as a caller with ₹0.

## How to top up

In the app, tap **+ ₹2**, **+ ₹5** or **+ ₹10** on the home screen. Or by API:

```powershell
curl.exe -X POST http://localhost:3000/wallet/topups -H "authorization: Bearer <token>" -H "content-type: application/json" -d "{\"amount\":5}"
```

A top-up is a mock payment that credits immediately (whole rupees, 1 to 10000). A real system would credit on a signed payment-provider webhook.

## Run the tests

```powershell
cd backend
npm test              # 16 tests
npm run typecheck

cd ..\android
.\gradlew.bat testDebugUnitTest      # 6 tests
```

The backend tests use a fake clock, so "a 61-second call" runs instantly, and a fresh in-process Postgres (PGlite) per test, so they need no server, no network and no cost. The two required tests are the first two in `backend/test/pulse.test.ts`:

1. **A double heartbeat in the same minute results in only one charge.**
2. **The call auto-ends at zero balance, with no extra debit.**

Also covered: a 61s call bills ₹2; a double-tapped Start creates one call; an empty wallet cannot start a call; a late top-up cannot pay for already-expired minutes; a busy listener; OTP expiry, reuse and lockout; top-up validation; call ownership; and that the database itself refuses a second active call per caller and a negative balance.

The Android tests check that the client parses and displays the server's numbers (against a mock server) and surfaces server errors.

## Billing rules and the choices I made

- **Rate:** ₹1 per *started* minute. `minutes_due = floor(elapsed / 60s) + 1`, with elapsed measured by the **server clock**. A 61-second call bills ₹2. Exactly 60.0s counts as the start of minute 2.
- **First minute: debited on connect** (instead of holding ₹1). A caller with ₹0 cannot start a call (HTTP 402). This needs no hold-and-release step.
- **Heartbeat:** charges only `minutes_due - billed_minutes`, a difference, not "one charge per heartbeat". Two heartbeats in the same minute find nothing new to charge. The charge is also protected by a unique index on `(call_id, minute_no)`.
- **Auto-end at zero:** if the wallet cannot pay for the next started minute, the call ends exactly when the already-paid time runs out (`started_at + billed_minutes * 60s`), with `end_reason = balance_exhausted`. With ₹2 a call runs 2 minutes. No extra debit; the balance never goes negative (the database also enforces `balance >= 0`). A background sweeper (every 5s) ends such calls even if the app has disappeared, and any request that touches the call settles it first.
- **Start is double-tap safe:** the app ignores a second tap while one is in flight, the server returns the existing call for a repeat Start (HTTP 200 instead of 201, no extra charge), and a partial unique index allows only one active call per caller.
- **Concurrency:** every money operation first locks the caller's user row (`SELECT ... FOR UPDATE`), so concurrent heartbeats, starts, ends and top-ups for one caller run one at a time.
- **Top-up during a call:** the active call is settled *before* crediting, so money cannot retroactively pay for minutes the call had already run out of funds for.
- **Not implemented (optional items, cut first):** refresh tokens, payment webhooks, listener search or pagination, scaling note, foreground-service write-up. Also not implemented: a heartbeat timeout (an app that vanishes with money left keeps being billed until the wallet empties or the call ends), and persisting the login token on the device (the app asks you to log in again after it is closed; an unfinished call is resumed from the server after login).

## API

All routes except `/health` and the two auth routes need `Authorization: Bearer <token>`. Errors are `{ "error": "<code>", "message": "..." }`.

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/health` | | `{ok}` |
| POST | `/auth/otp/request` | `{phone}` | `{ok, expires_in_seconds, dev_code}` |
| POST | `/auth/otp/verify` | `{phone, code}` | `{token, user}` |
| GET | `/wallet` | | `{balance, currency, active_call_id}` |
| POST | `/wallet/topups` | `{amount}` | `{balance}` (201) |
| GET | `/listeners` | | `{listeners:[{id,name,available}]}` (added; the app needs the listener id) |
| POST | `/calls` | `{listener_id}` | call view (201 new, 200 existing active call) |
| GET | `/calls/:id` | | call view |
| POST | `/calls/:id/heartbeat` | | call view (sent about every 15s) |
| POST | `/calls/:id/end` | | call view (idempotent) |

Call view: `{id, listener_id, status, end_reason, started_at, ended_at, elapsed_seconds, billed_minutes, charged_total, balance, paid_until, paid_seconds_remaining, server_time}`. `end_reason` is `user_ended` or `balance_exhausted`.

Status codes: 400 validation, 401 unauthorized or bad OTP, 402 insufficient balance, 404 unknown or not-yours call, 409 already in a call or listener busy, 429 too many OTP attempts.

## Project layout

```
backend/migrations/001_init.sql   schema, constraints, seed data
backend/src/billing.ts            all money logic (settle() is the only place that charges)
backend/src/app.ts                Express routes and auth
backend/src/db.ts                 pg (Supabase) and PGlite (tests) behind one small interface
backend/src/server.ts             boot + background sweeper
backend/test/                     tests with an injectable clock
android/app/src/main/java/com/pulse/app/
    PulseViewModel.kt             state, heartbeat loop (15s), poll loop
    Screens.kt                    login, home/wallet, in-call screens (Compose)
    data/ApiClient.kt             HTTP client (never computes a charge)
```

## What has and has not been verified

- Verified: 16 backend tests pass; the server boots and the full flow was exercised over real HTTP; the Android app compiles to an APK and its 6 unit tests pass.
- Verified on an Android 15 emulator (Pixel 6 image) against the local backend: OTP login, ₹0 wallet refusing a call ("Top up your wallet to start a call"), +₹2 top-up, a double-tapped Call creating one call and one ₹1 charge, minute 2 charged at 60s, the server ending the call at 02:00 with "Call ended: balance reached zero", charged ₹2, balance ₹0, and a hang-up at 01:06 ("You hung up", charged ₹2).
- Verified against a real Supabase project (session pooler): migration, seed data, OTP login, a refused call at ₹0, top-up, two parallel Start requests (201 + 200, one call, one ₹1 charge) and three parallel heartbeats (no extra charge), then hang-up.
- Not verified by me: a physical phone. The SQL is plain PostgreSQL and runs unchanged on PGlite, which is a real Postgres build.
- Not exercised by the automated tests: true multi-connection concurrency (PGlite is single-connection). It was only checked by hand against Supabase, as above. Protection against concurrent requests relies on the row lock plus the unique indexes, which are standard Postgres behaviour.

See [`DEMO.md`](DEMO.md) for the demo-video script and [`NOTES.md`](NOTES.md) for design decisions.
