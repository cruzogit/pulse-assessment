import { createApp } from './app.ts';
import { sweep } from './billing.ts';
import { PgDatabase, PgliteDatabase, migrate, type Database } from './db.ts';

const port = Number(process.env.PORT ?? 3000);
const url = process.env.DATABASE_URL;

let db: Database;
if (url) {
  db = new PgDatabase(url);
  console.log('Database: PostgreSQL (DATABASE_URL)');
} else {
  db = new PgliteDatabase();
  console.warn(
    'DATABASE_URL is not set: using an in-memory Postgres (PGlite). Data is lost on restart.\n' +
      'Set DATABASE_URL in backend/.env to use Supabase (see .env.example).',
  );
}

await migrate(db);

const app = createApp({ db, exposeDevOtp: process.env.EXPOSE_DEV_OTP !== 'false' });

// Safety net: even if the client dies and stops sending heartbeats, calls whose paid time has
// run out are ended by the server.
setInterval(() => {
  sweep(db, Date.now()).catch((err) => console.error('sweep failed', err));
}, 5_000).unref();

app.listen(port, '0.0.0.0', () => {
  console.log(`Pulse backend listening on :${port}`);
  console.log('Seeded caller: +910000000001 (starts at ₹0)   Seeded listener: Asha (id 2)');
});
