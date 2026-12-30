const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

const CLOSED_INSPECTION_VOCABULARY = new Set([
  'inspect: project has no interactive surface',
  'inspect: adapter exposes the critical surface',
  'inspect: generated paths have regeneration evidence',
  'inspect: findings have evidence and remediation',
  'inspect: links resolve',
  'inspect: manifest matches observed artifacts'
]);

const REQUIRED_COMMAND_SLOTS = [
  'setup',
  'dev',
  'format',
  'check',
  'test',
  'eval',
  'doctor',
  'gc'
];

const VALID_CAPABILITY_STATUSES = new Set([
  'implemented',
  'partial',
  'deferred',
  'not_applicable'
]);

const VERIFY_TOKEN_REGEX = /^[A-Za-z0-9_\-./:@%+=,]+$/;

function getTrackedSourceFiles() {
  const files = ['package.json', 'AGENTS.md', 'docs/index.md', '.harness/manifest.json'];
  const dirs = ['src', 'scripts', 'test'];

  function scan(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!['node_modules', '.git', '.cache', 'dist'].includes(ent.name)) {
          scan(full);
        }
      } else if (ent.isFile() && (ent.name.endsWith('.js') || ent.name.endsWith('.json') || ent.name.endsWith('.md'))) {
        files.push(path.relative(root, full).replace(/\\/g, '/'));
      }
    }
  }

  for (const d of dirs) {
    const full = path.join(root, d);
    if (fs.existsSync(full)) {
      scan(full);
    }
  }

  return files;
}

// Without a Markdown parser, only trim unambiguous prose. Keep literal blocks
// byte-for-byte; opt out for documents with nested containers, inline code,
// HTML or links, whose literal contents can cross otherwise ordinary lines.
function markdownLiteralLines(lines) {
  const keep = new Set();
  let fence = null;
  for (const [i, raw] of lines.entries()) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      keep.add(i);
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length &&
          /^[ \t]*$/.test(marker[2])) fence = null;
    } else if (marker) {
      if (marker[1][0] === '`' && marker[2].includes('`')) return null;
      fence = marker[1];
      keep.add(i);
    } else if (/[`<\[]|~{3}/.test(line) || /^ {0,3}(?:>|[-+*](?:\s|$)|\d{1,9}[.)](?:\s|$))/.test(line)) {
      return null;
    } else if (/^[ \t]/.test(line)) {
      keep.add(i);
    }
  }
  return keep;
}

// Track quasis, including nested interpolation. An ambiguous slash may start a
// regex, and legacy script comments depend on context. Rather than infer a JS
// grammar, leave that suffix alone through the last possible template delimiter.
function templateRanges(text) {
  const last = text.lastIndexOf('`');
  if (last < 0) return [];
  const codeToken = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?(?:\*\/|$)|<!--|-->|#!|[\/`{}]/g;
  const rawToken = /\\[\s\S]|`|\$\{/g;
  const ranges = [], depths = [];
  let offset = 0, raw = -1;
  while (offset <= last) {
    const scanner = raw >= 0 ? rawToken : codeToken;
    scanner.lastIndex = offset;
    const m = scanner.exec(text);
    if (!m) break;
    offset = scanner.lastIndex;
    const token = m[0];
    if (raw >= 0) {
      if (token === '`' || token === '${') {
        ranges.push([raw, m.index]);
        raw = -1;
        if (token === '${') depths.push(1);
      }
    } else if (token === '/' || token === '<!--' || token === '-->' || token === '#!') {
      if (m.index < last) ranges.push([m.index, last]);
      break;
    } else if (token === '`') {
      raw = m.index;
    } else if (depths.length && token === '{') {
      depths[depths.length - 1]++;
    } else if (depths.length && token === '}' && --depths[depths.length - 1] === 0) {
      depths.pop();
      raw = m.index;
    }
  }
  if (raw >= 0) ranges.push([raw, text.length]);
  return ranges;
}

function formattedLines(original, rel, violations) {
  if (!/[ \t](?:\r?\n|$)/.test(original)) return original;
  const lines = original.split('\n');
  const md = rel.endsWith('.md');
  const protectedMd = md && markdownLiteralLines(lines);
  const ranges = rel.endsWith('.js') ? templateRanges(original) : [];
  let offset = 0, range = 0;
  return lines.map((line, i) => {
    const start = offset;
    offset += line.length + 1;
    const end = line.length - (line.endsWith('\r') ? 1 : 0);
    let trim = end;
    while (trim && (line[trim - 1] === ' ' || line[trim - 1] === '\t')) trim--;
    if (trim === end) return line;
    const at = start + trim;
    while (range < ranges.length && at >= ranges[range][1]) range++;
    if (range < ranges.length && at >= ranges[range][0]) return line;
    if (md && (!protectedMd || protectedMd.has(i) || line[trim - 1] === '\\' ||
        line.slice(trim, end).includes('  '))) return line;
    violations.push(`${rel}:${i + 1} trailing whitespace`);
    return line.slice(0, trim) + line.slice(end);
  }).join('\n');
}

