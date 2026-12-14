/**
 * Copy everything from the old PHP app's MySQL database into PostgreSQL.
 *
 *   npm run db:setup                  (create the tables first)
 *   npm run migrate:mysql             (refuses if Postgres already has accounts)
 *   npm run migrate:mysql -- --force  (empties the Postgres tables first)
 *
 * Reads MYSQL_HOST / MYSQL_PORT / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE
 * (defaults: WAMP's 127.0.0.1:3306, root, no password, doctorProject).
 * Passwords keep working: PHP's bcrypt hashes are copied as they are. Row ids
 * are kept too, so "Patient no. 12" and "Assessment #12" stay the same.
 *
 * MySQL DATETIME/TIMESTAMP values were written on the clinic's clock
 * (Asia/Kathmandu, UTC+05:45), so they are read as that zone. Chat attachment
 * files are read from the old upload folder (CHAT_UPLOAD_DIR_OLD, default
 * C:/wamp64/doctorproject_uploads/chat) into the database.
 *
 * Everything runs in one transaction: if anything fails, Postgres is left
 * exactly as it was.
 */
import mysql from 'mysql2/promise';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { connectDb, disconnectDb, transaction } from '../db.js';
import { scoreReading } from '../ml/predict.js';

const force = process.argv.includes('--force');
const OLD_UPLOADS = process.env.CHAT_UPLOAD_DIR_OLD || 'C:/wamp64/doctorproject_uploads/chat';
const TABLES = ['admins', 'specialties', 'doctors', 'patients', 'schedules', 'slots', 'appointments',
    'readings', 'conversations', 'messages', 'attachments', 'quick_replies', 'contact_messages'];

const hhmm = (time) => String(time).slice(0, 5);
/** "YYYY-MM-DD HH:MM:SS" on the Kathmandu clock -> Date. */
const kathmandu = (value) => (value ? new Date(`${String(value).replace(' ', 'T')}+05:45`) : null);

const sql = await mysql.createConnection({
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT) || 3306,
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: process.env.MYSQL_DATABASE || 'doctorProject',
    dateStrings: true, // DATE/DATETIME as written, no time-zone shifting
});
const rows = async (query) => (await sql.query(query))[0];
async function tableExists(name) {
    return (await rows(`SHOW TABLES LIKE '${name}'`)).length > 0;
}
async function columnExists(table, column) {
    return (await rows(`SHOW COLUMNS FROM \`${table}\` LIKE '${column}'`)).length > 0;
}

/**
 * Insert many rows with a few multi-row INSERTs. Postgres allows at most
 * 65535 placeholders per statement, so big tables go in chunks.
 */
async function insertRows(client, table, records) {
    if (!records.length) return;
    const columns = Object.keys(records[0]);
    const perChunk = Math.floor(60000 / columns.length);
    for (let i = 0; i < records.length; i += perChunk) {
        const chunk = records.slice(i, i + perChunk);
        const params = [];
        const tuples = chunk.map((record) => {
            const marks = columns.map((column) => {
                params.push(record[column]);
                return `$${params.length}`;
            });
            return `(${marks.join(', ')})`;
        });
        await client.query(`insert into ${table} (${columns.join(', ')}) values ${tuples.join(', ')}`, params);
    }
}

