/**
 * The patient portal's API. Every route runs as the signed-in patient, and
 * every query includes `patient_id = <the signed-in patient>`, so an id taken
 * from the URL can never reach someone else's records.
 */
import { Router } from 'express';
import {
    query, one, run, exists, transaction, isUniqueViolation,
} from '../db.js';
import { requireRole } from '../middleware/auth.js';
import { httpError, isId, str } from '../lib/http.js';
import { today, isValidDate } from '../lib/dates.js';
import { listSessions } from '../lib/schedules.js';
import {
    ensureRiskScores, readingSummary, readingDetail, safeScore,
} from '../lib/readings.js';
import { buildAssessmentPdf } from '../lib/pdf.js';
import { validateAssessment, ASSESSMENT_FIELD_NAMES } from '../../../shared/assessment.js';
import { NAME_PATTERN, PHONE_PATTERN, EMAIL_PATTERN, PHONE_MESSAGE } from '../../../shared/constants.js';

const router = Router();
router.use(requireRole('patient'));

/** "%text%" for ILIKE, with the user's own % and _ matched literally. */
const contains = (text) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

// ---- Dashboard -----------------------------------------------------------

router.get('/dashboard', async (req, res) => {
    const pid = req.user.id;
    const now = today();

    const next = await one(
        `select a.date, a.start_time as start, a.end_time as "end", d.name as doctor_name, sp.name as specialty
         from appointments a
         join doctors d on d.id = a.doctor_id
         join specialties sp on sp.id = d.specialty_id
         where a.patient_id = $1 and a.date >= $2 and a.status = 'booked'
         order by a.date, a.start_time
         limit 1`,
        [pid, now],
    );

    // The two most recent heart checks, for the latest score and its change.
    const checks = await ensureRiskScores(await query(
        'select * from readings where patient_id = $1 order by taken_at desc, id desc limit 2',
        [pid],
    ));

    const note = await one(
        `select a.doctor_notes, a.date, d.name as doctor_name
         from appointments a join doctors d on d.id = a.doctor_id
         where a.patient_id = $1 and coalesce(a.doctor_notes, '') <> ''
         order by a.notes_updated_at desc nulls last
         limit 1`,
        [pid],
    );

    res.json({
        nextVisit: next,
        checks: checks.map((c) => ({ id: String(c.id), takenAt: c.takenAt, riskScore: c.riskScore })),
        latestNote: note ? { notes: note.doctorNotes, date: note.date, doctorName: note.doctorName } : null,
    });
});

// ---- Doctors and sessions ------------------------------------------------

/** Doctors matching `where` ($1 is always today), with their upcoming session count. */
function listDoctors(where, params = []) {
    return query(
        `select d.id, d.name, sp.name as specialty, d.address, d.contact, d.email,
                (select count(*)::int from schedules s where s.doctor_id = d.id and s.date >= $1) as upcoming_sessions
         from doctors d join specialties sp on sp.id = d.specialty_id
         where ${where}
         order by d.name`,
        [today(), ...params],
    );
}

// ?search= matches a doctor's name or specialty (links like ?search=Cardiologist).
router.get('/doctors', async (req, res) => {
    const search = str(req.query.search);
    const doctors = search
        ? await listDoctors('d.name ilike $2 or sp.name ilike $2', [contains(search)])
        : await listDoctors('true');
    res.json({ doctors });
});

router.get('/cardiologists', async (req, res) => {
    res.json({ doctors: await listDoctors("sp.name ilike '%Cardiologist%'") });
});

// Upcoming sessions, optionally for one doctor and/or matching a search over
// doctor name, specialty or date.
router.get('/sessions', async (req, res) => {
    const doctorId = isId(req.query.doctor) ? req.query.doctor : null;
    const search = str(req.query.search);

    const conditions = ['s.date >= $1'];
    const params = [today()];
    if (doctorId) {
        params.push(doctorId);
        conditions.push(`s.doctor_id = $${params.length}`);
    }
    if (search) {
        params.push(contains(search));
        const n = params.length;
        conditions.push(`(d.name ilike $${n} or sp.name ilike $${n} or s.date::text ilike $${n})`);
    }
    const rows = await listSessions(conditions.join(' and '), params, 's.date, d.name');
    const sessions = rows.map((s) => ({
        id: String(s.id),
        date: s.date,
        doctorName: s.doctorName,
        specialty: s.specialty,
        totalSlots: s.totalSlots,
        bookedSlots: s.bookedSlots,
    }));

    const doctor = doctorId ? await one('select name from doctors where id = $1', [doctorId]) : null;
    res.json({ doctorName: doctor ? doctor.name : null, sessions });
});