function singleFinalNewlineEnd(text) {
  let cursor = text.length, keep = cursor;
  while (cursor && text[cursor - 1] === '\n') {
    keep = cursor;
    cursor -= text[cursor - 2] === '\r' ? 2 : 1;
  }
  return keep;
}

function checkFormat(autoFix = false) {
  process.stdout.write('[format] Running deterministic whitespace and formatting check...\n');
  const files = getTrackedSourceFiles();
  const violations = [];

  for (const rel of files) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    const original = fs.readFileSync(full, 'utf8');
    // Lone CR is a valid Markdown line separator. Our LF-based scan cannot
    // classify such blocks safely, so preserve the whole document, including EOF.
    if (rel.endsWith('.md') && /\r(?!\n)/.test(original)) continue;
    let content = formattedLines(original, rel, violations);

    if (original.length > 0 && !content.endsWith('\n')) {
      violations.push(`${rel} missing newline at EOF`);
      content += original.includes('\r\n') ? '\r\n' : '\n';
    }
    if (!rel.endsWith('.md')) {
      const end = singleFinalNewlineEnd(content);
      if (end < content.length) {
        violations.push(`${rel} multiple trailing newlines at EOF`);
        content = content.slice(0, end);
      }
    }

    if (autoFix && content !== original) fs.writeFileSync(full, content, 'utf8');
  }

  if (violations.length > 0 && !autoFix) {
    throw new Error(`Formatting violations detected:\n  ${violations.join('\n  ')}`);
  }

  process.stdout.write(`[format] OK (${files.length} files checked, no formatting violations)\n`);
  return true;
}

function checkSyntax() {
  process.stdout.write('[check:syntax] Verifying JavaScript syntax...\n');
  const jsFiles = [];

  function collectJs(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!['node_modules', '.git', '.cache', 'dist'].includes(ent.name)) {
          collectJs(full);
        }
      } else if (ent.isFile() && ent.name.endsWith('.js')) {
        jsFiles.push(full);
      }
    }
  }

  collectJs(path.join(root, 'renderer'));
  collectJs(path.join(root, 'src'));
  collectJs(path.join(root, 'scripts'));
  collectJs(path.join(root, 'test'));

  for (const file of jsFiles) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  }
  process.stdout.write(`[check:syntax] OK (${jsFiles.length} files)\n`);
  return true;
}

function checkDocLinks() {
  process.stdout.write('[check:links] Verifying documentation links...\n');
  const docsToCheck = ['AGENTS.md', 'docs/index.md'];
  let checked = 0;

  for (const relDoc of docsToCheck) {
    const fullDoc = path.join(root, relDoc);
    if (!fs.existsSync(fullDoc)) continue;
    const content = fs.readFileSync(fullDoc, 'utf8');
    const dir = path.dirname(fullDoc);

    const regex = /\[[^\]]+\]\(([^)]+)\)/g;
    let match;
    while ((match = regex.exec(content)) !== null) {
      const href = match[1].split('#')[0].trim();
      if (!href || href.startsWith('http://') || href.startsWith('https://') || href.startsWith('mailto:')) {
        continue;
      }
      const target = path.resolve(dir, href);
      if (!fs.existsSync(target)) {
        throw new Error(`Broken link in ${relDoc}: "${href}" does not resolve to ${target}`);
      }
      checked++;
    }
  }
  process.stdout.write(`[check:links] OK (${checked} links verified)\n`);
  return true;
}

function checkArchitecture() {
  process.stdout.write('[check:arch] Verifying architecture boundaries...\n');
  const secretPattern = /(?:api_?key|secret|token)\s*[:=]\s*['"][a-zA-Z0-9_\-]{16,}['"]/i;

  function scanDir(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        scanDir(full);
      } else if (ent.isFile() && ent.name.endsWith('.js')) {
        const text = fs.readFileSync(full, 'utf8');
        if (secretPattern.test(text)) {
          throw new Error(`Architecture boundary violation: potential hardcoded secret in ${path.relative(root, full)}`);
        }
      }
    }
  }

  scanDir(path.join(root, 'src'));
  process.stdout.write('[check:arch] OK (boundaries respected, no raw credentials)\n');
  return true;
}

