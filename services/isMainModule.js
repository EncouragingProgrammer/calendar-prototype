import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function safeRealpath(targetPath, realpathFn) {
  try {
    return realpathFn(targetPath);
  } catch {
    return targetPath;
  }
}

function toNormalizedFileHref(filePath, { platform, realpathFn }) {
  const realOrRaw = safeRealpath(filePath, realpathFn);
  if (platform === 'win32' && /^[a-zA-Z]:[\\/]/.test(realOrRaw)) {
    const slashNormalized = realOrRaw.replace(/\\/g, '/');
    return new URL(`file:///${encodeURI(slashNormalized).replace(/#/g, '%23').replace(/\?/g, '%3F')}`).href;
  }
  return pathToFileURL(resolve(realOrRaw)).href;
}

/**
 * Determine whether the current ES module (`import.meta.url`) is the CLI entry point (`process.argv[1]`).
 * Resolves symlinks/junctions via realpathSync (falling back cleanly to path.resolve) and compares
 * file:// URLs case-insensitively on Windows where drive letters and paths vary across shells.
 */
export function isMainModule(
  metaUrl,
  {
    argv1 = process.argv[1],
    platform = process.platform,
    realpath = realpathSync,
  } = {},
) {
  if (!metaUrl || !argv1) return false;

  const entryHref = toNormalizedFileHref(String(argv1), { platform, realpathFn: realpath });
  let moduleHref = String(metaUrl);
  if (moduleHref.startsWith('file://')) {
    try {
      const modulePath = fileURLToPath(moduleHref);
      moduleHref = toNormalizedFileHref(modulePath, { platform, realpathFn: realpath });
    } catch {
      // Preserve synthetic cross-platform file:// URLs (e.g. win32 unit tests on POSIX).
    }
  }

  if (platform === 'win32') {
    return entryHref.toLowerCase() === moduleHref.toLowerCase();
  }
  return entryHref === moduleHref;
}