// One session with every slot, flagging the booked ones.
router.get('/sessions/:id', async (req, res) => {
    if (!isId(req.params.id)) throw httpError(404, 'No session found with the provided ID.');
    const schedule = await one(
        `select s.id, s.date, d.name as doctor_name, d.email as doctor_email, sp.name as specialty
         from schedules s
         join doctors d on d.id = s.doctor_id
         join specialties sp on sp.id = d.specialty_id
         where s.id = $1`,
        [req.params.id],
    );
    if (!schedule) throw httpError(404, 'No session found with the provided ID.');

    const slots = await query(
        `select sl.id, sl.start_time as start, sl.end_time as "end",
                exists(select 1 from appointments a where a.slot_id = sl.id) as booked
         from slots sl
         where sl.schedule_id = $1
         order by sl.start_time`,
        [schedule.id],
    );
    res.json({
        session: {
            id: String(schedule.id),
            date: schedule.date,
            isPast: schedule.date < today(),
            doctorName: schedule.doctorName,
            doctorEmail: schedule.doctorEmail,
            specialty: schedule.specialty,
            slots,
        },
    });
});

// ---- Booking -------------------------------------------------------------

const ONE_PER_SESSION = 'You already have an appointment booked for this schedule. Please choose a different schedule.';

/**
 * Book a slot. The unique constraints on appointments make this safe when two
 * requests race: two patients cannot both take one slot, and one patient
 * cannot take two slots of the same session by submitting twice.
 */
router.post('/appointments', async (req, res) => {
    const slotId = req.body.slotId;
    if (!isId(slotId)) throw httpError(422, 'Please choose a time slot.');

    const slot = await one(
        `select sl.id, sl.start_time, sl.end_time, s.id as schedule_id, s.doctor_id, s.date
         from slots sl join schedules s on s.id = sl.schedule_id
         where sl.id = $1`,
        [slotId],
    );
    if (!slot) throw httpError(404, 'That time slot no longer exists. Please choose another one.');
    if (slot.date < today()) {
        throw httpError(409, 'That session has already taken place. Please choose an upcoming session.');
    }
    if (await exists('select 1 from appointments where patient_id = $1 and schedule_id = $2', [req.user.id, slot.scheduleId])) {
        throw httpError(409, ONE_PER_SESSION);
    }

    let appointment;
    try {
        appointment = await one(
            // The date comes from the session itself, never from the form.
            `insert into appointments (patient_id, doctor_id, schedule_id, slot_id, date, start_time, end_time)
             values ($1, $2, $3, $4, $5, $6, $7)
             returning id, date, start_time as start, end_time as "end"`,
            [req.user.id, slot.doctorId, slot.scheduleId, slot.id, slot.date, slot.startTime, slot.endTime],
        );
    } catch (err) {
        if (isUniqueViolation(err, 'appointments_one_per_session')) throw httpError(409, ONE_PER_SESSION);
        if (isUniqueViolation(err, 'appointments_one_per_slot')) {
            throw httpError(409, 'This time slot is already booked. Please choose a different time slot.');
        }
        throw err;
    }

    // Booking a doctor is what lets the patient message them. The same pair
    // keeps one conversation however many times they book, and it outlives
    // any later cancellation. A chat problem never undoes the booking.
    try {
        await run(
            `insert into conversations (patient_id, doctor_id) values ($1, $2)
             on conflict (patient_id, doctor_id) do nothing`,
            [req.user.id, slot.doctorId],
        );
    } catch (err) {
        console.error('Could not open conversation:', err.message);
    }

    const doctor = await one(
        'select d.name, sp.name as specialty from doctors d join specialties sp on sp.id = d.specialty_id where d.id = $1',
        [slot.doctorId],
    );
    res.status(201).json({
        appointment: {
            id: String(appointment.id),
            doctorName: doctor?.name ?? '',
            specialty: doctor?.specialty ?? '',
            date: appointment.date,
            start: appointment.start,
            end: appointment.end,
        },
    });
});

// ---- Appointments --------------------------------------------------------

