/** The admin portal's API: doctors, patients, sessions, appointments, logs. */
import { Router } from 'express';
import {
    query, one, run, exists, isUniqueViolation,
} from '../db.js';
import { requireRole } from '../middleware/auth.js';
import { httpError, isId, str } from '../lib/http.js';
import { today } from '../lib/dates.js';
import { validateSessionInput, createSession, listSessions } from '../lib/schedules.js';
import { hashPassword, verifyPassword } from './auth.js';
import { EMAIL_PATTERN, MIN_PASSWORD_LENGTH } from '../../../shared/constants.js';

const router = Router();
router.use(requireRole('admin'));

/** Appointments matching `where`, with patient, doctor and specialty names. */
function appointmentRows(where, params, order) {
    return query(
        `select a.id, p.name as patient_name, d.name as doctor_name, sp.name as specialty,
                a.date, a.start_time as start, a.end_time as "end", a.status
         from appointments a
         join patients p on p.id = a.patient_id
         join doctors d on d.id = a.doctor_id
         join specialties sp on sp.id = d.specialty_id
         where ${where}
         order by ${order}`,
        params,
    );
}

/** Session rows for the admin tables. */
async function sessionRows(where, params, order) {
    const rows = await listSessions(where, params, order);
    return rows.map((s) => ({
        id: String(s.id),
        date: s.date,
        doctorName: s.doctorName,
        totalSlots: s.totalSlots,
        bookedSlots: s.bookedSlots,
        start: s.start,
        end: s.end,
    }));
}

// ---- Dashboard -----------------------------------------------------------

router.get('/dashboard', async (req, res) => {
    const now = today();
    const totals = await one(
        `select (select count(*)::int from doctors) as doctors,
                (select count(*)::int from patients) as patients,
                (select count(*)::int from specialties) as specialties,
                (select count(*)::int from appointments) as appointments,
                (select count(*)::int from appointments where date >= $1) as upcoming`,
        [now],
    );
    res.json({
        today: now,
        email: req.user.email,
        totals,
        nextAppointments: await appointmentRows('a.date >= $1', [now], 'a.date, a.start_time limit 6'),
        nextSessions: await sessionRows('s.date >= $1', [now], 's.date, start limit 6'),
    });
});

// ---- Doctors -------------------------------------------------------------

router.get('/specialties', async (req, res) => {
    res.json({ specialties: await query('select id, name from specialties order by name') });
});

router.get('/doctors', async (req, res) => {
    const doctors = await query(
        `select d.id, d.name, d.email, d.contact, d.address, d.nmc,
                d.specialty_id, sp.name as specialty
         from doctors d join specialties sp on sp.id = d.specialty_id
         order by d.name`,
    );
    res.json({ doctors });
});

const DOCTOR_EMAIL_TAKEN = 'A doctor with this email address already exists.';

