'use strict';

const { createApp } = require('./api');
const { createAuth } = require('./auth');
const db = require('./database');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';

const auth = createAuth(db);
const app = createApp({
  auth,
  authenticate: auth.authenticate
});


if (require.main === module) {
  const server = app.listen(PORT, HOST, () => {
    console.log(`HostKashmir backend running at http://${HOST}:${PORT}`);
    console.log('Email authentication module loaded.');
    console.log(
      process.env.RESEND_API_KEY
        ? 'Resend email delivery is configured.'
        : 'Resend email delivery is not configured; OTP requests are disabled.'
    );
  });

  process.on('SIGTERM', () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });

  process.on('SIGINT', () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  });
}

module.exports = app;
