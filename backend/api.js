const express = require('express');
const helmet = require('helmet');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { randomUUID, randomBytes, createHash, timingSafeEqual } = require('crypto');

const db = require('./database');
const storage = require('./storage');
const websiteManagement = require('./website-management');
const { createWebsite, WebsiteError } = require('./website-service');
const { createWebsiteDelivery } = require('./website-delivery');

const UPLOAD_DIR = path.resolve(__dirname, '../data/tmp-uploads');

fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
fs.chmodSync(UPLOAD_DIR, 0o700);

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function parseId(value, name) {
  const id = Number(value);

  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new ApiError(400, 'INVALID_INPUT', `Invalid ${name}.`);
  }

  return id;
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => {
      callback(null, UPLOAD_DIR);
    },
    filename: (_req, _file, callback) => {
      callback(null, `${randomUUID()}.upload`);
    }
  }),
  limits: {
    fileSize: storage.LIMITS.MAX_UPLOAD_BYTES,
    files: 1,
    fields: 0,
    parts: 1
  }
});

function createApp(options = {}) {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use(helmet());
  app.use(express.json({ limit: '1mb' }));

  const rateLimit = require('express-rate-limit');

  app.use('/api/auth/request-otp', rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false
  }));

  app.use('/api/auth/verify-otp', rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false
  }));

  app.use('/api', rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 100,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
      success: false,
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many requests. Please try again later.'
      }
    }
  }));

  app.get('/api/health', (_req, res) => {
    res.json({
      success: true,
      application: 'HostKashmir',
      status: 'healthy',
      timestamp: new Date().toISOString()
    });
  });


  const auth = options.auth;

  // Separate administrator authentication. The password is supplied only
  // through the backend environment and is never embedded in frontend code.
  app.use('/api/admin', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  const adminSessions = new Map();
  const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

  function readCookie(req, name) {
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
      const index = part.indexOf('=');
      if (index < 0 || part.slice(0, index).trim() !== name) continue;
      try { return decodeURIComponent(part.slice(index + 1).trim()); }
      catch { return null; }
    }
    return null;
  }

  function requireAdmin(req, res, next) {
    const token = readCookie(req, 'hk_admin_session');
    if (!token || token.length > 200) {
      return res.status(401).json({ success: false, error: { code: 'ADMIN_UNAUTHENTICATED', message: 'Administrator sign-in is required.' } });
    }
    const key = createHash('sha256').update(token).digest('hex');
    const session = adminSessions.get(key);
    if (!session || session.expiresAt <= Date.now()) {
      adminSessions.delete(key);
      return res.status(401).json({ success: false, error: { code: 'ADMIN_UNAUTHENTICATED', message: 'Administrator session expired.' } });
    }
    next();
  }

  const adminLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { success: false, error: { code: 'ADMIN_RATE_LIMITED', message: 'Too many sign-in attempts. Try again later.' } }
  });

  app.post('/api/admin/login', adminLoginLimiter, (req, res) => {
    checkAuthOrigin(req);
    const configured = process.env.ADMIN_PASSWORD;
    const supplied = req.body && req.body.password;
    if (!configured || configured.length < 16) {
      return res.status(503).json({ success: false, error: { code: 'ADMIN_NOT_CONFIGURED', message: 'Administrator access is not configured on the server.' } });
    }
    if (typeof supplied !== 'string' || supplied.length > 256) {
      return res.status(401).json({ success: false, error: { code: 'ADMIN_INVALID_PASSWORD', message: 'Incorrect password.' } });
    }
    const expected = Buffer.from(configured, 'utf8');
    const candidate = Buffer.from(supplied, 'utf8');
    const valid = expected.length === candidate.length && timingSafeEqual(expected, candidate);
    if (!valid) {
      return res.status(401).json({ success: false, error: { code: 'ADMIN_INVALID_PASSWORD', message: 'Incorrect password.' } });
    }

    const token = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + ADMIN_SESSION_TTL_MS;
    const key = createHash('sha256').update(token).digest('hex');
    adminSessions.set(key, { expiresAt });
    for (const [sessionKey, session] of adminSessions) {
      if (session.expiresAt <= Date.now()) adminSessions.delete(sessionKey);
    }
    res.setHeader('Set-Cookie', `hk_admin_session=${encodeURIComponent(token)}; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Expires=${new Date(expiresAt).toUTCString()}`);
    res.json({ success: true, expiresAt });
  });

  app.get('/api/admin/me', requireAdmin, (_req, res) => {
    res.json({ success: true, administrator: true });
  });

  app.post('/api/admin/logout', requireAdmin, (req, res) => {
    const token = readCookie(req, 'hk_admin_session');
    if (token) adminSessions.delete(createHash('sha256').update(token).digest('hex'));
    res.setHeader('Set-Cookie', 'hk_admin_session=; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
    res.json({ success: true });
  });

  app.get('/api/admin/overview', requireAdmin, (_req, res) => {
    const users = db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) AS suspended
      FROM users`).get();
    const websites = db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) AS suspended
      FROM websites`).get();
    const deployments = db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(storage_bytes), 0) AS storageBytes FROM website_versions').get();
    res.json({ success: true, overview: { users, websites, deployments } });
  });

  app.get('/api/admin/users', requireAdmin, (_req, res) => {
    const users = db.prepare(`
      SELECT u.id, u.name, u.email, u.email_verified AS emailVerified,
        u.status, u.created_at AS createdAt, COUNT(w.id) AS websiteCount
      FROM users u LEFT JOIN websites w ON w.user_id = u.id
      GROUP BY u.id ORDER BY u.created_at DESC LIMIT 500
    `).all();
    res.json({ success: true, users });
  });

  app.get('/api/admin/websites', requireAdmin, (_req, res) => {
    const websites = db.prepare(`
      SELECT w.id, w.subdomain, w.visibility, w.status, w.created_at AS createdAt,
        u.name AS ownerName, u.email AS ownerEmail,
        COUNT(v.id) AS deploymentCount,
        COALESCE(SUM(v.storage_bytes), 0) AS storageBytes
      FROM websites w
      JOIN users u ON u.id = w.user_id
      LEFT JOIN website_versions v ON v.website_id = w.id
      GROUP BY w.id ORDER BY w.created_at DESC LIMIT 500
    `).all();
    res.json({ success: true, websites });
  });


  function checkAuthOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return;

    const expected = process.env.APP_ORIGIN || 'https://hostkashmir.gulfvs.com';
    if (origin !== expected) {
      throw new ApiError(403, 'INVALID_ORIGIN', 'Request origin is not allowed.');
    }
  }

  app.post('/api/auth/request-otp', async (req, res, next) => {
    try {
      checkAuthOrigin(req);
      if (!auth) {
        throw new ApiError(503, 'AUTHENTICATION_NOT_CONFIGURED',
          'Authentication is not configured.');
      }
      const result = await auth.requestOtp(req.body && req.body.email);
      res.status(202).json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/auth/verify-otp', (req, res, next) => {
    try {
      checkAuthOrigin(req);
      if (!auth) {
        throw new ApiError(503, 'AUTHENTICATION_NOT_CONFIGURED',
          'Authentication is not configured.');
      }

      const result = auth.verifyOtp(
        req.body && req.body.email,
        req.body && req.body.code,
        req.body && req.body.name
      );

      res.setHeader(
        'Set-Cookie',
        `hk_session=${encodeURIComponent(result.token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Expires=${new Date(result.expiresAt).toUTCString()}`
      );

      res.json({ success: true, user: result.user });
    } catch (error) {
      next(error);
    }
  });

  app.patch('/api/auth/profile', (req, res, next) => {
    try {
      checkAuthOrigin(req);
      if (!auth) {
        throw new ApiError(503, 'AUTHENTICATION_NOT_CONFIGURED',
          'Authentication is not configured.');
      }
      const user = auth.updateName(req, req.body && req.body.name);
      res.json({ success: true, user });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/auth/me', (req, res, next) => {
    try {
      if (!auth) {
        throw new ApiError(503, 'AUTHENTICATION_NOT_CONFIGURED',
          'Authentication is not configured.');
      }
      res.json({ success: true, user: auth.currentUser(req) });
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/auth/logout', (req, res, next) => {
    try {
      checkAuthOrigin(req);
      if (auth) auth.logout(req);
      res.setHeader(
        'Set-Cookie',
        'hk_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0'
      );
      res.json({ success: true });
    } catch (error) {
      next(error);
    }
  });


  // Production authentication remains closed until a real
  // server-side authentication provider is configured.
  const authenticate = options.authenticate;

  function requireAuthenticatedUser(req, res, next) {
    if (typeof authenticate !== 'function') {
      return res.status(503).json({
        success: false,
        error: {
          code: 'AUTHENTICATION_NOT_CONFIGURED',
          message: 'Authentication is not configured.'
        }
      });
    }

    try {
      authenticate(req, res, error => {
        if (error) return next(error);

        const userId = req.auth && req.auth.userId;

        if (!Number.isSafeInteger(userId) || userId <= 0) {
          return res.status(401).json({
            success: false,
            error: {
              code: 'UNAUTHENTICATED',
              message: 'Authentication is required.'
            }
          });
        }

        const user = db.prepare(`
          SELECT id, email, name, email_verified, status
          FROM users
          WHERE id = ?
        `).get(userId);

        if (!user || user.status !== 'active') {
          return res.status(401).json({
            success: false,
            error: {
              code: 'UNAUTHENTICATED',
              message: 'A valid active account is required.'
            }
          });
        }

        if (user.email_verified !== 1) {
          return res.status(403).json({
            success: false,
            error: {
              code: 'EMAIL_NOT_VERIFIED',
              message: 'Email verification is required.'
            }
          });
        }

        req.user = user;
        next();
      });
    } catch (error) {
      next(error);
    }
  }

  const router = express.Router();

  router.use(requireAuthenticatedUser);

  // Create a website for the authenticated and verified account.
  router.post('/websites', (req, res, next) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        throw new ApiError(400, 'INVALID_INPUT', 'A JSON request body is required.');
      }

      const website = createWebsite({
        userId: req.user.id,
        subdomain: req.body.subdomain,
        visibility: req.body.visibility === undefined
          ? 'public'
          : req.body.visibility
      });

      return res.status(201).json({
        success: true,
        website
      });
    } catch (error) {
      return next(error);
    }
  });

  // List only the authenticated user's websites.
  router.get('/websites', (req, res) => {
    const websites = websiteManagement.listWebsites(req.user.id);

    res.json({
      success: true,
      websites
    });
  });

  // Rename an owned website's subdomain.
  router.patch('/websites/:id/rename', (req, res, next) => {
    try {
      const websiteId = parseId(req.params.id, 'website ID');

      if (!req.body || typeof req.body !== 'object' ||
          Array.isArray(req.body) ||
          typeof req.body.subdomain !== 'string' ||
          Object.keys(req.body).length !== 1) {
        throw new ApiError(400, 'INVALID_INPUT', 'Provide only a subdomain string.');
      }

      const website = websiteManagement.renameWebsite(
        req.user.id,
        websiteId,
        req.body.subdomain
      );

      res.json({ success: true, website });
    } catch (error) {
      next(error);
    }
  });

  // Change visibility of an owned website.
  router.patch('/websites/:id/visibility', (req, res, next) => {
    try {
      const websiteId = parseId(req.params.id, 'website ID');

      if (!req.body || typeof req.body !== 'object' ||
          Array.isArray(req.body) ||
          !['public', 'private'].includes(req.body.visibility) ||
          Object.keys(req.body).length !== 1) {
        throw new ApiError(400, 'INVALID_INPUT', 'Visibility must be public or private.');
      }

      const website = websiteManagement.changeVisibility(
        req.user.id,
        websiteId,
        req.body.visibility
      );

      res.json({ success: true, website });
    } catch (error) {
      next(error);
    }
  });

  // List versions belonging to an owned website.
  router.get('/websites/:id/versions', (req, res) => {
    const websiteId = parseId(req.params.id, 'website ID');

    const versions = storage.listVersions(
      req.user.id,
      websiteId
    );

    res.json({
      success: true,
      websiteId,
      versions
    });
  });

  // Deploy a ZIP archive.
  router.post(
    '/websites/:id/deploy',
    upload.single('file'),
    async (req, res) => {
      const websiteId = parseId(req.params.id, 'website ID');

      if (!req.file) {
        throw new ApiError(
          400,
          'UPLOAD_REQUIRED',
          'Upload a ZIP file using the file field.'
        );
      }

      try {
        const result = await storage.deployZip({
          userId: req.user.id,
          websiteId,
          zipPath: req.file.path
        });

        res.status(201).json({
          success: true,
          deployment: result
        });
      } finally {
        await fs.promises.rm(req.file.path, {
          force: true
        }).catch(() => {});
      }
    }
  );

  // Restore a previous deployment.
  router.post(
    '/websites/:id/restore/:versionId',
    async (req, res) => {
      const websiteId = parseId(req.params.id, 'website ID');
      const versionId = parseId(req.params.versionId, 'version ID');

      const result = await storage.restoreVersion(
        req.user.id,
        websiteId,
        versionId
      );

      res.json({
        success: true,
        restoration: result
      });
    }
  );

  // Delete the website and all its deployment files.
  router.delete('/websites/:id', async (req, res) => {
    const websiteId = parseId(req.params.id, 'website ID');

    const result = await storage.deleteWebsiteWithFiles(
      req.user.id,
      websiteId
    );

    res.json({
      success: true,
      deletion: result
    });
  });

  app.use('/api', router);

  // Serve public customer websites on their wildcard subdomains.
  app.use(createWebsiteDelivery({
    db,
    sitesRoot: path.resolve(__dirname, '../data/sites')
  }));


  app.use((error, _req, res, _next) => {
    if (res.headersSent) return;

    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';

      return res.status(tooLarge ? 413 : 400).json({
        success: false,
        error: {
          code: tooLarge ? 'UPLOAD_SIZE_LIMIT' : error.code,
          message: tooLarge
            ? 'ZIP upload exceeds the 50 MB limit.'
            : 'Invalid upload request.'
        }
      });
    }

    if (error && error.status && error.code &&
        ['INVALID_EMAIL', 'OTP_COOLDOWN', 'INVALID_INPUT', 'NAME_REQUIRED', 'INVALID_NAME',
         'INVALID_OR_EXPIRED_CODE', 'ACCOUNT_SUSPENDED',
         'EMAIL_DELIVERY_NOT_CONFIGURED', 'EMAIL_DELIVERY_FAILED'].includes(error.code)) {
      return res.status(error.status).json({
        success: false,
        error: { code: error.code, message: error.message }
      });
    }

    if (error instanceof ApiError) {
      return res.status(error.status).json({
        success: false,
        error: {
          code: error.code,
          message: error.message
        }
      });
    }

    const code = error && error.code;
    const statusByCode = {
      WEBSITE_NOT_FOUND: 404,
      RENAME_COOLDOWN: 409,
      INVALID_VISIBILITY: 400,
      VERSION_NOT_FOUND: 404,
      RELEASE_NOT_FOUND: 404,
      INVALID_INPUT: 400,
      INVALID_SUBDOMAIN: 400,
      WEBSITE_LIMIT_REACHED: 409,
      INVALID_UPLOAD: 400,
      UPLOAD_SIZE_LIMIT: 413,
      EXTRACTED_SIZE_LIMIT: 413,
      USER_STORAGE_LIMIT: 413,
      EMAIL_NOT_VERIFIED: 403,
      USER_INACTIVE: 403,
      INDEX_HTML_REQUIRED: 400,
      UNSAFE_ZIP_PATH: 400,
      UNSAFE_ZIP_ENTRY: 400,
      ENCRYPTED_ZIP: 400,
      DUPLICATE_ZIP_PATH: 400,
      TOO_MANY_FILES: 400,
      INVALID_FILE_SIZE: 400
    };

    if (code && statusByCode[code]) {
      return res.status(statusByCode[code]).json({
        success: false,
        error: {
          code,
          message: error.message
        }
      });
    }

    console.error('HostKashmir API error:', error);

    res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected server error occurred.'
      }
    });
  });

  return app;
}

module.exports = {
  createApp,
  UPLOAD_DIR
};
