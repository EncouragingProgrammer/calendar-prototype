import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRootDir = dirname(dirname(fileURLToPath(import.meta.url)));

export const DEFAULT_LOCAL_ADMIN_PASSWORD = 'local-review-pass';

export const DEFAULT_LOCAL_ENABLED_SOURCE_IDS = [
  'estevan-arts-council',
  'estevan-city',
  'tourism-estevan',
  'weyburn-tourism',
  'bienfait-prairie-town',
  'macoun-prairie-town',
  'lampman-prairie-town',
  'midale-prairie-town',
  'torquay-prairie-town',
  'benson-prairie-town',
  'oxbow-prairie-town',
  'alameda-prairie-town',
  'carnduff-prairie-town',
  'stoughton-prairie-town',
  'carlyle-prairie-town',
  'estevan-public-library',
  'estevan-pool-rinks-activenet',
];

const DEFAULT_ENABLED_ID_SET = new Set(DEFAULT_LOCAL_ENABLED_SOURCE_IDS);

function isCiOrProduction(env = process.env) {
  const isCi = ['1', 'true', 'yes'].includes(String(env.CI || '').trim().toLowerCase());
  const isProd = String(env.NODE_ENV || '').trim().toLowerCase() === 'production';
  return isCi || isProd;
}

function upsertEnvLine(content, key, value) {
  const targetLine = `${key}=${value}`;
  const activePattern = new RegExp(`^${key}=.*$`, 'm');
  if (activePattern.test(content)) {
    return content.replace(activePattern, targetLine);
  }
  const commentedPattern = new RegExp(`^#\\s*${key}=.*$`, 'm');
  if (commentedPattern.test(content)) {
    return content.replace(commentedPattern, targetLine);
  }
  const suffix = content.endsWith('\n') ? '' : '\n';
  return `${content}${suffix}${targetLine}\n`;
}

export function ensureEnvFile({
  rootDir = defaultRootDir,
  env = process.env,
  log = console.log,
} = {}) {
  if (isCiOrProduction(env)) {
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
  const activePasswordMatch = /^ADMIN_PASSWORD=(.+)$/m.exec(rawTemplate);
  const adminPassword = String(env.ADMIN_PASSWORD || '').trim()
    || (activePasswordMatch ? activePasswordMatch[1].trim() : '')
    || DEFAULT_LOCAL_ADMIN_PASSWORD;

  let nextEnvContent = upsertEnvLine(rawTemplate, 'ADMIN_PASSWORD', adminPassword);

  const autoSeedMatch = /^AUTO_SEED=(.+)$/m.exec(nextEnvContent);
  const autoSeed = String(env.AUTO_SEED || '').trim()
    || (autoSeedMatch ? autoSeedMatch[1].trim() : '')
    || 'false';
  nextEnvContent = upsertEnvLine(nextEnvContent, 'AUTO_SEED', autoSeed);

  const seedMatch = /^SEED_SAMPLE_DATA=(.+)$/m.exec(nextEnvContent);
  const seedSampleData = String(env.SEED_SAMPLE_DATA || '').trim()
    || (seedMatch ? seedMatch[1].trim() : '')
    || 'false';
  nextEnvContent = upsertEnvLine(nextEnvContent, 'SEED_SAMPLE_DATA', seedSampleData);

  writeFileSync(targetPath, nextEnvContent, 'utf8');

  const portMatch = /^PORT=(\d+)/m.exec(nextEnvContent);
  const port = String(env.PORT || '').trim() || (portMatch ? portMatch[1] : '3000');
  log(
    `Created local .env from .env.example — Admin review at http://127.0.0.1:${port}/review.html (ADMIN_PASSWORD=${adminPassword}).`,
  );
  return { created: true, path: targetPath, adminPassword, autoSeed, seedSampleData };
}

export function ensureSourcesConfig({
  rootDir = defaultRootDir,
  env = process.env,
  log = console.log,
} = {}) {
  if (isCiOrProduction(env)) {
    return { created: false, skipped: 'ci_or_production' };
  }

  let hasExplicitConfig = Boolean(String(env.SCRAPER_SOURCES_CONFIG || '').trim());
  if (!hasExplicitConfig) {
    const envFilePath = join(rootDir, '.env');
    if (existsSync(envFilePath)) {
      const envContent = readFileSync(envFilePath, 'utf8');
      const match = /^SCRAPER_SOURCES_CONFIG=(.+)$/m.exec(envContent);
      hasExplicitConfig = Boolean(match && match[1].trim());
    }
  }
  if (hasExplicitConfig) {
    return { created: false, skipped: 'explicit_config' };
  }

  const targetPath = join(rootDir, 'python_scraper', 'sources', 'sources.json');
  if (existsSync(targetPath)) {
    return { created: false, skipped: 'already_exists', path: targetPath };
  }

  const examplePath = join(rootDir, 'python_scraper', 'sources', 'sources.example.json');
  if (!existsSync(examplePath)) {
    return { created: false, skipped: 'missing_example' };
  }

  const examplePayload = JSON.parse(readFileSync(examplePath, 'utf8'));
  const rawSources = Array.isArray(examplePayload?.sources) ? examplePayload.sources : [];
  const enabledSourceIds = [];
  const nextSources = rawSources.map(entry => {
    if (!entry || typeof entry !== 'object') return entry;
    const feedUrl = String(entry.feed_url || '').trim();
    const shouldEnable =
      DEFAULT_ENABLED_ID_SET.has(entry.source_id)
      && Boolean(feedUrl)
      && entry.license_type !== 'written_partner_agreement';
    if (shouldEnable) enabledSourceIds.push(entry.source_id);
    return { ...entry, enabled: shouldEnable };
  });

  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, `${JSON.stringify({ ...examplePayload, sources: nextSources }, null, 2)}\n`, 'utf8');
  log(
    `Created local python_scraper/sources/sources.json from sources.example.json with ${enabledSourceIds.length} default regional feeds enabled.`,
  );
  return {
    created: true,
    path: targetPath,
    enabledCount: enabledSourceIds.length,
    enabledSourceIds,
  };
}

export function ensureLocalSetup({
  rootDir = defaultRootDir,
  env = process.env,
  log = console.log,
} = {}) {
  const envResult = ensureEnvFile({ rootDir, env, log });
  const sourcesResult = ensureSourcesConfig({ rootDir, env, log });
  return { env: envResult, sources: sourcesResult };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  ensureLocalSetup();
}
