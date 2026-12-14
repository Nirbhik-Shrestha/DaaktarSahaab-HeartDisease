/**
 * Shared session (schedule) rules.
 *
 * Admins and doctors both create sessions, so the validation, the
 * slot-building and the listing query live here rather than being duplicated
 * and drifting apart.
 */
import { query, exists } from '../db.js';
import { MAX_SLOTS_PER_SESSION } from '../../../shared/constants.js';
import { isId } from './http.js';
import { today, isValidDate, parseTime, formatMinutes } from './dates.js';

/** @returns {Promise<string[]>} Human-readable errors; empty when the input is good. */
export async function validateSessionInput({ doctorId, date, startTime, slots }) {
    const errors = [];
    const now = today();

    let doctorOk = false;
    if (!isId(doctorId)) {
        errors.push('Please choose a doctor.');
    } else if (!(await exists('select 1 from doctors where id = $1', [doctorId]))) {
        errors.push('That doctor no longer exists.');
    } else {
        doctorOk = true;
    }

    const dateOk = isValidDate(date);
    if (!dateOk) {
        errors.push('Please enter a valid session date.');
    } else if (date < now) {
        // A session in the past can never be booked, so reject it outright.
        errors.push(`The session date is in the past. Please choose ${now} or later.`);
    }

    const start = parseTime(startTime);
    if (start === null) {
        errors.push('Please enter a valid start time.');
    }

    const count = Number(slots);
    if (String(slots ?? '').trim() === '' || !Number.isInteger(count)) {
        errors.push('Number of patients must be a whole number.');
    } else if (count < 1) {
        errors.push('A session needs at least 1 slot.');
    } else if (count > MAX_SLOTS_PER_SESSION) {
        errors.push(`A session can hold at most ${MAX_SLOTS_PER_SESSION} slots.`);
    }

    // The session must finish within the same day.
    if (start !== null && !errors.length && start + count * 60 > 24 * 60) {
        errors.push('That start time and slot count run past midnight. Start earlier or use fewer slots.');
    }

    // One session per doctor per day (the database enforces it too).
    if (doctorOk && dateOk && await exists('select 1 from schedules where doctor_id = $1 and date = $2', [doctorId, date])) {
        errors.push(`That doctor already has a session on ${date}. Edit or remove it first.`);
    }

    return errors;
}

/**
 * Create a session and its consecutive 1-hour slots (input already validated).
 * One statement inserts both, so a session can never exist without its slots.
 */
export async function createSession({ doctorId, date, startTime, slots }) {
    const start = parseTime(startTime);
    const starts = [];
    const ends = [];
    for (let i = 0; i < Number(slots); i++) {
        starts.push(formatMinutes(start + i * 60));
        ends.push(formatMinutes(start + (i + 1) * 60));
    }
    const [session] = await query(
        `with s as (
             insert into schedules (doctor_id, date) values ($1, $2) returning id
         ), sl as (
             insert into slots (schedule_id, start_time, end_time)
             select s.id, t.start_time, t.end_time
             from s, unnest($3::text[], $4::text[]) as t(start_time, end_time)
         )
         select id from s`,
        [doctorId, date, starts, ends],
    );
    return session;
}

/**
 * Sessions with their doctor and how full they are:
 * {id, date, doctorId, doctorName, specialty, totalSlots, bookedSlots, start, end}.
 *
 * @param {string} where  SQL condition on `s` (schedules), e.g. 's.date >= $1'
 * @param {any[]} params  values for its placeholders
 * @param {string} order  ORDER BY clause
 */
export function listSessions(where, params, order = 's.date, start, d.name') {
    return query(
        `select s.id, s.date, s.doctor_id, d.name as doctor_name, sp.name as specialty,
                coalesce(sl.total, 0) as total_slots, coalesce(ap.booked, 0) as booked_slots,
                sl.start, sl."end"
         from schedules s
         join doctors d on d.id = s.doctor_id
         join specialties sp on sp.id = d.specialty_id
         left join (select schedule_id, count(*)::int as total, min(start_time) as start, max(end_time) as "end"
                    from slots group by schedule_id) sl on sl.schedule_id = s.id
         left join (select schedule_id, count(*)::int as booked
                    from appointments group by schedule_id) ap on ap.schedule_id = s.id
         where ${where}
         order by ${order}`,
        params,
    );
}
