import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import {
  configureDbPragmas,
  ensureV3Schema,
  reclassifyDatabaseCategoriesAsync,
} from '../services/categoryBackfill.js';

const args = process.argv.slice(2);
const useOllama = args.includes('--ollama');
const positional = args.filter(arg => !arg.startsWith('--'));
const targetArg = positional[0] || process.env.DATABASE_PATH || process.env.DB_PATH || 'calendar.db';
const targetPath = resolve(targetArg);
const targetDb = new DatabaseSync(targetPath);

try {
  configureDbPragmas(targetDb);
  const migratedToV3 = ensureV3Schema(targetDb);
  const summary = await reclassifyDatabaseCategoriesAsync(targetDb, {
    ollamaOptions: useOllama ? { enabled: true } : {},
  });
  console.log(JSON.stringify({ database: targetPath, migratedToV3, ...summary }, null, 2));
} finally {
  targetDb.close();
}