router.post('/doctors', async (req, res) => {
    const values = {
        name: str(req.body.name),
        email: str(req.body.email).toLowerCase(),
        contact: str(req.body.contact),
        address: str(req.body.address),
        nmc: str(req.body.nmc),
        specialtyId: str(req.body.specialtyId),
    };
    const password = typeof req.body.password === 'string' ? req.body.password : '';

    const errors = [];
    if (Object.values(values).includes('') || password === '') errors.push('Please fill in every field.');
    if (values.email && !EMAIL_PATTERN.test(values.email)) errors.push('Please enter a valid email address.');
    if (password && password.length < MIN_PASSWORD_LENGTH) errors.push(`The password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    if (values.specialtyId && (!isId(values.specialtyId) || !(await exists('select 1 from specialties where id = $1', [values.specialtyId])))) {
        errors.push('Please choose a specialty.');
    }
    if (!errors.length && await exists('select 1 from doctors where email = $1', [values.email])) {
        errors.push(DOCTOR_EMAIL_TAKEN);
    }
    if (errors.length) throw httpError(422, 'The doctor could not be added.', { errors });

    try {
        await run(
            `insert into doctors (name, email, contact, address, nmc, specialty_id, password)
             values ($1, $2, $3, $4, $5, $6, $7)`,
            [values.name, values.email, values.contact, values.address, values.nmc, values.specialtyId, await hashPassword(password)],
        );
    } catch (err) {
        if (isUniqueViolation(err, 'doctors_email_key')) throw httpError(422, 'The doctor could not be added.', { errors: [DOCTOR_EMAIL_TAKEN] });
        throw err;
    }
    res.status(201).json({ ok: true });
});

router.put('/doctors/:id', async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'That doctor could not be found.');
    const values = {
        name: str(req.body.name),
        email: str(req.body.email).toLowerCase(),
        contact: str(req.body.contact),
        nmc: str(req.body.nmc),
        specialtyId: str(req.body.specialtyId),
    };
    if (!values.name || !values.contact || !values.nmc || !EMAIL_PATTERN.test(values.email)
        || !isId(values.specialtyId) || !(await exists('select 1 from specialties where id = $1', [values.specialtyId]))) {
        throw httpError(422, 'Please fill in every field with a valid email address.');
    }
    // Email addresses are unique across doctors.
    const taken = () => httpError(409, 'Another doctor already uses that email address, so nothing was changed.');
    if (await exists('select 1 from doctors where email = $1 and id <> $2', [values.email, req.params.id])) throw taken();
    let changed;
    try {
        changed = await run(
            'update doctors set name = $2, email = $3, contact = $4, nmc = $5, specialty_id = $6 where id = $1',
            [req.params.id, values.name, values.email, values.contact, values.nmc, values.specialtyId],
        );
    } catch (err) {
        if (isUniqueViolation(err, 'doctors_email_key')) throw taken();
        throw err;
    }
    if (!changed) throw httpError(404, 'That doctor could not be found.');
    res.json({ ok: true });
});

// The foreign keys remove the doctor's sessions, appointments, conversations
// and quick replies too (ON DELETE CASCADE).
router.delete('/doctors/:id', async (req, res) => {
    if (!isId(req.params.id) || !(await run('delete from doctors where id = $1', [req.params.id]))) {
        throw httpError(404, 'That doctor could not be found.');
    }
    res.json({ ok: true });
});

// ---- Patients ------------------------------------------------------------

router.get('/patients', async (req, res) => {
    const patients = await query(
        `select p.id, p.name, p.email, p.contact, p.address, p.dob,
                (select count(*)::int from appointments a where a.patient_id = p.id) as appointments
         from patients p
         order by p.name`,
    );
    res.json({ patients });
});

// Removes the patient's appointments, heart checks and conversations too.
router.delete('/patients/:id', async (req, res) => {
    if (!isId(req.params.id) || !(await run('delete from patients where id = $1', [req.params.id]))) {
        throw httpError(404, 'That patient could not be found.');
    }
    res.json({ ok: true });
});

// ---- Sessions ------------------------------------------------------------

router.get('/sessions', async (req, res) => {
    const now = today();
    res.json({ today: now, sessions: await sessionRows('s.date >= $1', [now], 's.date, start') });
});

router.get('/doctor-options', async (req, res) => {
    res.json({
        doctors: await query(
            'select d.id, d.name, sp.name as specialty from doctors d join specialties sp on sp.id = d.specialty_id order by d.name',
        ),
    });
});

router.post('/sessions', async (req, res) => {
    const input = { doctorId: req.body.doctorId, date: req.body.date, startTime: req.body.startTime, slots: req.body.slots };
    const errors = await validateSessionInput(input);
    if (errors.length) throw httpError(422, 'This session could not be created.', { errors });
    try {
        await createSession(input);
    } catch (err) {
        if (isUniqueViolation(err, 'schedules_one_per_day')) {
            throw httpError(422, 'This session could not be created.', { errors: [`That doctor already has a session on ${input.date}.`] });
        }
        throw err;
    }
    res.status(201).json({ ok: true });
});

// Allowed even with bookings (doctors are told to ask the admin); the
// session's slots and appointments are deleted with it (ON DELETE CASCADE).
router.delete('/sessions/:id', async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'That session could not be found.');
    // One statement: count the bookings, then delete. A data-modifying "with"
    // runs against the same snapshot, so the count is of what was removed.
    const result = await one(
        `with gone as (delete from schedules where id = $1 returning id)
         select (select count(*)::int from gone) as deleted,
                (select count(*)::int from appointments where schedule_id = $1) as cancelled_appointments`,
        [req.params.id],
    );
    if (!result.deleted) throw httpError(404, 'That session could not be found.');
    res.json({ deleted: true, cancelledAppointments: result.cancelledAppointments });
});

// ---- Appointments and logs -----------------------------------------------

router.get('/appointments', async (req, res) => {
    const now = today();
    res.json({ today: now, appointments: await appointmentRows('a.date >= $1', [now], 'a.date, a.start_time') });
});

router.get('/logs', async (req, res) => {
    const now = today();
    res.json({
        today: now,
        appointments: await appointmentRows('a.date < $1', [now], 'a.date desc, a.start_time desc'),
        sessions: await sessionRows('s.date < $1', [now], 's.date desc'),
    });
});

// ---- Own password --------------------------------------------------------

router.put('/password', async (req, res) => {
    const current = typeof req.body.current === 'string' ? req.body.current : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const confirm = typeof req.body.confirm === 'string' ? req.body.confirm : '';

    if (!current || !password || !confirm) throw httpError(422, 'Please fill in all three password fields.');
    if (password !== confirm) throw httpError(422, 'The two new passwords did not match.');
    if (password.length < MIN_PASSWORD_LENGTH) throw httpError(422, `The new password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    if (!(await verifyPassword(current, req.user.password))) {
        throw httpError(422, 'Your current password was not correct, so nothing was changed.');
    }
    await run('update admins set password = $1 where id = $2', [await hashPassword(password), req.user.id]);
    res.json({ ok: true });
});

export default router;
