/**
 * Messaging between a patient and a doctor they have booked with.
 *
 * There is one conversation per patient-doctor pair, opened the first time
 * the patient books that doctor and kept for good: cancelling a booking
 * leaves it and its history in place. Only the two people in a conversation
 * can read or post to it; admins have no access. Every lookup below puts
 * "this conversation is mine" into the query itself, so an id taken from the
 * request is never trusted on its own.
 *
 * Message bodies are stored as the plain text that was typed; the React app
 * renders them as text, never as HTML.
 *
 *   GET    /api/chat/conversations                      list (+ unread total)
 *   GET    /api/chat/unread                             total, for the header badge
 *   GET    /api/chat/conversations/:cid/messages        ?after=<id> new ones (marks them read)
 *                                                       ?before=<id> the page before
 *   GET    /api/chat/conversations/:cid/context         appointments (+ patient details for doctors)
 *   POST   /api/chat/conversations/:cid/messages        multipart: body, file?, readingId?
 *   GET    /api/chat/files/:messageId                   an attachment's bytes
 *   GET    /api/chat/readings                           patients: their readings, to share
 *   GET    /api/chat/replies                            doctors: quick replies
 *   POST   /api/chat/replies     DELETE /api/chat/replies/:id
 */
import { Router } from 'express';
import multer from 'multer';
import {
    query, one, run, transaction,
} from '../db.js';
import { currentAccount } from '../middleware/auth.js';
import { httpError, isId } from '../lib/http.js';
import { today, ageOn } from '../lib/dates.js';
import { ensureRiskScores } from '../lib/readings.js';
import {
    CHAT_MAX_LENGTH, CHAT_PREVIEW_LENGTH, CHAT_PAGE_SIZE, CHAT_UPLOAD_LIMIT, CHAT_UPLOAD_TYPES,
    CHAT_QUICK_REPLY_MAX_LENGTH, CHAT_QUICK_REPLY_LIMIT,
} from '../../../shared/constants.js';

const router = Router();

// Offered to every doctor in Quick replies, next to their own saved ones.
export const SUGGESTED_REPLIES = [
    'Please bring your latest ECG report to your visit.',
    'Please take the heart check before your visit and share it with me here.',
    'Thank you, I have received this and will review it before your appointment.',
    'Please continue your current medication until we meet.',
    'If your symptoms get worse, call 102 or go to the nearest hospital straight away.',
];

