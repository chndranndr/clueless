const fs = require('node:fs');
const path = require('node:path');

function setup() {
  const root = path.resolve(__dirname, '..');
  const dirs = [
    '.harness',
    'docs',
    'prompts',
    'renderer/components',
    'renderer/styles',
    'src/main',
    'src/services',
    'src/shared',
    'test',
    'scripts'
  ];

  process.stdout.write('[setup] Verifying workspace directories...\n');
  for (const dir of dirs) {
    const full = path.join(root, dir);
    if (!fs.existsSync(full)) {
      fs.mkdirSync(full, { recursive: true });
      process.stdout.write(`[setup] Created directory: ${dir}\n`);
    }
  }

  process.stdout.write(`[setup] Node version: ${process.version}\n`);
  process.stdout.write('[setup] Environment ready.\n');
  return true;
}

if (require.main === module) {
  setup();
}

module.exports = { setup };
