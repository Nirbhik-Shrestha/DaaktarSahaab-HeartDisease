// Vercel serverless entry-point – boots the Express app and exports it as the
// default handler so Vercel can invoke it for every /api/* request.
import { createApp } from '../server/src/app.js';
import { loadModel } from '../server/src/ml/predict.js';

// The Postgres pool (server/src/db.js) opens lazily on the first query and is
// reused while this function instance stays warm.

try {
    loadModel();
} catch {
    // Model file is optional; heart checks are saved unscored when missing.
}

export default createApp();