// The conversations column that holds the signed-in user's id.
const OWNER = { patient: 'patient_id', doctor: 'doctor_id' };
const other = (role) => (role === 'patient' ? 'doctor' : 'patient');
const chars = (text) => [...text].length;
const sizeLabel = (bytes) => (bytes >= 1048576 ? `${Math.round(bytes / 104857.6) / 10} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

// Patients and doctors only.
router.use(async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const current = await currentAccount(req);
    if (!current || !OWNER[current.role]) throw httpError(401, 'Please log in again.');
    req.role = current.role;
    req.user = current.account;
    next();
});

/** The conversation, only if the signed-in user is part of it. */
async function findConversation(req, cid) {
    if (!isId(cid)) return null;
    return one(
        `select c.id, c.created_at, p.id as patient_id, p.name as patient_name, p.dob as patient_dob,
                d.id as doctor_id, d.name as doctor_name, sp.name as specialty
         from conversations c
         join patients p on p.id = c.patient_id
         join doctors d on d.id = c.doctor_id
         join specialties sp on sp.id = d.specialty_id
         where c.id = $1 and c.${OWNER[req.role]} = $2`,
        [cid, req.user.id],
    );
}

async function requireConversation(req) {
    const conversation = await findConversation(req, req.params.cid);
    // 404 rather than 403: whether someone else's id exists is not ours to say.
    if (!conversation) throw httpError(404, 'Conversation not found.');
    return conversation;
}

// ---- Formatting ----------------------------------------------------------

// Messages with their attachment's details (not its bytes) and the shared
// reading's date and score. Left joins: most messages have neither.
const MESSAGE_SELECT = `
    select m.id, m.sender_role, m.kind, m.body, m.created_at, m.reading_id,
           f.original_name as file_name, f.mime as file_mime, f.size as file_size,
           r.taken_at as reading_taken_at, r.risk_score as reading_risk_score
    from messages m
    left join attachments f on f.message_id = m.id
    left join readings r on r.id = m.reading_id`;

function formatMessage(m, role) {
    const message = {
        id: String(m.id),
        mine: m.senderRole === role,
        body: m.body,
        createdAt: m.createdAt,
        attachment: null,
        assessment: null,
    };
    if (m.fileName !== null) {
        message.attachment = {
            url: `/api/chat/files/${m.id}`,
            name: m.fileName,
            size: sizeLabel(m.fileSize),
            image: m.fileMime.startsWith('image/'),
        };
    }
    if (m.kind === 'assessment') {
        // The patient opens their own result page; the doctor gets the chat
        // share view, which checks the reading was posted to them.
        message.assessment = m.readingId
            ? { available: true, readingId: String(m.readingId), takenAt: m.readingTakenAt, riskScore: m.readingRiskScore ?? null }
            : { available: false };
    }
    return message;
}

function preview(m) {
    let text;
    if (m.kind === 'assessment') text = 'Shared a heart check';
    else if (m.body === '' && m.fileName) text = `Attachment: ${m.fileName}`;
    else text = m.body.replace(/\s+/gu, ' ');
    const list = [...text];
    return list.length > CHAT_PREVIEW_LENGTH ? `${list.slice(0, CHAT_PREVIEW_LENGTH).join('').trimEnd()}…` : text;
}

// ---- List and unread -----------------------------------------------------

async function unreadTotal(req) {
    const { n } = await one(
        `select count(*)::int as n
         from messages m join conversations c on c.id = m.conversation_id
         where c.${OWNER[req.role]} = $1 and m.sender_role = $2 and m.read_at is null`,
        [req.user.id, other(req.role)],
    );
    return n;
}

router.get('/conversations', async (req, res) => {
    const role = req.role;
    // "left join lateral" runs the inner query once per conversation, so
    // each row gets its own newest message (or nulls when there is none).
    const rows = await query(
        `select c.id, c.created_at, p.name as patient_name, d.name as doctor_name, sp.name as specialty,
                last.sender_role as last_sender_role, last.kind as last_kind, last.body as last_body,
                last.file_name as last_file_name, last.created_at as last_created_at,
                (select count(*)::int from messages u
                  where u.conversation_id = c.id and u.sender_role = $2 and u.read_at is null) as unread
         from conversations c
         join patients p on p.id = c.patient_id
         join doctors d on d.id = c.doctor_id
         join specialties sp on sp.id = d.specialty_id
         left join lateral (
             select m.sender_role, m.kind, m.body, m.created_at, f.original_name as file_name
             from messages m left join attachments f on f.message_id = m.id
             where m.conversation_id = c.id
             order by m.id desc
             limit 1
         ) last on true
         where c.${OWNER[role]} = $1
         order by coalesce(last.created_at, c.created_at) desc, c.id desc`,
        [req.user.id, other(role)],
    );

    let total = 0;
    const conversations = rows.map((c) => {
        total += c.unread;
        const hasLast = c.lastCreatedAt !== null;
        return {
            id: String(c.id),
            // A patient sees the doctor (with specialty); a doctor sees the patient.
            name: role === 'patient' ? `Dr. ${c.doctorName}` : c.patientName,
            subtitle: role === 'patient' ? c.specialty : '',
            last: hasLast ? {
                preview: preview({ kind: c.lastKind, body: c.lastBody, fileName: c.lastFileName }),
                mine: c.lastSenderRole === role,
                at: c.lastCreatedAt,
            } : null,
            unread: c.unread,
            activeAt: hasLast ? c.lastCreatedAt : c.createdAt,
        };
    });
    res.json({ conversations, unread: total });
});

router.get('/unread', async (req, res) => {
    res.json({ unread: await unreadTotal(req) });
});

// ---- Messages ------------------------------------------------------------

/**
 * One page of messages, oldest first. Message ids only ever grow, so "after
 * id X" is "newer than X".
 *
 *   ?after=<id>   the messages after it (polling forward); marks them read
 *   ?before=<id>  the page just before it ("Load older messages")
 *   neither       the newest page (a thread being opened); marks it read
 */
router.get('/conversations/:cid/messages', async (req, res) => {
    const conversation = await requireConversation(req);
    const { after, before } = req.query;
    if ((after && !isId(after)) || (before && !isId(before))) throw httpError(400, 'Invalid position.');

    let rows;
    let hasOlder = false;
    if (after) {
        rows = await query(`${MESSAGE_SELECT} where m.conversation_id = $1 and m.id > $2 order by m.id limit $3`,
            [conversation.id, after, CHAT_PAGE_SIZE]);
    } else {
        const params = [conversation.id, CHAT_PAGE_SIZE + 1];
        if (before) params.push(before);
        // One extra row tells us whether anything older is left.
        rows = await query(
            `${MESSAGE_SELECT} where m.conversation_id = $1 ${before ? 'and m.id < $3' : ''} order by m.id desc limit $2`,
            params,
        );
        hasOlder = rows.length > CHAT_PAGE_SIZE;
        rows = rows.slice(0, CHAT_PAGE_SIZE).reverse();
    }
    const messages = rows.map((m) => formatMessage(m, req.role));

    if (before) {
        return res.json({ messages, hasOlder });
    }

    // Mark the other side's messages read, up to the newest one actually
    // delivered: a message that arrives in between still counts as unread.
    if (rows.length) {
        await run(
            `update messages set read_at = now()
             where conversation_id = $1 and sender_role = $2 and read_at is null and id <= $3`,
            [conversation.id, other(req.role), rows[rows.length - 1].id],
        );
    }

    // My newest message the other side has read, for "Seen".
    const seen = await one(
        `select id, read_at from messages
         where conversation_id = $1 and sender_role = $2 and read_at is not null
         order by id desc limit 1`,
        [conversation.id, req.role],
    );

    const response = { messages, seen: seen ? { id: String(seen.id), at: seen.readAt } : null };
    if (!after) response.hasOlder = hasOlder;
    // A full page means more are waiting: the browser asks again at once.
    response.more = Boolean(after) && rows.length >= CHAT_PAGE_SIZE;
    res.json(response);
});

/**
 * What to show under the name at the top of a thread: the next and last
 * appointment between the two. A doctor also gets the patient's age and
 * their latest heart check, but only one the patient chose to share with this
 * doctor (attached to one of the doctor's appointments, or posted here).
 */
router.get('/conversations/:cid/context', async (req, res) => {
    const conversation = await requireConversation(req);
    const pid = conversation.patientId;
    const did = conversation.doctorId;
    const now = today();

    const next = await one(
        `select date, start_time as start from appointments
         where patient_id = $1 and doctor_id = $2 and date >= $3 and status = 'booked'
         order by date, start_time limit 1`,
        [pid, did, now],
    );
    const last = await one(
        `select date, start_time as start, status from appointments
         where patient_id = $1 and doctor_id = $2 and (date < $3 or status <> 'booked')
         order by date desc, start_time desc limit 1`,
        [pid, did, now],
    );
    const context = { next, last };

    if (req.role === 'doctor') {
        context.age = ageOn(conversation.patientDob, now);
        // Readings shared with this doctor either way, newest first. "union
        // all" stacks the two lists; a reading shared both ways appears twice
        // and the appointment route (via = 0) wins the tie.
        const pick = await one(
            `select * from (
                 select r.*, r.appointment_id as via_appointment_id, null::bigint as via_message_id, 0 as via
                 from readings r join appointments a on a.id = r.appointment_id
                 where r.patient_id = $1 and a.doctor_id = $2
               union all
                 select r.*, null::bigint, max(m.id), 1
                 from readings r join messages m on m.reading_id = r.id
                 where r.patient_id = $1 and m.conversation_id = $3
                   and m.kind = 'assessment' and m.sender_role = 'patient'
                 group by r.id
             ) shared
             order by taken_at desc, id desc, via
             limit 1`,
            [pid, did, conversation.id],
        );

        if (pick) {
            await ensureRiskScores([pick]);
            context.check = {
                takenAt: pick.takenAt,
                riskScore: pick.riskScore ?? null,
                appointmentId: pick.viaAppointmentId,
                messageId: pick.viaMessageId,
            };
        } else {
            context.check = null;
        }
    }
    res.json({ context });
});

// ---- Sending -------------------------------------------------------------

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: CHAT_UPLOAD_LIMIT, files: 1, fields: 10 },
});

function parseUpload(req, res, next) {
    upload.single('file')(req, res, (err) => {
        if (err && err.code === 'LIMIT_FILE_SIZE') {
            return next(httpError(413, `That file is too large. The limit is ${sizeLabel(CHAT_UPLOAD_LIMIT)}.`));
        }
        if (err) return next(httpError(400, 'The file could not be uploaded. Please try again.'));
        next();
    });
}

/** The type read from the file's own bytes, never the name or the browser's claim. */
export function sniffMime(buffer) {
    const b = buffer;
    if (b.length >= 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
    if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'image/png';
    if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
    if (b.length >= 5 && b.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
    return null;
}

/** A display name for an upload: no path, no control characters, right extension. */
export function cleanFileName(name, extension) {
    let base = String(name || '').replace(/\\/g, '/').split('/').pop();
    base = base.replace(/[\x00-\x1F\x7F]+/g, '').trim();
    const dot = base.lastIndexOf('.');
    const given = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
    const matches = given === extension || (extension === 'jpg' && given === 'jpeg');
    let stem = matches ? base.slice(0, dot) : base;
    stem = [...stem].slice(0, 140).join('');
    if (!stem) stem = 'attachment';
    return `${stem}.${matches ? given : extension}`;
}

router.post('/conversations/:cid/messages', parseUpload, async (req, res) => {
    // One line-ending style, and no whitespace-only messages.
    const body = (typeof req.body.body === 'string' ? req.body.body : '').replace(/\r\n?/g, '\n').trim();
    const file = req.file || null;
    // Only a patient shares readings, and only their own (checked below).
    const readingId = req.role === 'patient' && isId(req.body.readingId) ? req.body.readingId : null;

    // Postgres text cannot hold the NUL character.
    if (!body.isWellFormed() || body.includes('\0')) throw httpError(422, 'That message contains characters that cannot be sent.');
    if (!body && !file && !readingId) throw httpError(422, 'Please type a message.');
    if (chars(body) > CHAT_MAX_LENGTH) throw httpError(422, `Messages can be at most ${CHAT_MAX_LENGTH} characters.`);

    const conversation = await requireConversation(req);

    if (readingId && !(await one('select id from readings where id = $1 and patient_id = $2', [readingId, conversation.patientId]))) {
        throw httpError(404, 'That heart check could not be found.');
    }

    let attachment = null;
    if (file) {
        const mime = sniffMime(file.buffer);
        if (!mime || !CHAT_UPLOAD_TYPES[mime]) throw httpError(415, 'Only photos (JPG, PNG, WebP) and PDF files can be sent.');
        if (!file.size) throw httpError(400, 'The file could not be uploaded. Please try again.');
        attachment = { name: cleanFileName(file.originalname, CHAT_UPLOAD_TYPES[mime]), mime, size: file.size, data: file.buffer };
    }

    // The message and its file are saved together or not at all.
    const messageId = await transaction(async (client) => {
        const message = await one(
            `insert into messages (conversation_id, sender_role, kind, body, reading_id)
             values ($1, $2, $3, $4, $5) returning id`,
            [conversation.id, req.role, readingId ? 'assessment' : 'text', body, readingId],
            client,
        );
        if (attachment) {
            await run(
                'insert into attachments (message_id, original_name, mime, size, data) values ($1, $2, $3, $4, $5)',
                [message.id, attachment.name, attachment.mime, attachment.size, attachment.data],
                client,
            );
        }
        return message.id;
    });

    const saved = await one(`${MESSAGE_SELECT} where m.id = $1`, [messageId]);
    res.status(201).json({ message: formatMessage(saved, req.role) });
});

// ---- Attachments ---------------------------------------------------------

router.get('/files/:messageId', async (req, res) => {
    const notFound = () => httpError(404, 'File not found.');
    if (!isId(req.params.messageId)) throw notFound();
    // The ownership check is in the query: the message must be in one of the
    // user's conversations.
    const file = await one(
        `select f.original_name, f.mime, f.data
         from attachments f
         join messages m on m.id = f.message_id
         join conversations c on c.id = m.conversation_id
         where f.message_id = $1 and c.${OWNER[req.role]} = $2`,
        [req.params.messageId, req.user.id],
    );
    if (!file) throw notFound();

    const { originalName, mime, data } = file;
    const ascii = originalName.replace(/[^A-Za-z0-9._-]+/g, '_');
    res.set({
        'Content-Type': mime,
        'Content-Length': String(data.length),
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        // Shown in the browser (photos, PDFs), with the sender's file name on save.
        'Content-Disposition': `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(originalName)}`,
    });
    if (mime.startsWith('image/')) {
        // An image opened on its own can load nothing and run nothing. Not set
        // for PDFs: it would also block the browser's built-in PDF viewer.
        res.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
    }
    res.end(data);
});

// ---- Patients: readings to share -----------------------------------------

router.get('/readings', async (req, res) => {
    if (req.role !== 'patient') throw httpError(400, 'Unknown action.');
    const readings = await ensureRiskScores(await query(
        'select * from readings where patient_id = $1 order by taken_at desc, id desc limit 20',
        [req.user.id],
    ));
    res.json({ readings: readings.map((r) => ({ id: String(r.id), takenAt: r.takenAt, riskScore: r.riskScore ?? null })) });
});

// ---- Doctors: quick replies ----------------------------------------------

function doctorOnly(req) {
    if (req.role !== 'doctor') throw httpError(400, 'Unknown action.');
}

router.get('/replies', async (req, res) => {
    doctorOnly(req);
    const saved = await query('select id, body from quick_replies where doctor_id = $1 order by id', [req.user.id]);
    res.json({ suggested: SUGGESTED_REPLIES, saved });
});

router.post('/replies', async (req, res) => {
    doctorOnly(req);
    const body = (typeof req.body.body === 'string' ? req.body.body : '').replace(/\r\n?/g, '\n').trim();
    if (!body.isWellFormed() || body.includes('\0')) throw httpError(422, 'That message contains characters that cannot be sent.');
    if (!body) throw httpError(422, 'Please type a message.');
    if (chars(body) > CHAT_QUICK_REPLY_MAX_LENGTH) throw httpError(422, `Quick replies can be at most ${CHAT_QUICK_REPLY_MAX_LENGTH} characters.`);
    // Inserted only while the doctor is under the limit (no row = full).
    const reply = await one(
        `insert into quick_replies (doctor_id, body)
         select $1, $2
         where (select count(*) from quick_replies where doctor_id = $1) < $3
         returning id, body`,
        [req.user.id, body, CHAT_QUICK_REPLY_LIMIT],
    );
    if (!reply) throw httpError(422, `You can save up to ${CHAT_QUICK_REPLY_LIMIT} quick replies.`);
    res.status(201).json({ reply });
});

router.delete('/replies/:id', async (req, res) => {
    doctorOnly(req);
    if (!isId(req.params.id)) throw httpError(404, 'Quick reply not found.');
    const deleted = await run('delete from quick_replies where id = $1 and doctor_id = $2', [req.params.id, req.user.id]);
    if (!deleted) throw httpError(404, 'Quick reply not found.');
    res.json({ deleted: req.params.id });
});

export default router;
