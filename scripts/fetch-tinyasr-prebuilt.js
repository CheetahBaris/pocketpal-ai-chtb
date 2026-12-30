#!/usr/bin/env node
/**
 * fetch-tinyasr-prebuilt.js — downloads the pinned prebuilt libtinyasr.a + C
 * headers for Android into android/app/src/main/jni/prebuilt/ (gitignored),
 * where jni/CMakeLists.txt links them.
 *
 * Usage:
 *   node scripts/fetch-tinyasr-prebuilt.js          # fetch missing / stale files
 *   node scripts/fetch-tinyasr-prebuilt.js --force  # re-download even if present
 *
 * Idempotent: a file already on disk whose sha256 matches the pin is skipped,
 * so re-running is cheap and safe. Downloads go to a .tmp sibling and are
 * renamed into place only after the hash verifies, so an interrupted run never
 * leaves a half-written archive that CMake would happily link.
 *
 * Not wired into `postinstall` on purpose: a fresh clone or an offline CI
 * install must not fail because this ran. Without the prebuilt the app still
 * builds — CMake reports the TinyASR engine unavailable and whisper keeps
 * working. Run this manually (or from the release prep) before an Android
 * build that should ship TinyASR.
 *
 * Standalone on purpose: Node >= 22 global fetch + crypto, no dependencies.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PIN = require('./tinyasr-prebuilt.json');
const OUT_DIR = path.join(
  __dirname,
  '..',
  'android',
  'app',
  'src',
  'main',
  'jni',
  'prebuilt',
);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function log(msg) {
  process.stdout.write(msg + '\n');
}

async function download(url) {
  const res = await fetch(url, {redirect: 'follow'});
  if (!res.ok) {
    throw new Error(`GET ${url} -> HTTP ${res.status} ${res.statusText}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Ensure `dest` holds a file whose sha256 is `expected`. Downloads to a temp
 * sibling, verifies, then renames. Returns 'skipped' | 'downloaded'.
 */
async function ensureFile(url, dest, expected) {
  fs.mkdirSync(path.dirname(dest), {recursive: true});
  if (fs.existsSync(dest)) {
    const existing = sha256(fs.readFileSync(dest));
    if (existing === expected) {
      return 'skipped';
    }
    log(`  hash mismatch, re-downloading: ${path.basename(dest)}`);
  }
  const buf = await download(url);
  const actual = sha256(buf);
  if (actual !== expected) {
    throw new Error(
      `sha256 mismatch for ${path.basename(dest)}\n` +
        `    expected ${expected}\n    actual   ${actual}`,
    );
  }
  const tmp = dest + '.tmp';
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, dest);
  return 'downloaded';
}

async function main() {
  const force = process.argv.includes('--force');
  if (force) {
    log('--force: ignoring existing files');
  }
  log(
    `TinyASR prebuilt ${PIN.version} (${PIN.commit}) from ${PIN.repo}@${PIN.tag}`,
  );

  // Shared C headers (same for every ABI).
  for (const [name, sha] of Object.entries(PIN.headers)) {
    const dest = path.join(OUT_DIR, 'include', name);
    if (force && fs.existsSync(dest)) fs.rmSync(dest);
    const status = await ensureFile(`${PIN.baseUrl}/${name}`, dest, sha);
    log(`  include/${name}: ${status}`);
  }

  // Per-ABI static library.
  for (const [abi, spec] of Object.entries(PIN.abis)) {
    const dest = path.join(OUT_DIR, abi, 'libtinyasr.a');
    if (force && fs.existsSync(dest)) fs.rmSync(dest);
    const url = `${PIN.baseUrl}/${spec.asset}`;
    const status = await ensureFile(url, dest, spec.sha256);
    log(`  ${abi}/libtinyasr.a: ${status} (${spec.size} bytes)`);
  }

  log(`done -> ${path.relative(process.cwd(), OUT_DIR)}`);
}

main().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