router.get('/appointments', async (req, res) => {
    const pid = req.user.id;
    const now = today();
    // Each row also says which reading is shared with it and which chat
    // belongs to its doctor (left join: there may be none).
    const appointments = await query(
        `select a.id, a.date, a.start_time as start, a.end_time as "end", a.status,
                a.doctor_notes, a.notes_updated_at, d.name as doctor_name, sp.name as specialty,
                (select r.id from readings r where r.appointment_id = a.id order by r.id desc limit 1) as shared_reading_id,
                c.id as conversation_id
         from appointments a
         join doctors d on d.id = a.doctor_id
         join specialties sp on sp.id = d.specialty_id
         left join conversations c on c.patient_id = a.patient_id and c.doctor_id = a.doctor_id
         where a.patient_id = $1
         order by a.date, a.start_time`,
        [pid],
    );

    const upcoming = [];
    const past = [];
    for (const a of appointments) {
        // A visit the doctor has already recorded counts as past even on the
        // day itself, so its notes show up straight away.
        (a.date >= now && a.status === 'booked' ? upcoming : past).push(a);
    }

    // Readings the patient could still attach to an upcoming visit.
    const unshared = await query(
        'select id, taken_at from readings where patient_id = $1 and appointment_id is null order by id desc',
        [pid],
    );

    res.json({
        upcoming,
        past: past.reverse(), // most recent visit first
        unsharedReadings: unshared,
    });
});

async function ownAppointment(req) {
    const notFound = () => httpError(404, 'That appointment could not be found.', { code: 'notfound' });
    if (!isId(req.params.id)) throw notFound();
    const appointment = await one('select * from appointments where id = $1 and patient_id = $2', [req.params.id, req.user.id]);
    if (!appointment) throw notFound();
    return appointment;
}

// Cancelling frees the slot at once; a shared reading is kept, only unlinked
// (the foreign key's ON DELETE SET NULL does that).
router.delete('/appointments/:id', async (req, res) => {
    const appointment = await ownAppointment(req);
    if (appointment.date < today()) {
        throw httpError(409, 'That appointment has already taken place, so it cannot be cancelled.', { code: 'past' });
    }
    if (appointment.status !== 'booked') {
        // Deleting it would also delete the doctor's record and notes.
        throw httpError(409, 'Your doctor has already recorded that visit, so it cannot be cancelled.', { code: 'recorded' });
    }
    await run("delete from appointments where id = $1 and status = 'booked'", [appointment.id]);
    res.json({ ok: true });
});

// Share one of the patient's readings with an upcoming appointment, so the
// doctor can review it beforehand. One reading per appointment.
router.post('/appointments/:id/share', async (req, res) => {
    const appointment = await ownAppointment(req);
    if (appointment.date < today()) throw httpError(404, 'That appointment could not be found.', { code: 'notfound' });

    const readingId = req.body.readingId;
    if (!isId(readingId) || !(await exists('select 1 from readings where id = $1 and patient_id = $2', [readingId, req.user.id]))) {
        throw httpError(404, 'That heart check could not be found.', { code: 'notfound' });
    }
    // Both changes or neither: the appointment never ends up with two
    // readings, or with none because the second step failed.
    await transaction(async (client) => {
        await run('update readings set appointment_id = null where appointment_id = $1 and patient_id = $2',
            [appointment.id, req.user.id], client);
        await run('update readings set appointment_id = $1 where id = $2 and patient_id = $3',
            [appointment.id, readingId, req.user.id], client);
    });
    res.json({ ok: true });
});

router.delete('/appointments/:id/share', async (req, res) => {
    const appointment = await ownAppointment(req);
    if (appointment.date < today()) throw httpError(404, 'That appointment could not be found.', { code: 'notfound' });
    await run('update readings set appointment_id = null where appointment_id = $1 and patient_id = $2',
        [appointment.id, req.user.id]);
    res.json({ ok: true });
});

// ---- Heart checks --------------------------------------------------------

// The 13 value columns, from the fixed list in shared/assessment.js.
const VALUE_COLUMNS = ASSESSMENT_FIELD_NAMES.join(', ');
const valuesOf = (values) => ASSESSMENT_FIELD_NAMES.map((name) => values[name]);

router.get('/readings', async (req, res) => {
    const readings = await ensureRiskScores(await query(
        'select * from readings where patient_id = $1 order by taken_at desc, id desc',
        [req.user.id],
    ));
    res.json({ readings: readings.map(readingSummary) });
});

router.post('/readings', async (req, res) => {
    const { values, errors } = validateAssessment(req.body);
    if (errors.length) throw httpError(422, 'Please check your answers.', { errors });

    // Scored now, so the trend chart has it straight away. The friendly
    // number comes from the column's default (a sequence).
    const score = safeScore(values);
    const placeholders = ASSESSMENT_FIELD_NAMES.map((_, i) => `$${i + 3}`).join(', ');
    const reading = await one(
        `insert into readings (patient_id, risk_score, ${VALUE_COLUMNS})
         values ($1, $2, ${placeholders})
         returning id`,
        [req.user.id, score ? score.riskScore : null, ...valuesOf(values)],
    );
    res.status(201).json({ id: String(reading.id) });
});

