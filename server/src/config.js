/** Settings, read once from the environment (server/.env; see .env.example). */
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const isProduction = process.env.NODE_ENV === 'production';

let jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
    if (isProduction) {
        throw new Error('JWT_SECRET must be set in production.');
    }
    // Development only: sign-ins last until the server restarts.
    jwtSecret = randomBytes(32).toString('hex');
    console.warn('JWT_SECRET is not set; using a random one. Everyone is signed out when the server restarts.');
}

export const config = {
    isProduction,
    port: Number(process.env.PORT) || 5000,
    // Postgres connection string. For Supabase on Vercel, use the transaction
    // pooler URI (Connect -> Transaction pooler, port 6543).
    databaseUrl: process.env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/daaktarsahab',
    // Optional: the server's CA certificate (PEM text), to verify the TLS link.
    databaseCa: process.env.DATABASE_CA ? process.env.DATABASE_CA.replace(/\\n/g, '\n') : null,
    // Serverless functions each hold their own pool, so keep them small there.
    databasePoolMax: Number(process.env.DATABASE_POOL_MAX) || (process.env.VERCEL ? 3 : 10),
    jwtSecret,
    // The demo has no email service, so the forgot-password page shows the
    // reset link on screen, as the PHP version did. Never do that in production.
    showResetLinks: process.env.SHOW_RESET_LINKS
        ? process.env.SHOW_RESET_LINKS === 'true'
        : !isProduction,
    // Origin used to build reset links (the React app's address).
    clientOrigin: process.env.CLIENT_ORIGIN || 'http://localhost:5173',
    clientDist: path.resolve(here, '..', '..', 'client', 'dist'),
};
