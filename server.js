import express from 'express';
import session from 'express-session';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { db, initDb } from './db.js';
import { SQLiteSessions } from './repositories/sessionRepository.js';
import { createEventRoutes } from './routes/eventRoutes.js';
import { createFeedRoutes } from './routes/feedRoutes.js';
import { createSessionRoutes } from './routes/sessionRoutes.js';
import { uploadDirectory } from './services/images.js';
import { passwordMatches } from './services/sessionService.js';
import { createCollectorRunner } from './services/collectorService.js';
import { ensureSourcesConfig } from './scripts/ensure-env.js';

const WEAK_PLACEHOLDER_PATTERNS = [
  /^replace[-_]?with/i,
  /^choose[-_]?a[-_]?/i,
  /^generate[-_]?a[-_]?/i,
  /^change[-_]?me/i,
  /^(?:admin|password|secret|changeme|example|test|123456)$/i,
];

function isWeakOrPlaceholder(value) {
  const trimmed = String(value || '').trim();
  return WEAK_PLACEHOLDER_PATTERNS.some(pattern => pattern.test(trimmed));
}

export function resolveTrustProxy(explicitTrustProxy, production = false) {
  const raw = explicitTrustProxy !== undefined ? explicitTrustProxy : process.env.TRUST_PROXY;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return production ? 1 : false;
  }
  if (typeof raw === 'boolean') return raw ? 1 : false;
  if (typeof raw === 'number') return Number.isInteger(raw) && raw > 0 ? raw : false;
  const lowered = String(raw).trim().toLowerCase();
  if (['false', '0', 'off', 'no'].includes(lowered)) return false;
  if (['true', 'on', 'yes'].includes(lowered)) return 1;
  if (/^\d+$/.test(lowered)) return Number(lowered) > 0 ? Number(lowered) : false;
  return String(raw).trim();
}

export function assertProductionSecrets({ adminPassword, sessionSecret, ingestApiKey } = {}) {
  const trimmedAdmin = String(adminPassword || '').trim();
  const trimmedSession = String(sessionSecret || '').trim();
  if (trimmedAdmin.length < 12 || isWeakOrPlaceholder(trimmedAdmin)) {
    throw new Error('Set a strong ADMIN_PASSWORD (at least 12 characters, non-placeholder) for production');
  }
  if (trimmedSession.length < 24 || isWeakOrPlaceholder(trimmedSession)) {
    throw new Error('Set a strong SESSION_SECRET (at least 24 characters, non-placeholder) for production');
  }
  if (ingestApiKey !== undefined && ingestApiKey !== null && String(ingestApiKey).trim() !== '') {
    const trimmedIngest = String(ingestApiKey).trim();
    if (trimmedIngest.length < 16 || isWeakOrPlaceholder(trimmedIngest)) {
      throw new Error('Set a strong INGEST_API_KEY (at least 16 characters, non-placeholder) for production');
    }
  }
}

