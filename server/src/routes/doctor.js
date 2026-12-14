/**
 * The doctor portal's API. Every query is matched on the signed-in doctor's
 * id, never their name (two doctors may share a name).
 */
import { Router } from 'express';
import {
    query, one, run, exists, isUniqueViolation,
} from '../db.js';
import { requireRole } from '../middleware/auth.js';
import { httpError, isId } from '../lib/http.js';
import { today, ageOn } from '../lib/dates.js';
import { validateSessionInput, createSession, listSessions } from '../lib/schedules.js';
import { readingDetail } from '../lib/readings.js';
import { hashPassword, verifyPassword } from './auth.js';
import { MAX_NOTES_LENGTH, MIN_PASSWORD_LENGTH } from '../../../shared/constants.js';

const router = Router();
router.use(requireRole('doctor'));

const STATUSES = ['booked', 'completed', 'no_show'];

/**
 * This doctor's appointments matching `where` ($1 is the doctor's id), with
 * the patient, the reading shared with each, and the chat with that patient.
 */
function appointmentRows(where, params, order = 'a.date, a.start_time') {
    return query(
        `select a.id, p.id as patient_id, p.name as patient_name, p.dob as patient_dob,
                a.date, a.start_time as start, a.end_time as "end", a.status,
                a.doctor_notes, a.notes_updated_at,
                (select r.id from readings r where r.appointment_id = a.id order by r.id desc limit 1) as shared_reading_id,
                c.id as conversation_id
         from appointments a
         join patients p on p.id = a.patient_id
         left join conversations c on c.patient_id = a.patient_id and c.doctor_id = a.doctor_id
         where a.doctor_id = $1 and ${where}
         order by ${order}`,
        params,
    );
}

/** The row as the pages receive it (the patient's id stays on the server). */
const appointmentRow = ({ patientId, ...row }) => row;

// ---- Dashboard -----------------------------------------------------------

router.get('/dashboard', async (req, res) => {
    const did = req.user.id;
    const now = today();

    const rows = (await appointmentRows("a.date >= $2 and a.status = 'booked'", [did, now])).map(appointmentRow);

    // Past visits not yet marked completed or no-show.
    const { needsUpdate } = await one(
        "select count(*)::int as needs_update from appointments where doctor_id = $1 and date < $2 and status = 'booked'",
        [did, now],
    );

    // Upcoming sessions and how many of their slots are still free.
    const sessions = await listSessions('s.doctor_id = $1 and s.date >= $2', [did, now]);
    const freeSlots = sessions.reduce((sum, s) => sum + s.totalSlots - s.bookedSlots, 0);

    // Patients who have booked, most recent visit first.
    const patients = await query(
        `select p.id, p.name, max(a.date) as last_visit
         from appointments a join patients p on p.id = a.patient_id
         where a.doctor_id = $1
         group by p.id, p.name
         order by last_visit desc`,
        [did],
    );

    res.json({
        today: now,
        todayVisits: rows.filter((r) => r.date === now),
        nextVisits: rows.slice(0, 5),
        upcomingCount: rows.length,
        needsUpdate,
        sessionCount: sessions.length,
        freeSlots,
        patients,
    });
});

// ---- Appointments --------------------------------------------------------

router.get('/appointments', async (req, res) => {
    const now = today();
    const rows = (await appointmentRows('true', [req.user.id])).map(appointmentRow);
    res.json({
        upcoming: rows.filter((r) => r.date >= now),
        past: rows.filter((r) => r.date < now).reverse(),
    });
});

async function ownAppointment(req) {
    const notFound = () => httpError(404, 'No appointment was found in your schedule with that reference.');
    if (!isId(req.params.id)) throw notFound();
    const [appointment] = await appointmentRows('a.id = $2', [req.user.id, req.params.id]);
    if (!appointment) throw notFound();
    return appointment;
}

router.get('/appointments/:id', async (req, res) => {
    const appointment = await ownAppointment(req);
    res.json({
        appointment: {
            ...appointmentRow(appointment),
            // A visit cannot be recorded before it happens.
            canRecord: appointment.date <= today(),
        },
    });
});

// Record the visit: its status and notes the patient can read.
router.put('/appointments/:id', async (req, res) => {
    const appointment = await ownAppointment(req);
    const status = typeof req.body.status === 'string' ? req.body.status : '';
    const notes = typeof req.body.notes === 'string' ? req.body.notes.trim() : '';

    const errors = [];
    if (appointment.date > today()) errors.push(`This visit can be recorded from ${appointment.date}.`);
    if (!STATUSES.includes(status)) errors.push('Please choose a status.');
    if (notes.length > MAX_NOTES_LENGTH) errors.push(`Notes can be at most ${MAX_NOTES_LENGTH} characters.`);
    if (errors.length) throw httpError(422, 'Not saved.', { errors });

    // notes_updated_at only moves when the notes themselves change
    // ("is distinct from" is "<>" that also treats null as a value).
    await run(
        `update appointments
         set status = $3,
             notes_updated_at = case when doctor_notes is distinct from $4 then now() else notes_updated_at end,
             doctor_notes = $4
         where id = $1 and doctor_id = $2`,
        [appointment.id, req.user.id, status, notes === '' ? null : notes],
    );
    res.json({ ok: true });
});

/**
 * The heart check a patient shared with one of this doctor's appointments.
 * Access is deliberately narrow: only a reading attached to an appointment
 * in THIS doctor's schedule.
 */
