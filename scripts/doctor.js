const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkManifest } = require('./check');

const ROOT = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT, '.harness', 'manifest.json');
const PACKAGE_PATH = path.join(ROOT, 'package.json');
const npm = process.env.npm_execpath
  ? { command: process.env.npm_node_execpath || process.execPath, args: [process.env.npm_execpath] }
  : process.platform === 'win32'
    ? { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'npm.cmd'] }
    : { command: 'npm', args: [] };
const checks = Object.freeze([
  { slot: 'check', declared: 'npm run check', args: ['run', 'check'] },
  { slot: 'test', declared: 'npm test', args: ['test'] },
  { slot: 'gc', declared: 'npm run gc', args: ['run', 'gc'] }
]);
const skipReasons = Object.freeze({
  setup: 'mutates workspace state; doctor is check-only',
  dev: 'not run by the check-only doctor',
  format: 'covered by npm run check',
  eval: 'no command recorded',
  doctor: 'would recurse into doctor'
});

function report(status, label, detail) {
  const suffix = detail ? ` — ${detail}` : '';
  process.stdout.write(`[doctor] ${status} ${label}${suffix}\n`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function scriptName(command) {
  if (command === 'npm test') return 'test';
  const match = /^npm run ([A-Za-z0-9:_-]+)$/.exec(command);
  return match ? match[1] : null;
}

function inspectManifest() {
  try {
    checkManifest();
    const manifest = readJson(MANIFEST_PATH);
    const packageJson = readJson(PACKAGE_PATH);

    for (const [slot, declared] of Object.entries(manifest.commands)) {
      if (declared === null) {
        report('SKIPPED', `${slot} declaration`, 'no command recorded');
        continue;
      }
      const script = scriptName(declared);
      if (!script || typeof packageJson.scripts?.[script] !== 'string') {
        throw new Error(`Manifest command "${slot}" does not resolve: ${declared}`);
      }
      report('PASS', `${slot} declaration`, `${declared} resolves to package script "${script}"`);
    }
    return manifest;
  } catch (error) {
    report('FAIL', 'manifest inspection', error.message);
    return null;
  }
}

function runCommand(check) {
  const command = [...npm.args, ...check.args];
  process.stdout.write(`[doctor] RUN ${check.slot}: ${npm.command} ${command.join(' ')}\n`);
  const result = spawnSync(npm.command, command, { cwd: ROOT, stdio: 'inherit' });
  if (result.error) {
    report('FAIL', check.slot, result.error.message);
    return false;
  }
  if (result.status !== 0) {
    report('FAIL', check.slot, `exit ${result.status ?? 'signal'}`);
    return false;
  }
  report('PASS', check.slot, 'completed');
  return true;
}

function run() {
  const manifest = inspectManifest();
  if (!manifest) return false;

  let passed = true;
  for (const [slot, declared] of Object.entries(manifest.commands)) {
    if (declared === null) continue;
    const check = checks.find((candidate) => candidate.slot === slot && candidate.declared === declared);
    if (check) {
      passed = runCommand(check) && passed;
      continue;
    }
    report('SKIPPED', slot, skipReasons[slot] || 'no safe doctor execution policy');
  }

  report(passed ? 'PASS' : 'FAIL', 'doctor', passed
    ? 'all allowed checks passed; skipped commands were reported'
    : 'one or more checks failed');
  return passed;
}

if (require.main === module) process.exitCode = run() ? 0 : 1;

module.exports = { checks, run, scriptName };