await connectDb();
let summary;
try {
    summary = await transaction(async (client) => {
        const { rows: [{ n }] } = await client.query(
            'select (select count(*) from admins) + (select count(*) from doctors) + (select count(*) from patients) as n',
        );
        if (Number(n) > 0) {
            if (!force) {
                throw new Error('Postgres already has accounts. Re-run with --force to replace everything with the MySQL data.');
            }
            await client.query(`truncate ${TABLES.join(', ')} restart identity cascade`);
            console.log('Emptied the Postgres tables (--force).');
        }

        // ---- Specialties, admin, doctors, patients ------------------------
        const specialties = await rows('SELECT * FROM specialties');
        await insertRows(client, 'specialties', specialties.map((r) => ({ id: r.spid, name: r.sname.trim() })));
        const specialtyIds = new Set(specialties.map((r) => r.spid));

        await insertRows(client, 'admins', (await rows('SELECT * FROM admin')).map((r) => ({
            email: r.aemail.toLowerCase(), password: r.apassword,
        })));

        const doctors = (await rows('SELECT * FROM doctors')).filter((r) => specialtyIds.has(r.spid));
        await insertRows(client, 'doctors', doctors.map((r) => ({
            id: r.did, name: r.dname, email: r.demail.toLowerCase(), password: r.dpassword,
            contact: r.dcontact, address: r.daddress, nmc: r.nmc, specialty_id: r.spid,
        })));
        const doctorIds = new Set(doctors.map((r) => r.did));

        const patients = await rows('SELECT * FROM patients ORDER BY pid');
        await insertRows(client, 'patients', patients.map((r) => ({
            id: r.pid, number: r.pid, name: r.pname, email: r.pemail.toLowerCase(), password: r.ppassword,
            contact: r.pcontact, address: r.paddress, dob: r.pdob,
        })));
        const patientIds = new Set(patients.map((r) => r.pid));

        // ---- Sessions, their slots, and appointments ------------------------
        const schedules = (await rows('SELECT * FROM schedule')).filter((r) => doctorIds.has(r.did));
        await insertRows(client, 'schedules', schedules.map((r) => ({ id: r.scid, doctor_id: r.did, date: r.sdate })));
        const scheduleById = new Map(schedules.map((r) => [r.scid, r]));

        const slots = (await rows('SELECT * FROM timeslot ORDER BY start_time')).filter((t) => scheduleById.has(t.scid));
        await insertRows(client, 'slots', slots.map((t) => ({
            id: t.tid, schedule_id: t.scid, start_time: hhmm(t.start_time), end_time: hhmm(t.end_time),
        })));
        const slotById = new Map(slots.map((t) => [t.tid, t]));

        const hasStatus = await columnExists('appointment', 'status');
        const appointments = (await rows('SELECT * FROM appointment')).filter((r) => slotById.has(r.tid) && patientIds.has(r.pid));
        await insertRows(client, 'appointments', appointments.map((r) => {
            const slot = slotById.get(r.tid);
            return {
                id: r.apid, patient_id: r.pid, doctor_id: scheduleById.get(slot.scid).did, schedule_id: slot.scid,
                slot_id: slot.tid, date: r.adate, start_time: hhmm(slot.start_time), end_time: hhmm(slot.end_time),
                status: hasStatus ? r.status : 'booked',
                doctor_notes: hasStatus ? r.doctor_notes : null,
                notes_updated_at: hasStatus ? kathmandu(r.notes_updated_at) : null,
            };
        }));
        const appointmentIds = new Set(appointments.map((r) => r.apid));

        // ---- Heart checks ------------------------------------------------------
        const hasScore = await columnExists('patient_data', 'risk_score');
        const hasApid = await columnExists('patient_data', 'apid');
        const readings = (await rows('SELECT * FROM patient_data ORDER BY pdid')).filter((r) => patientIds.has(r.pid));
        await insertRows(client, 'readings', readings.map((r) => {
            const values = {
                age: r.age, sex: r.sex, cp: r.cp, trestbps: r.trestbps, chol: r.chol, fbs: r.fbs, restecg: r.restecg,
                thalach: r.thalach, exang: r.exang, oldpeak: Number(r.oldpeak), slope: r.slope, ca: r.ca, thal: r.thal,
            };
            const stored = hasScore && r.risk_score !== null ? Number(r.risk_score) : null;
            return {
                id: r.pdid, number: r.pdid, patient_id: r.pid,
                appointment_id: hasApid && appointmentIds.has(r.apid) ? r.apid : null,
                ...values,
                risk_score: stored ?? scoreReading(values).riskScore,
                taken_at: kathmandu(r.timestamp) ?? new Date(),
            };
        }));
        const readingIds = new Set(readings.map((r) => r.pdid));

        // ---- Chat ----------------------------------------------------------------
        let messageCount = 0;
        let fileCount = 0;
        if (await tableExists('chat_conversations')) {
            const conversations = (await rows('SELECT * FROM chat_conversations'))
                .filter((r) => patientIds.has(r.pid) && doctorIds.has(r.did));
            await insertRows(client, 'conversations', conversations.map((r) => ({
                id: r.cid, patient_id: r.pid, doctor_id: r.did, created_at: kathmandu(r.created_at) ?? new Date(),
            })));
            const conversationIds = new Set(conversations.map((r) => r.cid));

            const hasKind = await columnExists('chat_messages', 'kind');
            const messages = (await rows('SELECT * FROM chat_messages ORDER BY mid')).filter((m) => conversationIds.has(m.cid));
            await insertRows(client, 'messages', messages.map((m) => ({
                id: m.mid,
                conversation_id: m.cid,
                sender_role: m.sender_role,
                kind: hasKind ? m.kind : 'text',
                body: m.body,
                reading_id: hasKind && readingIds.has(m.pdid) ? m.pdid : null,
                created_at: kathmandu(m.created_at) ?? new Date(),
                read_at: kathmandu(m.read_at),
            })));
            messageCount = messages.length;
            const messageIds = new Set(messages.map((m) => m.mid));

            if (await tableExists('chat_attachments')) {
                // One at a time: files can be up to 5 MB each.
                for (const a of await rows('SELECT * FROM chat_attachments')) {
                    if (!messageIds.has(a.mid)) continue;
                    let data;
                    try {
                        data = await readFile(path.join(OLD_UPLOADS, path.basename(a.stored_name)));
                    } catch {
                        console.warn(`Attachment file missing: ${a.stored_name} (message kept without it)`);
                        continue;
                    }
                    await insertRows(client, 'attachments', [{
                        message_id: a.mid, original_name: a.original_name, mime: a.mime, size: data.length, data,
                    }]);
                    fileCount++;
                }
            }

            if (await tableExists('chat_quick_replies')) {
                await insertRows(client, 'quick_replies', (await rows('SELECT * FROM chat_quick_replies'))
                    .filter((q) => doctorIds.has(q.did))
                    .map((q) => ({ doctor_id: q.did, body: q.body })));
            }
        }

        if (await tableExists('contact_messages')) {
            await insertRows(client, 'contact_messages', (await rows('SELECT * FROM contact_messages')).map((c) => ({
                name: c.name, email: c.email, subject: c.subject, message: c.message,
                created_at: kathmandu(c.created_at) ?? new Date(),
            })));
        }

        // The ids were given explicitly, so move each counter past the
        // highest one: new rows (and patient/assessment numbers) continue
        // the old numbering instead of colliding with it.
        for (const table of TABLES.filter((t) => t !== 'attachments')) {
            await client.query(
                `select setval(pg_get_serial_sequence('${table}', 'id'), coalesce(max(id), 0) + 1, false) from ${table}`,
            );
        }
        await client.query("select setval('patient_number_seq', coalesce(max(number), 0) + 1, false) from patients");
        await client.query("select setval('reading_number_seq', coalesce(max(number), 0) + 1, false) from readings");

        const counts = [];
        for (const table of TABLES) {
            const { rows: [row] } = await client.query(`select count(*)::int as n from ${table}`);
            counts.push(`${table}: ${row.n}`);
        }
        return `${counts.join('\n  ')}\n  (${messageCount} messages, ${fileCount} attachment files copied)`;
    });
    console.log(`Migrated from MySQL.\n  ${summary}`);
} catch (err) {
    console.error(err.message);
    process.exitCode = 1;
} finally {
    await sql.end();
    await disconnectDb();
}
