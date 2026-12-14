# DaaktarSahab

Heart-disease risk checks and doctor appointments, with patient, doctor and
admin portals. This is the JavaScript version of the PHP/MySQL project in
`C:\wamp64\www\DoctorProjectTest`: same features, same look, same data.

- **PostgreSQL** (hosted on Supabase; `pg` driver, plain SQL): data
- **Express 5**: REST API under `/api`
- **React 19** (Vite, React Router): the whole UI
- **Node 22**: runs the API, the heart-risk model and the PDF export

No PHP, MySQL or Python is needed any more. The random-forest model
(`server/src/ml/heart_model.json`) is scored in JavaScript and gives exactly the
same scores as the old `predict.py`.

## Run it

Needs Node 22+ and a PostgreSQL database: a Supabase project, or any Postgres 15+.

```bash
npm install            # once, from this folder
# put the database's connection string in server/.env as DATABASE_URL
npm run db:setup       # once: creates the tables (safe to re-run)
npm run seed           # once: specialties and a first admin
npm run dev            # API on :5000 + React on http://localhost:5173
```

Open http://localhost:5173. Settings live in `server/.env` (see `server/.env.example`).
Supabase's Table Editor shows the data; the tables are listed in `server/db/schema.sql`.

**Production / single port:** `npm run build` then `npm start`, and open http://localhost:5000.
Express serves the built React app and the API together. Set a real `JWT_SECRET`
and `NODE_ENV=production` first.

**Vercel:** `vercel.json` builds the React app and sends `/api/*` to `api/index.js`.
Set these environment variables in the Vercel project: `NODE_ENV=production`,
`JWT_SECRET`, `CLIENT_ORIGIN` (the site's address) and `DATABASE_URL` set to
Supabase's **Transaction pooler** URI (port 6543). Vercel can't reach
Supabase's direct connection, which is IPv6-only.

## Data

`npm run migrate:mysql` copies the old MySQL data across, keeping every id, so
everyone signs in with the same email and password as before.

| Script | What it does |
| --- | --- |
| `npm run db:setup` | Create the tables from `server/db/schema.sql` (only adds what is missing) |
| `npm run migrate:mysql` | Copy the MySQL `doctorProject` database into Postgres (needs WAMP's MySQL running; add `-- --force` to replace what is there) |
| `npm run seed` | Fresh install only: the specialties and a first admin (`admin@doctorproject.com` / `admin123` unless set in `.env`) |
| `npm run train-model` | Retrain the model from `heart_cleveland_upload.csv` (add `-- --dry-run` to only print accuracy) |
| `npm test` | End-to-end API tests on a throwaway in-memory Postgres (PGlite; nothing to install) |

## Layout

```
shared/         used by both sides: the 13 heart-check fields + validation, limits, time zone
server/db/schema.sql   the tables, foreign keys and constraints
server/src/
  db.js         the connection pool and query helpers
  routes/       auth, public, patient, doctor, admin, chat
  lib/          dates (Asia/Kathmandu), sessions, readings, PDF
  ml/           predict.js (scoring), train.js (training), model + dataset
  scripts/      setupDb, seed, migrateFromMysql
api/index.js    the Vercel serverless entry point
server/test/    API tests (node:test)
client/src/
  pages/        public, auth, patient, doctor, admin
  components/   header/footer/layout, chat, assessment form + risk card, trend chart, admin shell
  styles/       the original CSS, scoped per page type (see below)
client/public/images/   the original images
```

## How the PHP pieces map

| PHP | Now |
| --- | --- |
| PHP sessions + `auth.php` `requireRole()` | httpOnly sign-in cookie (JWT) + `requireRole()` middleware; account reloaded on every request |
| `connection.php`, MySQL tables | `server/src/db.js` + `server/db/schema.sql`: the same foreign keys and ON DELETE rules, and unique constraints for one-booking-per-slot etc. |
| `predict.py` via `shell_exec` | `server/src/ml/predict.js`, in-process |
| FPDF `downloadAssessment.php` | pdfkit, `GET /api/patient/readings/:id/pdf` |
| `chat.php` + `chatApi.php` + `chat.js` | `routes/chat.js` + `components/Chat.jsx` (same polling, read receipts, drafts, attachments, quick replies) |
| `?msg=` redirects | in-page notices after each action |
| `css/*.css` | copied unchanged except for scoping: `site.css`, `home.css` and `admin.css` rules are prefixed with `:where(.site-page)` etc., which adds no specificity, so the old cascade still holds. Inline `<style>` blocks are in `styles/pages.css` |

## Notes

- **Password reset** still shows the reset link on screen, as the PHP version did,
  because there is no email service. In production (`NODE_ENV=production`) the link
  is only written to the server log; hook up email before relying on it.
- Changes need the `X-Requested-With: fetch` header (CSRF guard) and the cookie is
  `SameSite=Lax`; the React app's `api()` helper sends it.
- Chat attachments are stored in the database (`attachments` table), because
  serverless hosts like Vercel have no lasting disk. Only the two people in the
  conversation can download them.
- Row Level Security is on for every table with no policies, so Supabase's
  public Data API can read nothing; the server connects as the table owner.
- The "My Questions" and "My Medical Reports" header links were placeholders (`#`)
  in the PHP version and were left out.
