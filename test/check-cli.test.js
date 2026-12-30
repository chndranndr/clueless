const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clueless check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['src', 'scripts', 'test', 'renderer', '.harness']) {
    fs.mkdirSync(path.join(root, dir));
  }
  fs.copyFileSync(path.join(__dirname, '../scripts/check.js'), path.join(root, 'scripts/check.js'));
  const slots = ['setup', 'dev', 'format', 'check', 'test', 'eval', 'doctor', 'gc'];
  const manifest = {
    schema_version: 2, profile: 'lite', project: { kind: 'fixture', stacks: [] },
    commands: Object.fromEntries(slots.map(slot => [slot, null])),
    capabilities: {}, managed_artifacts: [], deferred: [], evidence_gaps: []
  };
  fs.writeFileSync(path.join(root, '.harness/manifest.json'), JSON.stringify(manifest) + '\n');
  return {
    write: (file, contents) => fs.writeFileSync(path.join(root, file), contents),
    read: file => fs.readFileSync(path.join(root, file), 'utf8'),
    check: (...args) => spawnSync(process.execPath, ['scripts/check.js', ...args], { cwd: root, encoding: 'utf8' })
  };
}

test('format --fix persists clean bytes and reaches a fixed point', t => {
  const f = fixture(t);
  const cases = [
    ['src/with-newline.js', 'const x = 1;   \n', 'const x = 1;\n'],
    ['src/multiple.js', 'a();\t\nb();   \n   \n\n', 'a();\nb();\n'],
    ['src/crlf.js', 'a();  \r\nb();\t', 'a();\r\nb();\r\n'],
    ['src/empty.js', '', ''],
    ['src/notes.md', 'text\t\n\n', 'text\n\n']
  ];
  for (const [file, before] of cases) f.write(file, before);
  const dryRun = f.check('--format');
  assert.equal(dryRun.status, 1);
  for (const [file, before] of cases) assert.equal(f.read(file), before);

  const fixed = f.check('--format', '--fix');
  assert.equal(fixed.status, 0, fixed.stderr);
  for (const [file, , after] of cases) assert.equal(f.read(file), after, file);
  assert.equal(f.check('--format').status, 0);
  assert.equal(f.check('--format', '--fix').status, 0);
  for (const [file, , after] of cases) assert.equal(f.read(file), after, file);
});

test('full check rejects invalid JavaScript in each shipped renderer entry', t => {
  const f = fixture(t);
  for (const name of ['shell', 'capture-surface']) {
    const file = 'renderer/' + name + '.js';
    f.write(file, 'const = ;\n');
    const invalid = f.check();
    assert.equal(invalid.status, 1);
    assert.ok(invalid.stderr.includes(name + '.js'), invalid.stderr);
    f.write(file, 'const ok = true;\n');
  }
  const valid = f.check();
  assert.equal(valid.status, 0, valid.stderr);
});
