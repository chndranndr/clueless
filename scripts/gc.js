const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const GENERATED_PATHS = Object.freeze(['coverage', 'dist', 'release', 'out', 'tmp', 'temp']);

function isGitRepository() {
  try {
    execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: ROOT, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function isTracked(relativePath) {
  if (!isGitRepository()) return true;
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', relativePath], { cwd: ROOT, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function collectCandidates() {
  return GENERATED_PATHS.filter((relativePath) => fs.existsSync(path.join(ROOT, relativePath)));
}

function run({ apply = false } = {}) {
  const candidates = collectCandidates();
  if (candidates.length === 0) {
    process.stdout.write('[gc] No known generated paths found.\n');
    return true;
  }

  for (const relativePath of candidates) {
    if (!apply) {
      process.stdout.write(`[gc] Would remove ${relativePath} (dry-run).\n`);
      continue;
    }
    if (isTracked(relativePath)) {
      process.stderr.write(`[gc] Refusing tracked path: ${relativePath}\n`);
      return false;
    }
    fs.rmSync(path.join(ROOT, relativePath), { recursive: true, force: true });
    process.stdout.write(`[gc] Removed ${relativePath}.\n`);
  }
  return true;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const dryRun = args.length === 0 || args.includes('--dry-run');
  const unknown = args.filter((arg) => !['--apply', '--dry-run'].includes(arg));
  if (unknown.length > 0 || (apply && dryRun && args.includes('--dry-run'))) {
    process.stderr.write('Usage: node scripts/gc.js [--dry-run|--apply]\n');
    process.exitCode = 1;
  } else {
    process.exitCode = run({ apply: apply && !dryRun }) ? 0 : 1;
  }
}

module.exports = { GENERATED_PATHS, collectCandidates, run };
