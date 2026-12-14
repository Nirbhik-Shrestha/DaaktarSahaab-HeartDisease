/**
 * The PostgreSQL connection (Supabase in production) and small query helpers.
 *
 * Every helper returns plain objects with camelCase keys, so the column
 * `risk_score` is read as `row.riskScore`. Ids (bigint) come back as strings,
 * which is what the API sends anyway; counts are cast to int in the SQL.
 */
import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { config } from './config.js';

const { Pool, types } = pg;

// DATE columns as the 'YYYY-MM-DD' text they hold, not a JS Date at local
// midnight (which would shift the day depending on the server's time zone).
types.setTypeParser(types.builtins.DATE, (value) => value);

let pool = null;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * Pool settings for a connection string. Remote databases need TLS. Set
 * DATABASE_CA to Supabase's CA certificate (Database settings -> SSL) to
 * verify the server; without it the link is encrypted but not verified.
 */
export function poolOptions(url) {
    const parsed = new URL(url);
    // pg would let ?sslmode= in the URL override the ssl option below.
    parsed.searchParams.delete('sslmode');
    const local = LOCAL_HOSTS.has(parsed.hostname);
    let ssl = false;
    if (!local) {
        ssl = config.databaseCa ? { ca: config.databaseCa, rejectUnauthorized: true } : { rejectUnauthorized: false };
    }
    return {
        connectionString: parsed.toString(),
        ssl,
        max: config.databasePoolMax,
        idleTimeoutMillis: 10_000,
        connectionTimeoutMillis: 10_000,
    };
}

export function getPool() {
    if (!pool) {
        pool = new Pool(poolOptions(config.databaseUrl));
        // An idle connection dropped by the server must not crash the process.
        pool.on('error', (err) => console.error('Database connection error:', err.message));
    }
    return pool;
}

/** Open the pool and check the database answers. */
export async function connectDb(url) {
    if (url && !pool) {
        pool = new Pool(poolOptions(url));
        pool.on('error', (err) => console.error('Database connection error:', err.message));
    }
    await getPool().query('select 1');
    return pool;
}

export async function disconnectDb() {
    if (pool) {
        const closing = pool;
        pool = null;
        await closing.end();
    }
}

const camel = (key) => key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
function camelRow(row) {
    const out = {};
    for (const key of Object.keys(row)) out[camel(key)] = row[key];
    return out;
}

/**
 * Run one statement. Values go in $1, $2… placeholders, never into the SQL
 * text itself, so user input cannot change the query (no SQL injection).
 */
export async function query(text, params = [], client = getPool()) {
    const result = await client.query(text, params);
    return result.rows.map(camelRow);
}

/** The first row, or null. */
export async function one(text, params, client) {
    return (await query(text, params, client))[0] ?? null;
}

/** Run a statement for its effect; returns how many rows it touched. */
export async function run(text, params = [], client = getPool()) {
    return (await client.query(text, params)).rowCount;
}

/** Does the query return any row? */
export async function exists(text, params, client) {
    const row = await one(`select exists(${text}) as found`, params, client);
    return row.found;
}

/**
 * Run fn(client) inside a transaction: every statement in it lands, or none.
 * Pass `client` to the helpers above so they use the same connection.
 */
export async function transaction(fn) {
    const client = await getPool().connect();
    try {
        await client.query('begin');
        const result = await fn(client);
        await client.query('commit');
        return result;
    } catch (err) {
        await client.query('rollback').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/** Was err a broken unique rule (optionally a named one)? */
export function isUniqueViolation(err, constraint) {
    return err?.code === '23505' && (!constraint || err.constraint === constraint);
}

const SCHEMA_FILE = new URL('../db/schema.sql', import.meta.url);

/** Create the tables (db/schema.sql). Safe to re-run: it only adds what is missing. */
export async function applySchema(client = getPool()) {
    await client.query(await readFile(SCHEMA_FILE, 'utf8'));
}

/** Account tables by sign-in role. */
export const ACCOUNT_TABLES = { patient: 'patients', doctor: 'doctors', admin: 'admins' };
