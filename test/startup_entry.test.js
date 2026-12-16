import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainModule } from '../services/isMainModule.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function checkPortAvailable(port, host = '127.0.0.1') {
  return new Promise(resolvePromise => {
    const probe = createServer();
    probe.once('error', () => resolvePromise(false));
    probe.listen(port, host, () => {
      probe.close(() => resolvePromise(true));
    });
  });
}

function getFreePort(host = '127.0.0.1') {
  return new Promise((resolvePromise, rejectPromise) => {
    const probe = createServer();
    probe.once('error', rejectPromise);
    probe.listen(0, host, () => {
      const { port } = probe.address();
      probe.close(() => resolvePromise(port));
    });
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function killProcessTree(child, pidFile) {
  const trackedPids = [];
  if (pidFile && existsSync(pidFile)) {
    const seen = new Set();
    const lines = readFileSync(pidFile, 'utf8').split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const pid = Number.parseInt(lines[i].trim(), 10);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !seen.has(pid)) {
        seen.add(pid);
        trackedPids.push(pid);
      }
    }
  }

  for (const pid of trackedPids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Ignore already-exited processes.
    }
  }
  if (child && child.exitCode === null) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore already-exited child errors.
    }
  }

  const termDeadline = Date.now() + 1500;
  while (Date.now() < termDeadline) {
    const childDone = !child || child.exitCode !== null;
    const anyTrackedAlive = trackedPids.some(isPidAlive);
    if (childDone && !anyTrackedAlive) break;
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
  }

  for (const pid of trackedPids) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ignore already-exited processes.
      }
    }
  }
  if (child && child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore already-exited child errors.
    }
  }

  const killDeadline = Date.now() + 500;
  while (Date.now() < killDeadline) {
    const childDone = !child || child.exitCode !== null;
    const anyTrackedAlive = trackedPids.some(isPidAlive);
    if (childDone && !anyTrackedAlive) break;
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
  }

  child?.stdout?.destroy();
  child?.stderr?.destroy();
  child?.unref();
}

test('isMainModule handles Windows drive-letter casing, missing realpath targets, and non-matching imports', () => {
  const throwEnoent = () => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };

  assert.equal(
    isMainModule('file:///C:/Users/Test/calendar-prototype/server.js', {
      argv1: 'c:\\Users\\Test\\calendar-prototype\\server.js',
      platform: 'win32',
      realpath: throwEnoent,
    }),
    true,
  );

  assert.equal(
    isMainModule('file:///C:/Users/Test/calendar-prototype/scripts/ensure-env.js', {
      argv1: 'c:\\users\\test\\calendar-prototype\\scripts\\ensure-env.js',
      platform: 'win32',
      realpath: throwEnoent,
    }),
    true,
  );

  assert.equal(
    isMainModule('file:///C:/Users/Test/calendar-prototype/scripts/seed.js', {
      argv1: 'c:\\Users\\Test\\calendar-prototype\\scripts\\seed.js',
      platform: 'win32',
      realpath: throwEnoent,
    }),
    true,
  );

  assert.equal(
    isMainModule('file:///C:/Users/Test/calendar-prototype/server.js', {
      argv1: '',
      platform: 'win32',
    }),
    false,
  );

  assert.equal(
    isMainModule('file:///C:/Users/Test/calendar-prototype/server.js', {
      argv1: 'c:\\Users\\Test\\calendar-prototype\\scripts\\seed.js',
      platform: 'win32',
      realpath: throwEnoent,
    }),
    false,
  );

  assert.equal(
    isMainModule('file:///opt/calendar-prototype/server.js', {
      argv1: '/opt/Calendar-Prototype/server.js',
      platform: 'linux',
      realpath: throwEnoent,
    }),
    false,
  );
});