async function ownReading(req) {
    if (!isId(req.params.id)) throw httpError(404, 'No record found.');
    const reading = await one('select * from readings where id = $1 and patient_id = $2', [req.params.id, req.user.id]);
    if (!reading) throw httpError(404, 'No record found.');
    return reading;
}

router.get('/readings/:id', async (req, res) => {
    res.json({ reading: await readingDetail(await ownReading(req)) });
});

router.put('/readings/:id', async (req, res) => {
    const reading = await ownReading(req);
    const { values, errors } = validateAssessment(req.body);
    if (errors.length) throw httpError(422, 'Please check your answers.', { errors });

    const score = safeScore(values);
    const assignments = ASSESSMENT_FIELD_NAMES.map((name, i) => `${name} = $${i + 4}`).join(', ');
    await run(
        `update readings set risk_score = $3, ${assignments} where id = $1 and patient_id = $2`,
        [reading.id, req.user.id, score ? score.riskScore : null, ...valuesOf(values)],
    );
    res.json({ ok: true });
});

// Chat cards that pointed at it now say it is gone (ON DELETE SET NULL).
router.delete('/readings/:id', async (req, res) => {
    const reading = await ownReading(req);
    await run('delete from readings where id = $1 and patient_id = $2', [reading.id, req.user.id]);
    res.json({ ok: true });
});

// A PDF to print or take to any doctor, including one not on this platform.
router.get('/readings/:id/pdf', async (req, res) => {
    const reading = await ownReading(req);
    const detail = await readingDetail(reading);
    if (!detail.assessment) {
        throw httpError(503, 'The prediction model could not be run, so the PDF cannot be created right now. Please try again later.');
    }
    const { filename, stream } = buildAssessmentPdf({ patient: req.user, reading, assessment: detail.assessment });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    stream.pipe(res);
});

// ---- Profile -------------------------------------------------------------

function profileOf(patient) {
    return {
        number: patient.number,
        name: patient.name,
        email: patient.email,
        contact: patient.contact,
        address: patient.address,
        dob: patient.dob,
    };
}

router.get('/profile', async (req, res) => {
    const { n } = await one('select count(*)::int as n from readings where patient_id = $1', [req.user.id]);
    res.json({ profile: profileOf(req.user), checkCount: n });
});

const EMAIL_TAKEN = 'That email address is already used by another account.';
const PHONE_TAKEN = 'That phone number is already used by another account.';

// Same rules as sign-up.
router.put('/profile', async (req, res) => {
    const values = {
        name: str(req.body.name),
        email: str(req.body.email).toLowerCase(),
        contact: str(req.body.contact),
        address: str(req.body.address),
        dob: str(req.body.dob),
    };
    const id = req.user.id;
    const errors = [];
    if (!values.name || !NAME_PATTERN.test(values.name)) errors.push('Please enter a valid name.');
    if (!EMAIL_PATTERN.test(values.email)) errors.push('Please enter a valid email address.');
    else if (await exists('select 1 from patients where email = $1 and id <> $2', [values.email, id])) errors.push(EMAIL_TAKEN);
    if (!PHONE_PATTERN.test(values.contact)) errors.push(PHONE_MESSAGE);
    else if (await exists('select 1 from patients where contact = $1 and id <> $2', [values.contact, id])) errors.push(PHONE_TAKEN);
    if (!values.address) errors.push('Please enter your address.');
    if (!isValidDate(values.dob) || values.dob > today()) errors.push('Please enter a valid date of birth.');
    if (errors.length) throw httpError(422, 'Your details were not saved.', { errors });

    let patient;
    try {
        patient = await one(
            `update patients set name = $2, email = $3, contact = $4, address = $5, dob = $6
             where id = $1 returning *`,
            [id, values.name, values.email, values.contact, values.address, values.dob],
        );
    } catch (err) {
        if (isUniqueViolation(err, 'patients_email_key')) throw httpError(422, 'Your details were not saved.', { errors: [EMAIL_TAKEN] });
        if (isUniqueViolation(err, 'patients_contact_key')) throw httpError(422, 'Your details were not saved.', { errors: [PHONE_TAKEN] });
        throw err;
    }
    res.json({ profile: profileOf(patient) });
});

export default router;
