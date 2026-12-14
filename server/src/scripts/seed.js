/**
 * First-run data: the doctor specialties and an admin account.
 *
 *   npm run db:setup        (create the tables first)
 *   npm run seed            (from the project root)
 *
 * Safe to re-run: specialties are added only if missing, and the admin is
 * created only when there is no admin yet. Set ADMIN_EMAIL / ADMIN_PASSWORD
 * in server/.env to choose the admin's sign-in; change the password after
 * the first sign-in (Dashboard -> Your account).
 */
import bcrypt from 'bcryptjs';
import {
    connectDb, disconnectDb, one, run, exists,
} from '../db.js';

const SPECIALTIES = [
    'General Physician', 'Cardiologist', 'Neurologist', 'Orthopedist', 'Dermatologist',
    'Pediatrician', 'Gynecologist', 'Psychiatrist', 'Ophthalmologist', 'ENT Specialist',
];

await connectDb();

// "on conflict do nothing": a name that is already there is skipped.
await run(
    'insert into specialties (name) select unnest($1::text[]) on conflict (name) do nothing',
    [SPECIALTIES],
);
console.log(`Specialties: ${(await one('select count(*)::int as n from specialties')).n}`);

if (await exists('select 1 from admins')) {
    console.log('An admin account already exists; left unchanged.');
} else {
    const email = (process.env.ADMIN_EMAIL || 'admin@doctorproject.com').toLowerCase();
    const password = process.env.ADMIN_PASSWORD || 'admin123';
    await run('insert into admins (email, password) values ($1, $2)', [email, await bcrypt.hash(password, 10)]);
    console.log(`Admin created: ${email} / ${password}  (change this password after signing in)`);
}

await disconnectDb();
