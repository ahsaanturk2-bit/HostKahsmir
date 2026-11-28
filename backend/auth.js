'use strict';

const crypto = require('crypto');

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_MS = 60 * 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;

class AuthError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return null;
  }
  return email;
}


function validateName(value) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!name) {
    throw new AuthError(400, 'NAME_REQUIRED', 'Please enter your full name to finish setting up your account.');
  }
  if (name.length < 2 || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new AuthError(400, 'INVALID_NAME', 'Your name must be between 2 and 80 characters.');
  }
  return name;
}

function cookieValue(header, name) {
  if (!header) return null;
  for (const item of header.split(';')) {
    const index = item.indexOf('=');
    if (index < 0) continue;
    if (item.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(item.slice(index + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function createAuth(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_otps (
      email TEXT PRIMARY KEY COLLATE NOCASE,
      code_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_sent_at INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user_id
      ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at
      ON sessions(expires_at);
  `);


  // Safely migrate existing production databases without deleting customer data.
  const userColumns = db.prepare('PRAGMA table_info(users)').all();
  if (!userColumns.some(column => column.name === 'name')) {
    db.exec('ALTER TABLE users ADD COLUMN name TEXT');
  }

  const insertOtp = db.prepare(`
    INSERT INTO email_otps(email, code_hash, salt, expires_at, attempts, last_sent_at)
    VALUES (?, ?, ?, ?, 0, ?)
    ON CONFLICT(email) DO UPDATE SET
      code_hash = excluded.code_hash,
      salt = excluded.salt,
      expires_at = excluded.expires_at,
      attempts = 0,
      last_sent_at = excluded.last_sent_at
  `);

  const deleteOtp = db.prepare('DELETE FROM email_otps WHERE email = ?');

  function requireConfiguration() {
    if (!process.env.RESEND_API_KEY) {
      throw new AuthError(
        503,
        'EMAIL_DELIVERY_NOT_CONFIGURED',
        'Email verification is temporarily unavailable.'
      );
    }
  }

  async function sendEmail(email, code) {
    requireConfiguration();

    const from = process.env.RESEND_FROM || 'HostKashmir <info@gulfvs.com>';

    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from,
        to: [email],
        subject: 'Your HostKashmir verification code',
        text:
          `Your HostKashmir verification code is ${code}.\n\n` +
          'This code expires in 10 minutes. If you did not request it, ignore this email.'
      }),
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      const error = new Error(`Resend returned HTTP ${response.status}`);
      error.code = 'EMAIL_DELIVERY_FAILED';
      throw error;
    }
  }

  async function requestOtp(value) {
    const email = normalizeEmail(value);
    if (!email) {
      throw new AuthError(400, 'INVALID_EMAIL', 'Enter a valid email address.');
    }

    requireConfiguration();

    const now = Date.now();
    const previous = db.prepare(
      'SELECT last_sent_at FROM email_otps WHERE email = ?'
    ).get(email);

    if (previous && now - previous.last_sent_at < OTP_RESEND_MS) {
      throw new AuthError(
        429,
        'OTP_COOLDOWN',
        'Please wait before requesting another code.'
      );
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const salt = crypto.randomBytes(16).toString('hex');
    const codeHash = crypto
      .createHash('sha256')
      .update(`${salt}:${code}`)
      .digest('hex');

    insertOtp.run(email, codeHash, salt, now + OTP_TTL_MS, now);

    try {
      await sendEmail(email, code);
    } catch (error) {
      deleteOtp.run(email);
      throw new AuthError(
        502,
        'EMAIL_DELIVERY_FAILED',
        'We could not send your verification email. Please try again later.'
      );
    }

    return {
      success: true,
      message: 'If the address can receive email, a verification code has been sent.',
      expiresInSeconds: OTP_TTL_MS / 1000
    };
  }

  function hashToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  function verifyOtp(value, suppliedCode, suppliedName) {
    const email = normalizeEmail(value);

    if (!email || typeof suppliedCode !== 'string' ||
        !/^\d{6}$/.test(suppliedCode)) {
      throw new AuthError(400, 'INVALID_INPUT', 'Enter your email and six-digit code.');
    }

    const otp = db.prepare(
      'SELECT * FROM email_otps WHERE email = ?'
    ).get(email);

    if (!otp) {
      throw new AuthError(401, 'INVALID_OR_EXPIRED_CODE', 'The code is invalid or expired.');
    }

    const now = Date.now();

    if (now > otp.expires_at || otp.attempts >= MAX_ATTEMPTS) {
      deleteOtp.run(email);
      throw new AuthError(401, 'INVALID_OR_EXPIRED_CODE', 'The code is invalid or expired.');
    }

    const candidate = crypto.createHash('sha256')
      .update(`${otp.salt}:${suppliedCode}`)
      .digest();

    const expected = Buffer.from(otp.code_hash, 'hex');

    if (candidate.length !== expected.length ||
        !crypto.timingSafeEqual(candidate, expected)) {
      db.prepare(
        'UPDATE email_otps SET attempts = attempts + 1 WHERE email = ?'
      ).run(email);

      throw new AuthError(401, 'INVALID_OR_EXPIRED_CODE', 'The code is invalid or expired.');
    }

    const createAccountAndSession = db.transaction(() => {
      let user = db.prepare(`
        SELECT id, email, name, status
        FROM users
        WHERE email = ?
      `).get(email);

      if (user && user.status !== 'active') {
        throw new AuthError(403, 'ACCOUNT_SUSPENDED', 'This account is not active.');
      }

      if (!user) {
        const name = validateName(suppliedName);
        const result = db.prepare(`
          INSERT INTO users(name, email, email_verified, status)
          VALUES (?, ?, 1, 'active')
        `).run(name, email);

        user = {
          id: Number(result.lastInsertRowid),
          email,
          name,
          status: 'active'
        };
      } else if (!user.name) {
        const name = validateName(suppliedName);
        db.prepare(`
          UPDATE users
          SET name = ?, email_verified = 1, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(name, user.id);
        user.name = name;
      } else {
        db.prepare(`
          UPDATE users
          SET email_verified = 1, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(user.id);
      }

      const token = crypto.randomBytes(32).toString('base64url');
      const tokenHash = hashToken(token);
      const expiresAt = now + SESSION_TTL_MS;

      db.prepare(`
        INSERT INTO sessions(user_id, token_hash, expires_at)
        VALUES (?, ?, ?)
      `).run(user.id, tokenHash, expiresAt);

      deleteOtp.run(email);

      db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);

      return {
        token,
        expiresAt,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          emailVerified: true
        }
      };
    });

    return createAccountAndSession();
  }

  function authenticate(req, _res, next) {
    try {
      const token = cookieValue(req.headers.cookie, 'hk_session');

      if (!token || token.length > 200) {
        return next();
      }

      const tokenHash = hashToken(token);

      const session = db.prepare(`
        SELECT s.user_id
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?
          AND s.expires_at > ?
          AND u.status = 'active'
          AND u.email_verified = 1
      `).get(tokenHash, Date.now());

      if (session) {
        req.auth = { userId: session.user_id };
      }

      return next();
    } catch (error) {
      return next(error);
    }
  }

  function currentUser(req) {
    const token = cookieValue(req.headers.cookie, 'hk_session');
    if (!token || token.length > 200) {
      throw new AuthError(401, 'UNAUTHENTICATED', 'Please sign in.');
    }

    const user = db.prepare(`
      SELECT u.id, u.email, u.name, u.phone, u.email_verified, u.status, s.expires_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?
    `).get(hashToken(token), Date.now());

    if (!user || user.status !== 'active' || user.email_verified !== 1) {
      throw new AuthError(401, 'UNAUTHENTICATED', 'Please sign in.');
    }

    return {
      id: user.id,
      email: user.email,
      name: user.name,
      phone: user.phone || '',
      emailVerified: true
    };
  }

  function updateProfile(req, value, phoneValue) {
    const name = validateName(value);
    const phone = typeof phoneValue === 'string' ? phoneValue.trim() : '';
    if (phone.length > 30 || (phone && !/^\+?[0-9 ()-]{7,30}$/.test(phone))) {
      throw new AuthError(400, 'INVALID_PHONE', 'Enter a valid phone number or leave it blank.');
    }
    const user = currentUser(req);
    db.prepare(`
      UPDATE users SET name = ?, phone = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(name, phone || null, user.id);
    return { ...user, name, phone };
  }

  function logout(req) {
    const token = cookieValue(req.headers.cookie, 'hk_session');
    if (token && token.length <= 200) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?')
        .run(hashToken(token));
    }
  }

  return {
    requestOtp,
    verifyOtp,
    authenticate,
    currentUser,
    updateProfile,
    logout,
    AuthError
  };
}

module.exports = { createAuth, AuthError };