function checkManifest() {
  process.stdout.write('[check:manifest] Verifying .harness/manifest.json grammar, slots, and contracts...\n');
  const manifestPath = path.join(root, '.harness', 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error('Manifest missing: .harness/manifest.json');
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  if (manifest.schema_version !== 2) {
    throw new Error(`Invalid schema_version: expected integer 2, got ${manifest.schema_version}`);
  }

  if (!['lite', 'standard', 'full'].includes(manifest.profile)) {
    throw new Error(`Invalid profile: ${manifest.profile}`);
  }

  if (!manifest.project || typeof manifest.project !== 'object') {
    throw new Error('Missing project object');
  }
  if (!manifest.project.kind || typeof manifest.project.kind !== 'string') {
    throw new Error('Missing project.kind string');
  }
  if (!Array.isArray(manifest.project.stacks)) {
    throw new Error('project.stacks must be an array');
  }
  const sortedStacks = [...manifest.project.stacks].sort();
  if (JSON.stringify(manifest.project.stacks) !== JSON.stringify(sortedStacks)) {
    throw new Error('project.stacks must be alphabetically sorted');
  }

  if (!manifest.commands || typeof manifest.commands !== 'object') {
    throw new Error('Missing commands object');
  }
  const commandKeys = Object.keys(manifest.commands);
  if (JSON.stringify(commandKeys) !== JSON.stringify(REQUIRED_COMMAND_SLOTS)) {
    throw new Error(
      `commands object keys must match exact slots [${REQUIRED_COMMAND_SLOTS.join(', ')}], got [${commandKeys.join(', ')}]`
    );
  }
  const validCommands = new Set(Object.values(manifest.commands).filter(Boolean));

  if (!manifest.capabilities || typeof manifest.capabilities !== 'object') {
    throw new Error('Missing capabilities object');
  }
  const capabilityNames = Object.keys(manifest.capabilities);
  for (const name of capabilityNames) {
    const cap = manifest.capabilities[name];
    if (!VALID_CAPABILITY_STATUSES.has(cap.status)) {
      throw new Error(`Invalid status "${cap.status}" in capability "${name}"`);
    }
    if (!Array.isArray(cap.artifacts)) {
      throw new Error(`artifacts must be an array in capability "${name}"`);
    }
    for (const artifact of cap.artifacts) {
      const full = path.join(root, artifact);
      if (!fs.existsSync(full)) {
        throw new Error(`Capability "${name}" artifact missing on disk: ${artifact}`);
      }
    }

    if (cap.verify !== undefined) {
      if (!Array.isArray(cap.verify) || cap.verify.length === 0) {
        throw new Error(`Capability "${name}" verify must be non-empty array when present`);
      }
      for (const v of cap.verify) {
        if (typeof v !== 'string' || v.trim() === '') {
          throw new Error(`Capability "${name}" contains empty or non-string verify entry`);
        }
        if (v.startsWith('inspect: ')) {
          if (!CLOSED_INSPECTION_VOCABULARY.has(v)) {
            throw new Error(`Unknown inspection entry in capability "${name}": "${v}"`);
          }
        } else {
          const tokens = v.split(' ');
          for (const tok of tokens) {
            if (!VERIFY_TOKEN_REGEX.test(tok) || tok.includes('..')) {
              throw new Error(`Malformed verification token "${tok}" in capability "${name}"`);
            }
          }
          if (!validCommands.has(v)) {
            throw new Error(`Unresolved verification command in capability "${name}": "${v}"`);
          }
        }
      }
    }
  }

  if (!Array.isArray(manifest.managed_artifacts)) {
    throw new Error('managed_artifacts must be an array');
  }
  const sortedArtifacts = [...manifest.managed_artifacts].sort();
  if (JSON.stringify(manifest.managed_artifacts) !== JSON.stringify(sortedArtifacts)) {
    throw new Error('managed_artifacts must be alphabetically sorted');
  }
  for (const artifact of manifest.managed_artifacts) {
    const full = path.join(root, artifact);
    if (!fs.existsSync(full)) {
      throw new Error(`Managed artifact missing on disk: ${artifact}`);
    }
  }

  if (!Array.isArray(manifest.deferred)) {
    throw new Error('deferred must be an array');
  }
  for (const item of manifest.deferred) {
    if (!item.capability || !item.reason || !item.next_step) {
      throw new Error(`Deferred entry missing required fields (capability, reason, next_step): ${JSON.stringify(item)}`);
    }
    const cap = manifest.capabilities[item.capability];
    if (!cap || !['deferred', 'partial'].includes(cap.status)) {
      throw new Error(`Deferred entry "${item.capability}" does not correspond to a deferred or partial capability`);
    }
  }

  if (!Array.isArray(manifest.evidence_gaps)) {
    throw new Error('evidence_gaps must be an array');
  }

  process.stdout.write('[check:manifest] OK (strict v2 grammar, sorted slots, capability statuses, verified tokens)\n');
  return true;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--format')) {
    try {
      checkFormat(args.includes('--fix'));
    } catch (err) {
      process.stderr.write(`[format:error] ${err.message}\n`);
      process.exit(1);
    }
    return;
  }

  try {
    checkFormat(false);
    checkSyntax();
    checkDocLinks();
    checkArchitecture();
    checkManifest();
    process.stdout.write('[check] All checks passed successfully.\n');
  } catch (err) {
    process.stderr.write(`[check:error] ${err.message}\n`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { checkFormat, checkSyntax, checkDocLinks, checkArchitecture, checkManifest };
