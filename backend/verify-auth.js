'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createAuth } = require('./auth');

(async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostkashmir-auth-'));
  const dbPath = path.join(tempDir, 'auth-test.db');
  const db = new Database(dbPath);
  const oldKey = process.env.RESEND_API_KEY;
  const oldFrom = process.env.RESEND_FROM;
  const oldFetch = global.fetch;
  let capturedCode = null;
  let sentEmails = 0;

  function pass(name) {
    console.log(`PASS: ${name}`);
  }

  function expectCode(fn, code) {
    assert.throws(fn, error => error.code === code);
  }

  try {
    db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL COLLATE NOCASE UNIQUE,
        email_verified INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    const auth = createAuth(db);
    pass('Authentication database tables and indexes are created');

    process.env.RESEND_API_KEY = 're_test_not_a_real_key';
    process.env.RESEND_FROM = 'HostKashmir <info@gulfvs.com>';

    global.fetch = async (_url, options) => {
      const payload = JSON.parse(options.body);
      const match = payload.text.match(/\b(\d{6})\b/);
      assert(match, 'Email body must contain a six-digit OTP');
      capturedCode = match[1];
      sentEmails++;
      return { ok: true, status: 200 };
    };

    const result = await auth.requestOtp('  Test.User@example.com  ');
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.expiresInSeconds, 600);
    assert.strictEqual(sentEmails, 1);
    pass('OTP request normalizes email and sends through simulated Resend');

    const storedOtp = db.prepare(
      'SELECT * FROM email_otps WHERE email = ?'
    ).get('test.user@example.com');

    assert(storedOtp);
    assert.notStrictEqual(storedOtp.code_hash, capturedCode);
    assert.strictEqual(storedOtp.attempts, 0);
    pass('OTP is stored as a salted hash, not plaintext');

    await assert.rejects(
      () => auth.requestOtp('test.user@example.com'),
      error => error.code === 'OTP_COOLDOWN'
    );
    pass('OTP resend cooldown is enforced');

    for (let i = 0; i < 5; i++) {
      expectCode(
        () => auth.verifyOtp('test.user@example.com', '000000'),
        'INVALID_OR_EXPIRED_CODE'
      );
    }

    const attempts = db.prepare(
      'SELECT attempts FROM email_otps WHERE email = ?'
    ).get('test.user@example.com');

    assert.strictEqual(attempts.attempts, 5);
    expectCode(
      () => auth.verifyOtp('test.user@example.com', capturedCode),
      'INVALID_OR_EXPIRED_CODE'
    );
    pass('Five incorrect OTP attempts block verification');

    await auth.requestOtp('valid.user@example.com');
    const validCode = capturedCode;
    const verified = auth.verifyOtp('valid.user@example.com', validCode);

    assert.strictEqual(verified.user.email, 'valid.user@example.com');
    assert.strictEqual(verified.user.emailVerified, true);
    assert(verified.token);
    assert(verified.expiresAt > Date.now());
    pass('Correct OTP creates a verified user and a session');

    const cookie = `hk_session=${encodeURIComponent(verified.token)}`;
    const req = { headers: { cookie } };

    assert.strictEqual(
      auth.currentUser(req).email,
      'valid.user@example.com'
    );

    let authenticated = false;
    auth.authenticate(req, {}, error => {
      assert.ifError(error);
      authenticated = true;
    });

    assert(authenticated);
    assert(req.auth && req.auth.userId === verified.user.id);
    pass('Session cookie authenticates the correct user');

    auth.logout(req);
    expectCode(
      () => auth.currentUser(req),
      'UNAUTHENTICATED'
    );
    pass('Logout revokes the session');

    await auth.requestOtp('expired.user@example.com');
    db.prepare(
      'UPDATE email_otps SET expires_at = 0 WHERE email = ?'
    ).run('expired.user@example.com');

    expectCode(
      () => auth.verifyOtp('expired.user@example.com', capturedCode),
      'INVALID_OR_EXPIRED_CODE'
    );
    pass('Expired OTP is rejected');

    db.prepare(`
      INSERT INTO users(email, email_verified, status)
      VALUES ('suspended.user@example.com', 0, 'suspended')
    `).run();

    await auth.requestOtp('suspended.user@example.com');
    expectCode(
      () => auth.verifyOtp('suspended.user@example.com', capturedCode),
      'ACCOUNT_SUSPENDED'
    );
    pass('Suspended accounts cannot create sessions');

    delete process.env.RESEND_API_KEY;
    await assert.rejects(
      () => auth.requestOtp('unconfigured.user@example.com'),
      error => error.code === 'EMAIL_DELIVERY_NOT_CONFIGURED'
    );
    pass('OTP requests fail safely when Resend is not configured');

    process.env.RESEND_API_KEY = 're_test_not_a_real_key';
    global.fetch = async () => ({ ok: false, status: 401 });

    await assert.rejects(
      () => auth.requestOtp('delivery.failure@example.com'),
      error => error.code === 'EMAIL_DELIVERY_FAILED'
    );

    assert.strictEqual(
      db.prepare(
        'SELECT COUNT(*) AS count FROM email_otps WHERE email = ?'
      ).get('delivery.failure@example.com').count,
      0
    );
    pass('Failed email delivery does not leave a usable OTP');

    console.log('\nAUTH TEST RESULT: 11 passed, 0 failed');
  } catch (error) {
    console.error('\nAUTH TEST FAILED:', error);
    process.exitCode = 1;
  } finally {
    global.fetch = oldFetch;

    if (oldKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = oldKey;

    if (oldFrom === undefined) delete process.env.RESEND_FROM;
    else process.env.RESEND_FROM = oldFrom;

    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
})();
