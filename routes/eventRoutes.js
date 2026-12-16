import { Router } from 'express';
import * as events from '../services/eventService.js';
import { createDatabaseSnapshot } from '../services/backupService.js';
import { ingestBatch } from '../services/ingestion.js';
import { text, eventId } from '../services/validation.js';
import { PUBLIC_CACHE_CONTROL } from './feedRoutes.js';

export function createEventRoutes({ requireAdmin, requireIngestKey, submissionLimit, duplicateCheckLimit, runCollector }) {
  const router = Router();
  router.get('/events', (req, res) => {
    const isReviewer = !!req.session?.admin;
    const filters = {
      status: text(req.query.status, 'status', 20) || 'approved',
      q: text(req.query.q, 'search', 300) || '',
      category: text(req.query.category, 'category', 300) || '',
      town: text(req.query.town, 'town', 120) || '',
      from: text(req.query.from, 'from', 40) || '',
      to: text(req.query.to, 'to', 40) || '',
      expand: text(req.query.expand, 'expand', 10) === 'true',
    };
    const payload = events.listEvents(filters, isReviewer);
    if (!isReviewer && filters.status === 'approved') {
      res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
    }
    res.json(payload);
  });
  router.post('/events/check-duplicate', duplicateCheckLimit, (req, res) => {
    res.json({ duplicates: events.findPotentialDuplicates(req.body ?? {}) });
  });
  router.post('/events/archive-past', requireAdmin, (req, res) => {
    res.json({ archived: events.archivePastEvents() });
  });
  router.get('/admin/counts', requireAdmin, (req, res) => {
    res.json(events.getStatusCounts());
  });
  router.get('/admin/backup', requireAdmin, async (req, res, next) => {
    const snapshot = await createDatabaseSnapshot();
    const dateStamp = new Date().toISOString().slice(0, 10);
    const stream = snapshot.openStream();
    let cleaned = false;
    const finishCleanup = () => {
      if (cleaned) return;
      cleaned = true;
      void snapshot.cleanup().catch(() => {});
    };

    res.set({
      'Content-Type': 'application/vnd.sqlite3',
      'Content-Disposition': `attachment; filename="calendar-backup-${dateStamp}.db"`,
      'Cache-Control': 'no-store',
    });
    res.on('close', finishCleanup);
    res.on('finish', finishCleanup);
    stream.on('error', err => {
      finishCleanup();
      next(err);
    });
    stream.pipe(res);
  });
  router.post('/events/bulk-review', requireAdmin, (req, res) => {
    res.json(events.bulkReviewEvents(req.body ?? {}));
  });
  router.get('/admin/scrape/status', requireAdmin, (req, res) => {
    const status = typeof runCollector?.getStatus === 'function'
      ? runCollector.getStatus()
      : {
          running: false,
          startedAt: null,
          finishedAt: null,
          elapsedMs: 0,
          stage: 'idle',
          currentSource: null,
          completedSources: 0,
          totalSources: 0,
          percent: null,
          logs: [],
          lastResult: null,
          lastError: null,
        };
    res.json(status);
  });
  router.post('/admin/scrape', requireAdmin, async (req, res) => {
    if (typeof runCollector !== 'function') {
      return res.status(503).json({ error: 'Collector runner is not configured' });
    }
    const result = await runCollector(req);
    res.json(result);
  });
  router.post('/admin/reclassify', requireAdmin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await events.reclassifyUnlockedEvents());
  });
  router.post('/ingest', requireIngestKey, (req, res) => {
    const isManagedCollectorRun = req.get('x-collector-managed-run') === '1';
    res.json(ingestBatch(req.body, { recordRun: !isManagedCollectorRun }));
  });
  router.get('/events/:id', (req, res) => {
    const isReviewer = !!req.session?.admin;
    const payload = events.getEvent(eventId(req.params.id), isReviewer);
    if (!isReviewer) {
      res.set('Cache-Control', PUBLIC_CACHE_CONTROL);
    }
    res.json(payload);
  });
  router.post('/events', submissionLimit, async (req, res) => {
    res.status(201).json({ id: await events.submitEvent(req.body ?? {}) });
  });
  router.put('/events/:id', requireAdmin, async (req, res) => {
    await events.updateEvent(eventId(req.params.id), req.body ?? {});
    res.json({ ok: true });
  });
  router.post('/events/:id/review', requireAdmin, (req, res) => {
    const previous = events.reviewEvent(eventId(req.params.id), req.body ?? {});
    res.json({ ok: true, previous });
  });
  router.get('/imports', requireAdmin, (req, res) => res.json(events.getImports()));
  router.post('/imports/resolve', requireAdmin, (req, res) => {
    events.resolveImport(req.body ?? {});
    res.json({ ok: true });
  });
  return router;
}
