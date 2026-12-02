import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup } from 'node:sqlite';
import { db } from '../db.js';

export async function createDatabaseSnapshot() {
  const tempDir = await mkdtemp(join(tmpdir(), 'calendar-backup-'));
  const snapshotPath = join(tempDir, 'snapshot.db');
  let cleaned = false;

  async function cleanup() {
    if (cleaned) return;
    cleaned = true;
    await rm(tempDir, { recursive: true, force: true });
  }

  try {
    await backup(db, snapshotPath);
    return {
      snapshotPath,
      openStream: () => createReadStream(snapshotPath),
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
