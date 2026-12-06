# NOTES

## Key design decisions

1. **One billing function.** `settle()` in `backend/src/billing.ts` is the only code that debits a wallet. Start, heartbeat, end, wallet reads, top-ups and the background sweeper all call it, so there is a single rule: `minutes_due = floor(elapsed/60s) + 1` using the server clock, and charge only `minutes_due - billed_minutes`.
2. **Idempotent by construction, not by guarding.** A duplicate heartbeat is harmless because the amount charged is a *difference* against `billed_minutes`, not "one charge per heartbeat". A unique index on `(call_id, minute_no)` backs this up in the database.
3. **The database enforces the invariants.** `balance >= 0` (CHECK), one active call per caller and per listener (partial unique indexes), one charge per call-minute (unique index). An application bug cannot violate them silently.
4. **Row lock on the caller for every money operation.** All operations start with `SELECT ... FOR UPDATE` on the caller's user row, then touch the call. One fixed lock order means no deadlocks, and concurrent requests for the same caller are serialized.
5. **Lazy evaluation plus a sweeper.** Billing is computed from timestamps when anyone touches the call, so correctness does not depend on timers. A 5s sweeper just makes the server end exhausted calls promptly.
6. **Auto-end means "when paid time runs out".** With ₹2 the call runs 2 full minutes and ends at exactly 120s. I did not end it at the instant the balance hit 0, because that would cut off a minute the user already paid for.
7. **First minute debited on connect.** A ₹0 caller cannot start. Simpler than a hold-and-release.
8. **Injectable clock.** `createApp({ now })` lets tests jump time, so billing tests run in milliseconds with no sleeps.
9. **Real Postgres in tests, for free.** Tests use PGlite (Postgres compiled to WASM) behind the same small `Database` interface as the production `pg` pool, so constraints, `FOR UPDATE` syntax and partial indexes are tested against real Postgres semantics with no server and no cost.
10. **Supabase safety.** Tables are in a private `pulse` schema (not exposed by Supabase's public REST API) with RLS enabled. All SQL is schema-qualified, so it works through any Supabase pooler mode. Session tokens are stored as SHA-256 hashes.
11. **The app is a display.** It shows the balance, elapsed time and paid time returned by the server. Between responses it only smooths the on-screen timer; it never decides a charge. The 15s heartbeat and a 2s poll run in the ViewModel, so the screen also follows a server-side auto-end.

## One thing the AI got wrong that I fixed

I used an AI assistant to write most of the code. The bug I want to point out is in the top-up endpoint.

The first version of `POST /wallet/topups` just added the money to the wallet, nothing else. That looks fine, but my billing is "lazy": the server only works out what a call owes when something touches it (a heartbeat, an end, or the 5-second sweeper). So picture this: a caller has Rs 2, the call runs out of paid time at 2:00, and nobody sends a heartbeat for a while. If they top up Rs 5 at 3:00, the endpoint adds the money first, and the next settle sees a wallet with enough money and charges for minutes 3 and 4 as if the call had never needed to stop. The user gets billed for time after the call should already have ended, and the call keeps going when the rule says it must auto-end at zero.

I found it because I wrote a test for this exact case ("a late top-up cannot pay for dead minutes"). It failed: I got 402 where I expected 201. I did not spot it by reading the code, the test caught it.

The fix: in `topUp()` in `backend/src/billing.ts`, settle the caller's active call first (end it if its paid time is over), and only then credit the wallet. I applied the same "settle first" rule when the wallet balance is read, so the app never shows a number that is out of date. Both run under the same lock on the user's row, so a heartbeat arriving at the same moment cannot sneak in between.

What I took from it: with lazy billing, any code that changes the balance has to settle first, otherwise the order of operations decides who pays for what.

## Known limits

- No heartbeat timeout: an app that vanishes with money left keeps being billed until the wallet empties.
- The login token is held in memory only, so the app asks for login again after it is closed.
- Plain HTTP is allowed in the Android build for the LAN or emulator backend (`network_security_config.xml`). A real deployment would use HTTPS.
- PGlite is single-connection, so tests do not exercise true multi-connection concurrency.
