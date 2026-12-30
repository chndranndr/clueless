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
    stamp: file => {
      const full = path.join(root, file);
      fs.utimesSync(full, 100, 100);
      return () => fs.statSync(full).mtimeMs;
    },
    read: file => fs.readFileSync(path.join(root, file), 'utf8'),
    run: code => spawnSync(process.execPath, ['-e', code], { cwd: root, encoding: 'utf8' }),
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

for (const [name, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
  test(`format preserves template data and CommonMark breaks/code (${name})`, t => {
    const f = fixture(t);
    const js = [
      'const raw = String.raw;',
      'const nested = raw`outer  ',
      'before ${raw`inner\t',
      'after`}  ',
      'escaped \\` marker  ',
      'end`;',
      'const other = 1;',
      'module.exports = [nested, `cooked  ',
      'end`];',
      ''
    ];
    const md = [
      'ordinary prose', 'hard break  ', 'next line', '',
      '````typescript', 'literal  ', '```', 'literal\t', '````', '',
      '~~~', 'other fence  ', '~~~', '', '    indented code\t', '', 'done', ''
    ];
    const jf = 'src/values.js', mf = 'src/notes.md';
    const expectedJs = js.join(eol), expectedMd = md.join(eol);
    js[0] += '   ';
    js[js.indexOf('const other = 1;')] += ' ';
    js[js.length - 2] += '\t';
    md[0] += ' ';
    md[md.length - 2] += '\t';
    f.write(jf, js.join(eol)); f.write(mf, md.join(eol));
    const evaluated = () => {
      const result = f.run('process.stdout.write(JSON.stringify(require("./src/values.js")))');
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const values = evaluated();
    assert.deepEqual(values, ['outer  \nbefore inner\t\nafter  \nescaped \\` marker  \nend', 'cooked  \nend']);
    const jsTime = f.stamp(jf), mdTime = f.stamp(mf);
    const dry = f.check('--format');
    assert.deepEqual([jsTime(), mdTime()], [100_000, 100_000]);
    assert.equal(dry.status, 1);
    assert.equal(f.read(jf), js.join(eol)); assert.equal(f.read(mf), md.join(eol));
    const fixed = f.check('--format', '--fix');
    assert.equal(fixed.status, 0, fixed.stderr);
    assert.deepEqual(evaluated(), values);
    assert.equal(f.read(jf), expectedJs); assert.equal(f.read(mf), expectedMd);
    f.stamp(jf); f.stamp(mf);
    assert.equal(f.check('--format').status, 0);
    assert.equal(f.check('--format', '--fix').status, 0);
    assert.deepEqual([jsTime(), mdTime()], [100_000, 100_000]);
    assert.equal(f.read(jf), expectedJs); assert.equal(f.read(mf), expectedMd);
  });
}

test('preserves internal blank runs and keeps the first EOF line ending', t => {
  const f = fixture(t);
  const expected = 'a();\n' + '\n'.repeat(64_000) + 'b();\r\n';
  f.write('src/blanks.js', expected + '\n\r\n');
  assert.equal(f.check('--format', '--fix').status, 0);
  assert.equal(f.read('src/blanks.js'), expected);
  assert.equal(f.check('--format').status, 0);
});

test('format treats ambiguous JS and Markdown contexts conservatively', t => {
  const f = fixture(t);
  const complex = [
    ['src/regex.js', 'const tick = /[`]/;\nconst raw = `first  \nlast`;\n'],
    ['src/quoted.md', '> ~~~\n> code  \n> ~~~\n'],
    ['src/html.md', '<pre>\nraw\t\n</pre>\n'],
    ['src/inline.md', 'prefix `first  \nsecond`\n'],
    ['src/escaped.md', 'literal backslash\\ \nnext\n'],
    ['src/unclosed.md', '~~~\nraw\t\n'],
    ['src/blanks.md', 'hard break  \nnext\n\n\n']
  ];
  for (const [file, input] of complex) f.write(file, input);
  assert.equal(f.check('--format').status, 0);
  assert.equal(f.check('--format', '--fix').status, 0);
  for (const [file, input] of complex) assert.equal(f.read(file), input, file);
});

test('format leaves Markdown with lone CR line separators byte-for-byte intact', t => {
  const f = fixture(t);
  const cases = [
    ['src/mixed.md', 'Intro\r\r    literal \t\n\nTail.\n'],
    ['src/cr.md', 'Intro\r\r~~~\rliteral \t\r~~~\r'],
    ['src/incomplete.md', 'Intro\r\r~~~\rliteral \t']
  ];
  for (const [file, input] of cases) f.write(file, input);
  const times = cases.map(([file]) => f.stamp(file));
  assert.equal(f.check('--format').status, 0);
  for (let i = 0; i < 2; i++) {
    assert.equal(f.check('--format', '--fix').status, 0);
    assert.equal(f.check('--format').status, 0);
    for (const [file, input] of cases) assert.equal(f.read(file), input, file);
    assert.deepEqual(times.map(time => time()), [100_000, 100_000, 100_000]);
  }
});
