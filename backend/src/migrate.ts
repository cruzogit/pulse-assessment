import { PgDatabase, migrate } from './db.ts';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('Set DATABASE_URL in backend/.env first (see .env.example).');
  process.exit(1);
}
const db = new PgDatabase(url);
await migrate(db);
console.log('Migration applied: schema "pulse" is ready (tables, indexes, seed data).');
await db.close();
