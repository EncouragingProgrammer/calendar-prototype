import { copyFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRootDir = dirname(dirname(fileURLToPath(import.meta.url)));

export function ensureEnvFile({
  rootDir = defaultRootDir,
  env = process.env,
  log = console.log,
} = {}) {
  const isCi = ['1', 'true', 'yes'].includes(String(env.CI || '').trim().toLowerCase());
  const isProd = String(env.NODE_ENV || '').trim().toLowerCase() === 'production';
  if (isCi || isProd) {
    return { created: false, skipped: 'ci_or_production' };
  }

  const targetPath = join(rootDir, '.env');
  if (existsSync(targetPath)) {
    return { created: false, skipped: 'already_exists' };
  }

  const examplePath = join(rootDir, '.env.example');
  if (!existsSync(examplePath)) {
    return { created: false, skipped: 'missing_example' };
  }

  copyFileSync(examplePath, targetPath);
  log('Created local .env from .env.example for local development.');
  return { created: true, path: targetPath };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  ensureEnvFile();
}