export function createApp({
  adminPassword,
  sessionSecret,
  ingestApiKey = process.env.INGEST_API_KEY,
  production = false,
  trustProxy = undefined,
  collectorRunner = null,
}) {
  if (!adminPassword || !sessionSecret) throw new Error('Reviewer password and session secret are required');
  initDb();
  const app = express();
  const resolvedTrustProxy = resolveTrustProxy(trustProxy, production);
  if (resolvedTrustProxy !== false) {
    app.set('trust proxy', resolvedTrustProxy);
  }
  app.disable('x-powered-by');
  app.use(helmet({
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    contentSecurityPolicy: {
      directives: {
        'script-src': ["'self'", 'https://cdn.jsdelivr.net'],
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:', 'https:', 'http:'],
        'upgrade-insecure-requests': production ? [] : null,
      },
    },
  }));
  // Public cookie-free feeds and SSR event detail JSON-LD run before session middleware.
  app.use(createFeedRoutes());
  app.use('/uploads', express.static(uploadDirectory));
  app.get('/favicon.ico', (req, res) => res.status(204).end());
  app.get('/vendor/fullcalendar.js', (req, res) => res.sendFile(fileURLToPath(new URL('./node_modules/fullcalendar/index.global.min.js', import.meta.url))));
  app.use(express.static(fileURLToPath(new URL('./public/', import.meta.url))));

  const sessionMiddleware = session({
    secret: sessionSecret,
    store: new SQLiteSessions(),
    resave: false,
    saveUninitialized: false,
    proxy: resolvedTrustProxy !== false,
    cookie: { httpOnly: true, sameSite: 'strict', secure: production, maxAge: 8 * 3600000 },
  });
  app.use('/api', (req, res, next) => {
    const isAnonymousPublicRead =
      req.method === 'GET' &&
      !req.headers.cookie &&
      (req.path === '/events' || /^\/events\/\d+$/.test(req.path));
    if (isAnonymousPublicRead) return next();
    return sessionMiddleware(req, res, next);
  });
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
      if (!req.is('application/json')) return res.status(415).json({ error: 'Send application/json' });
      const origin = req.get('origin');
      if (origin && origin !== `${req.protocol}://${req.get('host')}`) return res.status(403).json({ error: 'Request origin is not allowed' });
    }
    next();
  });
  app.use(express.json({ limit: '10mb' }));
  const requireAdmin = (req, res, next) => {
    if (!req.session?.admin) return res.status(401).json({ error: 'Sign in as a reviewer' });
    next();
  };
  const requireIngestKey = (req, res, next) => {
    if (!ingestApiKey) return res.status(503).json({ error: 'Ingest API key is not configured' });
    const provided = req.get('x-ingest-key') || '';
    if (!provided || !passwordMatches(provided, ingestApiKey)) {
      return res.status(401).json({ error: 'Invalid or missing ingest API key' });
    }
    next();
  };
  const loginLimit = rateLimit({ windowMs: 15 * 60000, limit: 10, message: { error: 'Too many login attempts. Try again later.' }, standardHeaders: 'draft-7', legacyHeaders: false });
  const submissionLimit = rateLimit({ windowMs: 15 * 60000, limit: 20, message: { error: 'Too many submissions. Try again later.' }, standardHeaders: 'draft-7', legacyHeaders: false });
  const duplicateCheckLimit = rateLimit({ windowMs: 15 * 60000, limit: 60, message: { error: 'Too many duplicate checks. Try again later.' }, standardHeaders: 'draft-7', legacyHeaders: false });
  const runCollector = collectorRunner || createCollectorRunner({ ingestApiKey });
  app.use('/api', createSessionRoutes({ adminPassword, loginLimit }));
  app.use('/api', createEventRoutes({ requireAdmin, requireIngestKey, submissionLimit, duplicateCheckLimit, runCollector }));
  app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint not found' }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status || 500;
    if (status >= 500) console.error(error);
    res.status(status).json({ error: status >= 500 ? 'The server could not complete this request' : error.message });
  });
  return app;
}

// Importing the factory for tests does not start a listening server.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const production = process.env.NODE_ENV === 'production';
  if (!production) {
    ensureSourcesConfig();
  }
  if (production) {
    assertProductionSecrets({
      adminPassword: process.env.ADMIN_PASSWORD,
      sessionSecret: process.env.SESSION_SECRET,
      ingestApiKey: process.env.INGEST_API_KEY,
    });
  }
  const adminPassword = production
    ? process.env.ADMIN_PASSWORD.trim()
    : ((process.env.ADMIN_PASSWORD || '').trim() || randomBytes(18).toString('base64url'));
  const sessionSecret = production
    ? process.env.SESSION_SECRET.trim()
    : (process.env.SESSION_SECRET || randomBytes(32).toString('hex'));
  const ingestApiKey = production
    ? (process.env.INGEST_API_KEY || '').trim()
    : (process.env.INGEST_API_KEY || randomBytes(24).toString('base64url'));
  const app = createApp({ adminPassword, sessionSecret, ingestApiKey, production });
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || (production ? '0.0.0.0' : '127.0.0.1');
  const server = app.listen(port, host, () => {
    const displayHost = host === '0.0.0.0' ? 'localhost' : host;
    console.log(`Calendar running at http://${displayHost}:${port}`);
    if (production && !ingestApiKey) {
      console.log('Ingest API key not configured; POST /api/ingest returns 503 until INGEST_API_KEY is set.');
    }
    if (!production) {
      console.log(`Admin queue: http://${displayHost}:${port}/review.html`);
      console.log(`Local reviewer password: ${adminPassword}`);
    }
    if (!production && !process.env.INGEST_API_KEY) console.log(`Local ingest API key: ${ingestApiKey}`);
  });
  function shutdown() {
    server.close(() => { db.close(); process.exit(0); });
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
