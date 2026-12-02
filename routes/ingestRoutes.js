import { Router } from 'express';
import { passwordMatches } from '../services/sessionService.js';
import { ingestBatch } from '../services/eventService.js';

// The Python scraper posts here with the header  Authorization: Bearer <INGEST_TOKEN>
export function createIngestRoutes({ ingestToken }) {
  const router = Router();
  router.post('/ingest', (req, res) => {
    if (!ingestToken) return res.status(503).json({ error: 'Scraper import is not set up. Set INGEST_TOKEN in .env' });
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token || !passwordMatches(token, ingestToken)) return res.status(401).json({ error: 'Invalid scraper token' });
    res.json(ingestBatch(req.body ?? {}));
  });
  return router;
}
