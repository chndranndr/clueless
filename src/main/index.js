const { logger } = require('../shared/logger');
const { OVERLAY_STATES } = require('../shared/contracts');

function getHealthStatus() {
  return {
    status: 'ok',
    app: 'clueless',
    uptime: process.uptime(),
    node: process.version,
    platform: process.platform,
    initialState: OVERLAY_STATES[0]
  };
}

function start() {
  const health = getHealthStatus();
  logger.info('app_startup', health);
  return health;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--health') || args.includes('--check')) {
    const health = getHealthStatus();
    process.stdout.write(JSON.stringify(health) + '\n');
    process.exit(0);
  }
  start();
}

module.exports = { start, getHealthStatus };
