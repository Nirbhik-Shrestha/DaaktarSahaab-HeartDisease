/**
 * Sign in, sign up (patients), sign out, and password reset for all roles.
 *
 *   GET  /api/auth/me
 *   POST /api/auth/:role/login             {email, password}
 *   POST /api/auth/patient/register        {name, email, password, contact, address, dob}
 *   POST /api/auth/logout
 *   POST /api/auth/:role/forgot            {email}
 *   GET  /api/auth/:role/reset/:token      is the link still valid?
 *   POST /api/auth/:role/reset             {token, password, confirm}
 */
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'node:crypto';
import {
    ACCOUNT_TABLES, one, run, exists, isUniqueViolation,
} from '../db.js';
import { signIn, signOut, currentAccount, accountSummary } from '../middleware/auth.js';
import { httpError, str } from '../lib/http.js';
import { today, isValidDate } from '../lib/dates.js';
import { config } from '../config.js';
import {
    NAME_PATTERN, PHONE_PATTERN, EMAIL_PATTERN, PHONE_MESSAGE, MIN_PASSWORD_LENGTH,
} from '../../../shared/constants.js';

const router = Router();
const RESET_TTL_MS = 30 * 60 * 1000;
const ROLE_LABEL = { patient: 'patient account', doctor: 'doctor account', admin: 'account' };

/** The account table for a role in the URL; unknown roles are a 404. */
function tableFor(role) {
    const table = Object.hasOwn(ACCOUNT_TABLES, role) ? ACCOUNT_TABLES[role] : null;
    if (!table) throw httpError(404, 'Not found.');
    return table;
}

export const hashPassword = (password) => bcrypt.hash(password, 10);

/** Accounts migrated from PHP have $2y$ hashes; bcrypt treats them as $2b$. */
export function verifyPassword(password, hash) {
    if (!hash) return Promise.resolve(false);
    return bcrypt.compare(String(password), hash.replace(/^\$2y\$/, '$2b$'));
}

const DUPLICATE_EMAIL = 'An account with this email already exists. Try signing in instead.';
const DUPLICATE_PHONE = 'An account with this phone number already exists.';

const hashToken = (token) => createHash('sha256').update(token).digest('hex');

router.get('/me', async (req, res) => {
    const current = await currentAccount(req);
    res.json({ user: current ? accountSummary(current.role, current.account) : null });
});

router.post('/logout', (req, res) => {
    signOut(res);
    res.json({ ok: true });
});

router.post('/patient/register', async (req, res) => {
    const name = str(req.body.name);
    const email = str(req.body.email).toLowerCase();
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const contact = str(req.body.contact);
    const address = str(req.body.address);
    const dob = str(req.body.dob);

    // The browser checks these too, but that is trivially bypassed.
    let error = null;
    if (!name || !NAME_PATTERN.test(name)) error = 'Please enter a valid name.';
    else if (!EMAIL_PATTERN.test(email)) error = 'Please enter a valid email address.';
    else if (password.length < MIN_PASSWORD_LENGTH) error = `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
    else if (!PHONE_PATTERN.test(contact)) error = PHONE_MESSAGE;
    else if (!address) error = 'Please enter your address.';
    else if (!isValidDate(dob) || dob > today()) error = 'Please enter a valid date of birth.';
    else if (await exists('select 1 from patients where email = $1', [email])) error = DUPLICATE_EMAIL;
    else if (await exists('select 1 from patients where contact = $1', [contact])) error = DUPLICATE_PHONE;
    if (error) throw httpError(422, error);

    let patient;
    try {
        patient = await one(
            `insert into patients (name, email, contact, address, dob, password)
             values ($1, $2, $3, $4, $5, $6) returning *`,
            [name, email, contact, address, dob, await hashPassword(password)],
        );
    } catch (err) {
        // Two sign-ups with the same details at the same moment: the unique
        // constraints let one through and stop the other here.
        if (isUniqueViolation(err, 'patients_email_key')) throw httpError(422, DUPLICATE_EMAIL);
        if (isUniqueViolation(err, 'patients_contact_key')) throw httpError(422, DUPLICATE_PHONE);
        throw err;
    }
    signIn(res, 'patient', patient);
    res.status(201).json({ user: accountSummary('patient', patient) });
});

router.post('/:role/login', async (req, res) => {
    const { role } = req.params;
    const table = tableFor(role);
    const email = str(req.body.email).toLowerCase();
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!email || !password) throw httpError(422, 'Please enter your email and password.');

    const account = await one(`select * from ${table} where email = $1`, [email]);
    if (!account || !(await verifyPassword(password, account.password))) {
        throw httpError(401, 'Wrong email or password. Please try again.');
    }
    signIn(res, role, account);
    res.json({ user: accountSummary(role, account) });
});

router.post('/:role/forgot', async (req, res) => {
    const { role } = req.params;
    const table = tableFor(role);
    const email = str(req.body.email).toLowerCase();
    if (!email) throw httpError(422, 'Please enter your email address.');

    const account = await one(`select id from ${table} where email = $1`, [email]);
    if (!account) {
        if (!config.showResetLinks) {
            // Production: do not reveal which addresses have accounts.
            return res.json({ message: 'If that address has an account, a reset link has been sent to it.' });
        }
        throw httpError(404, `No ${ROLE_LABEL[role]} found with that email address.`);
    }

    const token = randomBytes(32).toString('hex');
    await run(
        `update ${table} set reset_token_hash = $1, reset_token_expiry = $2 where id = $3`,
        [hashToken(token), new Date(Date.now() + RESET_TTL_MS), account.id],
    );

    const origin = req.get('origin') || config.clientOrigin;
    const resetUrl = `${origin}/${role}/forgot-password?token=${token}`;
    if (!config.showResetLinks) {
        // There is no email service yet; the link goes to the server log.
        console.log(`Password reset link for ${email} (${role}): ${resetUrl}`);
        return res.json({ message: 'If that address has an account, a reset link has been sent to it.' });
    }
    res.json({ message: 'A password-reset link has been generated.', resetUrl });
});

const isToken = (token) => typeof token === 'string' && /^[a-f\d]{64}$/.test(token);

router.get('/:role/reset/:token', async (req, res) => {
    const table = tableFor(req.params.role);
    const valid = isToken(req.params.token) && await exists(
        `select 1 from ${table} where reset_token_hash = $1 and reset_token_expiry > now()`,
        [hashToken(req.params.token)],
    );
    res.json({ valid });
});

router.post('/:role/reset', async (req, res) => {
    const table = tableFor(req.params.role);
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const confirm = typeof req.body.confirm === 'string' ? req.body.confirm : '';
    if (password !== confirm) throw httpError(422, 'Passwords do not match.');
    if (password.length < MIN_PASSWORD_LENGTH) throw httpError(422, `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);

    // Checking the token and using it up is one statement, so a link can
    // never be used twice, even by two requests at the same moment.
    const changed = isToken(req.body.token) && await run(
        `update ${table} set password = $1, reset_token_hash = null, reset_token_expiry = null
         where reset_token_hash = $2 and reset_token_expiry > now()`,
        [await hashPassword(password), hashToken(req.body.token)],
    );
    if (!changed) throw httpError(410, 'This reset link is invalid or has expired.');
    res.json({ message: 'Your password was updated. You can sign in with it now.' });
});

export default router;
