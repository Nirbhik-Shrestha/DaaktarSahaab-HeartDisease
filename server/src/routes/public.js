/**
 * Pages anyone can open.
 *
 *   GET  /api/public/stats     numbers for the homepage "Doctors" card
 *   POST /api/public/contact   {name, email, subject, message}
 */
import { Router } from 'express';
import { one, run } from '../db.js';
import { httpError, str } from '../lib/http.js';
import { today } from '../lib/dates.js';
import { EMAIL_PATTERN, MAX_CONTACT_MESSAGE_LENGTH } from '../../../shared/constants.js';

const router = Router();

router.get('/stats', async (req, res) => {
    // count(...) gives a bigint, which pg returns as a string: ::int makes it a number.
    const stats = await one(
        `select (select count(*)::int from doctors) as doctors,
                (select count(distinct specialty_id)::int from doctors) as specialties,
                (select count(*)::int from doctors d join specialties sp on sp.id = d.specialty_id
                  where sp.name ilike '%Cardiologist%') as cardiologists,
                (select count(*)::int from schedules where date >= $1) as sessions`,
        [today()],
    );
    res.json(stats);
});

router.post('/contact', async (req, res) => {
    const name = str(req.body.name);
    const email = str(req.body.email);
    const subject = str(req.body.subject);
    const message = str(req.body.message);

    const errors = [];
    if (!name) errors.push('Please enter your name.');
    if (!EMAIL_PATTERN.test(email)) errors.push('Please enter a valid email address so we can reply.');
    if (!subject) errors.push('Please add a subject.');
    if (!message) errors.push('Please write your message.');
    else if (message.length > MAX_CONTACT_MESSAGE_LENGTH) errors.push(`Your message can be at most ${MAX_CONTACT_MESSAGE_LENGTH} characters.`);
    if (errors.length) throw httpError(422, 'Your message was not sent.', { errors });

    await run(
        'insert into contact_messages (name, email, subject, message) values ($1, $2, $3, $4)',
        [name.slice(0, 100), email.slice(0, 100), subject.slice(0, 150), message],
    );
    res.status(201).json({ ok: true });
});

export default router;