test('npm start on a fresh clean working tree generates .env, generates sources.json, and binds HTTP server', async () => {
  const cloneDir = mkdtempSync(join(repoRoot, 'test', '.tmp-fresh-start-'));
  let child = null;
  try {
    const filesToCopy = ['package.json', 'server.js', 'app.js', 'db.js', '.env.example'];
    const dirsToCopy = ['data', 'public', 'python_scraper', 'repositories', 'routes', 'scripts', 'services'];

    for (const file of filesToCopy) {
      cpSync(join(repoRoot, file), join(cloneDir, file));
    }
    for (const dir of dirsToCopy) {
      cpSync(join(repoRoot, dir), join(cloneDir, dir), {
        recursive: true,
        filter: src => {
          const lower = src.toLowerCase().replace(/\\/g, '/');
          if (lower.endsWith('/python_scraper/sources/sources.json')) return false;
          if (lower.endsWith('/__pycache__')) return false;
          if (lower.endsWith('.pyc') || lower.endsWith('.http_cache.json') || lower.endsWith('.health.json')) return false;
          return true;
        },
      });
    }

    assert.equal(existsSync(join(cloneDir, '.env')), false);
    assert.equal(existsSync(join(cloneDir, 'python_scraper', 'sources', 'sources.json')), false);

    const port3000Free = await checkPortAvailable(3000, '127.0.0.1');
    const targetPort = port3000Free ? 3000 : await getFreePort('127.0.0.1');
    const launchCwd = process.platform === 'win32'
      ? cloneDir.replace(/^[A-Z]:/, prefix => prefix.toLowerCase())
      : cloneDir;

    const childEnv = { ...process.env, NODE_ENV: 'development' };
    delete childEnv.CI;
    delete childEnv.ADMIN_PASSWORD;
    delete childEnv.SCRAPER_SOURCES_CONFIG;
    delete childEnv.DATABASE_PATH;
    delete childEnv.UPLOAD_DIR;
    if (targetPort !== 3000) {
      childEnv.PORT = String(targetPort);
    } else {
      delete childEnv.PORT;
    }

    const pidFile = join(cloneDir, '.test-pids.txt');
    const preloadPath = join(cloneDir, '.test-track-pid.mjs');
    writeFileSync(
      preloadPath,
      "import { appendFileSync } from 'node:fs';\nif (process.env.TEST_PID_LOG) appendFileSync(process.env.TEST_PID_LOG, `${process.pid}\\n`);\n",
      'utf8',
    );
    childEnv.TEST_PID_LOG = pidFile;
    childEnv.NODE_OPTIONS = `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ''}--import=${pathToFileURL(preloadPath).href}`;

    child = process.platform === 'win32'
      ? spawn('cmd.exe', ['/d', '/s', '/c', 'npm start'], {
          cwd: launchCwd,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      : spawn('npm', ['start'], {
          cwd: launchCwd,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });

    const expectedLine = `Calendar running at http://127.0.0.1:${targetPort}`;
    const deadline = Date.now() + 15000;
    while (!stdout.includes(expectedLine)) {
      if (child.exitCode !== null) {
        throw new Error(`npm start exited prematurely (${child.exitCode}).\nstdout:\n${stdout}\nstderr:\n${stderr}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for '${expectedLine}'.\nstdout:\n${stdout}\nstderr:\n${stderr}`);
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
    }

    assert.equal(existsSync(join(cloneDir, '.env')), true);
    const envContent = readFileSync(join(cloneDir, '.env'), 'utf8');
    assert.match(envContent, /^ADMIN_PASSWORD=local-review-pass$/m);
    assert.match(envContent, /^AUTO_SEED=false$/m);

    const sourcesPath = join(cloneDir, 'python_scraper', 'sources', 'sources.json');
    assert.equal(existsSync(sourcesPath), true);
    const sourcesPayload = JSON.parse(readFileSync(sourcesPath, 'utf8'));
    assert.ok(Array.isArray(sourcesPayload.sources) && sourcesPayload.sources.some(s => s.enabled === true));

    const eventsRes = await fetch(`http://127.0.0.1:${targetPort}/api/events`);
    assert.equal(eventsRes.status, 200);
    assert.deepEqual(await eventsRes.json(), []);

    const reviewRes = await fetch(`http://127.0.0.1:${targetPort}/review.html`);
    assert.equal(reviewRes.status, 200);
  } finally {
    await killProcessTree(child, join(cloneDir, '.test-pids.txt'));
    rmSync(cloneDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  }
});
