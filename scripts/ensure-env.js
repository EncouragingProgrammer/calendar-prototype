import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRootDir = dirname(dirname(fileURLToPath(import.meta.url)));

export const DEFAULT_LOCAL_ADMIN_PASSWORD = 'local-review-pass';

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

  const rawTemplate = readFileSync(examplePath, 'utf8');
  const activeMatch = /^ADMIN_PASSWORD=(.+)$/m.exec(rawTemplate);
  const adminPassword = String(env.ADMIN_PASSWORD || '').trim()
    || (activeMatch ? activeMatch[1].trim() : '')
    || DEFAULT_LOCAL_ADMIN_PASSWORD;

  let nextEnvContent;
  const lineTarget = `ADMIN_PASSWORD=${adminPassword}`;
  if (/^ADMIN_PASSWORD=.*$/m.test(rawTemplate)) {
    nextEnvContent = rawTemplate.replace(/^ADMIN_PASSWORD=.*$/m, lineTarget);
  } else if (/^#\s*ADMIN_PASSWORD=.*$/m.test(rawTemplate)) {
    nextEnvContent = rawTemplate.replace(/^#\s*ADMIN_PASSWORD=.*$/m, lineTarget);
  } else {
    const suffix = rawTemplate.endsWith('\n') ? '' : '\n';
    nextEnvContent = `${rawTemplate}${suffix}${lineTarget}\n`;
  }

  const seedMatch = /^SEED_SAMPLE_DATA=(.+)$/m.exec(nextEnvContent);
  const seedSampleData = String(env.SEED_SAMPLE_DATA || env.AUTO_SEED || '').trim()
    || (seedMatch ? seedMatch[1].trim() : '')
    || 'false';
  const seedLine = `SEED_SAMPLE_DATA=${seedSampleData}`;
  if (/^SEED_SAMPLE_DATA=.*$/m.test(nextEnvContent)) {
    nextEnvContent = nextEnvContent.replace(/^SEED_SAMPLE_DATA=.*$/m, seedLine);
  } else if (/^#\s*SEED_SAMPLE_DATA=.*$/m.test(nextEnvContent)) {
    nextEnvContent = nextEnvContent.replace(/^#\s*SEED_SAMPLE_DATA=.*$/m, seedLine);
  } else {
    const suffix = nextEnvContent.endsWith('\n') ? '' : '\n';
    nextEnvContent = `${nextEnvContent}${suffix}${seedLine}\n`;
  }

  writeFileSync(targetPath, nextEnvContent, 'utf8');

  const portMatch = /^PORT=(\d+)/m.exec(nextEnvContent);
  const port = String(env.PORT || '').trim() || (portMatch ? portMatch[1] : '3000');
  log(
    `Created local .env from .env.example — Admin review at http://127.0.0.1:${port}/review.html (ADMIN_PASSWORD=${adminPassword}).`,
  );
  return { created: true, path: targetPath, adminPassword, seedSampleData };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  ensureEnvFile();
}
