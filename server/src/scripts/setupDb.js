/**
 * Create the tables (server/db/schema.sql) in the database at DATABASE_URL.
 *
 *   npm run db:setup        (from the project root)
 *
 * Safe to re-run: everything in the schema is "if not exists" or repeatable,
 * so existing tables and their rows are left alone.
 */
import { connectDb, disconnectDb, applySchema } from '../db.js';

await connectDb();
await applySchema();
console.log('Database tables are ready.');
await disconnectDb();