router.get('/appointments/:id/assessment', async (req, res) => {
    const appointment = await ownAppointment(req);
    const reading = await one(
        'select * from readings where appointment_id = $1 and patient_id = $2 order by id desc limit 1',
        [appointment.id, appointment.patientId],
    );
    if (!reading) throw httpError(404, 'No shared heart check was found for this appointment.');
    res.json({
        reading: await readingDetail(reading),
        patient: { name: appointment.patientName, dob: appointment.patientDob },
        appointment: { id: String(appointment.id), date: appointment.date, start: appointment.start, end: appointment.end },
    });
});

/**
 * A heart check the patient posted in their chat with this doctor. Only
 * readable through that message, and only while the reading exists; having a
 * chat does not open up the patient's other readings.
 */
router.get('/chat-assessments/:messageId', async (req, res) => {
    const notFound = () => httpError(404, 'This heart check is not available. The patient may have deleted it, or it was not shared with you.');
    if (!isId(req.params.messageId)) throw notFound();
    // Message -> its conversation (must be this doctor's) -> the reading
    // (must belong to that conversation's patient), in one query.
    const found = await one(
        `select m.created_at as shared_at, m.reading_id, c.id as conversation_id,
                p.id as patient_id, p.name as patient_name, p.dob as patient_dob
         from messages m
         join conversations c on c.id = m.conversation_id
         join patients p on p.id = c.patient_id
         where m.id = $1 and m.kind = 'assessment' and m.sender_role = 'patient'
           and m.reading_id is not null and c.doctor_id = $2`,
        [req.params.messageId, req.user.id],
    );
    if (!found) throw notFound();
    const reading = await one('select * from readings where id = $1 and patient_id = $2', [found.readingId, found.patientId]);
    if (!reading) throw notFound();
    res.json({
        reading: await readingDetail(reading),
        patient: { name: found.patientName, dob: found.patientDob },
        sharedAt: found.sharedAt,
        conversationId: String(found.conversationId),
    });
});

// ---- Patients ------------------------------------------------------------

router.get('/patients', async (req, res) => {
    const rows = await query(
        `select p.id, p.name, p.email, p.contact, p.address, p.dob,
                count(*)::int as visits, max(a.date) as latest
         from appointments a join patients p on p.id = a.patient_id
         where a.doctor_id = $1
         group by p.id
         order by p.name`,
        [req.user.id],
    );
    const now = today();
    res.json({
        today: now,
        patients: rows.map((r) => ({ ...r, age: ageOn(r.dob, now) })),
    });
});

// ---- Sessions ------------------------------------------------------------

router.get('/sessions', async (req, res) => {
    const now = today();
    const rows = (await listSessions('s.doctor_id = $1', [req.user.id], 's.date'))
        .map((s) => ({
            id: String(s.id), date: s.date, totalSlots: s.totalSlots, bookedSlots: s.bookedSlots, start: s.start, end: s.end,
        }));
    res.json({
        today: now,
        upcoming: rows.filter((r) => r.date >= now),
        past: rows.filter((r) => r.date < now).reverse(),
    });
});

// The doctor id comes from the sign-in, never the form, so a doctor can only
// add availability to their own calendar.
router.post('/sessions', async (req, res) => {
    const input = { doctorId: String(req.user.id), date: req.body.date, startTime: req.body.startTime, slots: req.body.slots };
    const errors = await validateSessionInput(input);
    if (errors.length) throw httpError(422, 'This session could not be added.', { errors });
    try {
        await createSession(input);
    } catch (err) {
        if (isUniqueViolation(err, 'schedules_one_per_day')) {
            throw httpError(422, 'This session could not be added.', { errors: [`You already have a session on ${input.date}.`] });
        }
        throw err;
    }
    res.status(201).json({ ok: true });
});

// A session patients have booked into cannot be removed here: deleting it
// would drop their appointments without telling them.
router.delete('/sessions/:id', async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'That session could not be found.');
    const schedule = await one('select id from schedules where id = $1 and doctor_id = $2', [req.params.id, req.user.id]);
    if (!schedule) throw httpError(404, 'That session could not be found.');
    if (await exists('select 1 from appointments where schedule_id = $1', [schedule.id])) {
        throw httpError(409, 'That session already has bookings, so it cannot be removed. Contact the admin if it must be cancelled.');
    }
    // "not exists" in the same statement: a booking made in the meantime
    // stops the delete instead of being cascaded away.
    const deleted = await run(
        `delete from schedules s where s.id = $1 and s.doctor_id = $2
         and not exists (select 1 from appointments a where a.schedule_id = s.id)`,
        [schedule.id, req.user.id],
    );
    if (!deleted) {
        throw httpError(409, 'That session already has bookings, so it cannot be removed. Contact the admin if it must be cancelled.');
    }
    res.json({ ok: true });
});

// ---- Profile -------------------------------------------------------------

router.get('/profile', async (req, res) => {
    const d = req.user;
    const specialty = await one('select name from specialties where id = $1', [d.specialtyId]);
    res.json({
        profile: {
            name: d.name, email: d.email, contact: d.contact, address: d.address, nmc: d.nmc,
            specialty: specialty?.name ?? '',
        },
    });
});

// Doctors change their own password; other details are managed by the admin.
router.put('/password', async (req, res) => {
    const current = typeof req.body.current === 'string' ? req.body.current : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const confirm = typeof req.body.confirm === 'string' ? req.body.confirm : '';

    const errors = [];
    if (!(await verifyPassword(current, req.user.password))) errors.push('Your current password is not correct.');
    if (password.length < MIN_PASSWORD_LENGTH) errors.push(`Your new password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    else if (password !== confirm) errors.push('The new passwords do not match.');
    if (errors.length) throw httpError(422, 'Your password was not changed.', { errors });

    await run('update doctors set password = $1 where id = $2', [await hashPassword(password), req.user.id]);
    res.json({ ok: true });
});

export default router;
