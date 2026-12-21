'use strict';
const { createSessionServer } = require('./sessions');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
// Forged X-Role headers are always disabled in server runtime; the demo UI uses /auth/demo JWTs.
const allowDemoRoleHeader = false;
const demo = createSessionServer({ appOpts: { allowDemoRoleHeader } });

const server = demo.app.listen(PORT, HOST, () => {
  console.log(`Golden Hour OS backend listening on ${HOST}:${PORT} (node ${process.version}, session isolation ${demo.isolation ? 'on' : 'off'})`);
});

// Rule 7: the escalation deadline must fire even when no client is polling. With one
// database per visitor, every live session is ticked; an idle one is not.
const timer = setInterval(() => demo.tickAll(), 1000);
timer.unref();

// Idle sessions are dropped so a long-running free-tier instance does not accumulate them.
const sweeper = setInterval(() => demo.sweep(), 60 * 1000);
sweeper.unref();

function shutdown() {
  clearInterval(timer);
  clearInterval(sweeper);
  demo.close();
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
