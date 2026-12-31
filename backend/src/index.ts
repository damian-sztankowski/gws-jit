import dotenv from 'dotenv';
import { createApp } from './app.js';
import { cleanupExpiredSessions, getUsers, verifyPassword } from './db.js';
import { startScheduler, stopScheduler } from './scheduler.js';
import { closeAllSseClients, logStructured } from './events.js';

dotenv.config();

const PORT = Number(process.env.PORT) || 3001;
const app = createApp();

const sessionCleanupInterval = setInterval(() => {
  cleanupExpiredSessions().catch((err) =>
    logStructured('ERROR', 'SESSION', 'Cleanup error', { error: (err as Error).message })
  );
}, 15 * 60 * 1000);

const server = app.listen(PORT, '0.0.0.0', async () => {
  logStructured('INFO', 'SERVER', `Group JIT Server listening on http://0.0.0.0:${PORT}`);
  startScheduler(10000);

  if (process.env.AUTH_MODE !== 'IAP') {
    try {
      const users = await getUsers();
      const user = users.find((u) => u.email.toLowerCase() === 'superadmin@company.com');
      if (user && verifyPassword('password', user.password || '')) {
        logStructured(
          'WARNING',
          'SECURITY',
          "Default bootstrap password detected on 'superadmin@company.com'. Rotate immediately before production use."
        );
      }
    } catch (err) {
      logStructured('ERROR', 'SECURITY', 'Default credentials check failed', {
        error: (err as Error).message
      });
    }
  }
});

let isShuttingDown = false;

function gracefulShutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logStructured('INFO', 'SHUTDOWN', `Received ${signal}. Draining connections...`);

  stopScheduler();
  clearInterval(sessionCleanupInterval);
  closeAllSseClients();

  const forceExitTimer = setTimeout(() => {
    logStructured('WARNING', 'SHUTDOWN', 'Graceful drain timed out; forcing process exit');
    process.exit(0);
  }, 5000);
  forceExitTimer.unref();

  server.close(() => {
    clearTimeout(forceExitTimer);
    logStructured('INFO', 'SHUTDOWN', 'HTTP server closed cleanly.');
    process.exit(0);
  });
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
