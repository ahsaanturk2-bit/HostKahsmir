const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const db = require('./database');
const { createApp, UPLOAD_DIR } = require('./api');

const DATA_ROOT = path.resolve(__dirname, '../data');
const SITES_ROOT = path.join(DATA_ROOT, 'sites');

let passed = 0;
let failed = 0;

async function check(name, callback) {
  try {
    await callback();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL: ${name} - ${error.message}`);
  }
}

function createZipFile(filename, content) {
  const zipPath = path.join(os.tmpdir(), filename);

  const python = [
    'import sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:',
    '    z.writestr("index.html", sys.argv[2])'
  ].join('\n');

  execFileSync('python3', ['-c', python, zipPath, content]);

  return zipPath;
}

async function startServer(app) {
  const server = app.listen(0, '127.0.0.1');

  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  const address = server.address();

  return {
    server,
    base: `http://127.0.0.1:${address.port}`
  };
}

async function request(base, route, userId, options = {}) {
  const headers = {
    ...(options.headers || {})
  };

  if (userId !== null) {
    headers['x-test-user'] = String(userId);
  }

  return fetch(`${base}${route}`, {
    ...options,
    headers
  });
}

async function json(response) {
  return response.json();
}

async function main() {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100000)}`;

  let userId;
  let otherUserId;
  let websiteId;
  let otherWebsiteId;
  let server;
  let validZip1;
  let validZip2;

  const cleanupPaths = [];

  try {
    const user = db.prepare(`
      INSERT INTO users (email, email_verified, status)
      VALUES (?, 1, 'active')
    `).run(`api-test-${suffix}@example.invalid`);

    userId = Number(user.lastInsertRowid);

    const otherUser = db.prepare(`
      INSERT INTO users (email, email_verified, status)
      VALUES (?, 1, 'active')
    `).run(`api-other-${suffix}@example.invalid`);

    otherUserId = Number(otherUser.lastInsertRowid);

    const website = db.prepare(`
      INSERT INTO websites (user_id, subdomain)
      VALUES (?, ?)
    `).run(userId, `apitest-${suffix}`);

    websiteId = Number(website.lastInsertRowid);

    const otherWebsite = db.prepare(`
      INSERT INTO websites (user_id, subdomain)
      VALUES (?, ?)
    `).run(otherUserId, `apiother-${suffix}`);

    otherWebsiteId = Number(otherWebsite.lastInsertRowid);

    cleanupPaths.push(
      path.join(SITES_ROOT, String(websiteId)),
      path.join(SITES_ROOT, String(otherWebsiteId))
    );

    // This authenticator exists only inside this test process.
    // Production server.js never supplies it.
    const testApp = createApp({
      authenticate(req, _res, next) {
        const value = req.headers['x-test-user'];

        if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
          req.auth = { userId: Number(value) };
        }

        next();
      }
    });

    const started = await startServer(testApp);
    server = started.server;
    const base = started.base;

    const productionApp = createApp();
    const production = await startServer(productionApp);

    await check('Production API denies access when authentication is not configured', async () => {
      const response = await fetch(`${production.base}/api/websites`);
      const body = await json(response);

      assert.strictEqual(response.status, 503);
      assert.strictEqual(
        body.error.code,
        'AUTHENTICATION_NOT_CONFIGURED'
      );
    });

    await new Promise(resolve => production.server.close(resolve));

    await check('Health endpoint is available without authentication', async () => {
      const response = await fetch(`${base}/api/health`);
      const body = await json(response);

      assert.strictEqual(response.status, 200);
      assert.strictEqual(body.status, 'healthy');
    });

    await check('Protected API rejects missing authentication', async () => {
      const response = await fetch(`${base}/api/websites`);
      const body = await json(response);

      assert.strictEqual(response.status, 401);
      assert.strictEqual(body.error.code, 'UNAUTHENTICATED');
    });

    await check('Authenticated user can list their websites', async () => {
      const response = await request(base, '/api/websites', userId);
      const body = await json(response);

      assert.strictEqual(response.status, 200);
      assert(body.websites.some(site => site.id === websiteId));
      assert(!body.websites.some(site => site.id === otherWebsiteId));
    });

    await check('Other user cannot list another website versions', async () => {
      const response = await request(
        base,
        `/api/websites/${websiteId}/versions`,
        otherUserId
      );

      const body = await json(response);

      assert.strictEqual(response.status, 404);
      assert.strictEqual(body.error.code, 'WEBSITE_NOT_FOUND');
    });

    await check('Missing ZIP upload is rejected', async () => {
      const response = await request(
        base,
        `/api/websites/${websiteId}/deploy`,
        userId,
        { method: 'POST' }
      );

      const body = await json(response);

      assert.strictEqual(response.status, 400);
      assert.strictEqual(body.error.code, 'UPLOAD_REQUIRED');
    });

    validZip1 = createZipFile(
      `hostkashmir-api-${suffix}-1.zip`,
      '<h1>API deployment one</h1>'
    );

    validZip2 = createZipFile(
      `hostkashmir-api-${suffix}-2.zip`,
      '<h1>API deployment two</h1>'
    );

    async function deploy(zipPath) {
      const form = new FormData();

      form.append(
        'file',
        new Blob([await fs.promises.readFile(zipPath)], {
          type: 'application/zip'
        }),
        'website.zip'
      );

      return request(
        base,
        `/api/websites/${websiteId}/deploy`,
        userId,
        {
          method: 'POST',
          body: form
        }
      );
    }

    let firstVersionId;

    await check('Authenticated user can deploy a ZIP through the API', async () => {
      const response = await deploy(validZip1);
      const body = await json(response);

      assert.strictEqual(response.status, 201);
      assert.strictEqual(body.success, true);
      assert.strictEqual(body.deployment.websiteId, websiteId);
      assert.strictEqual(body.deployment.versionNumber, 1);

      firstVersionId = body.deployment.versionId;

      const current = path.join(
        SITES_ROOT,
        String(websiteId),
        'current',
        'index.html'
      );

      assert(fs.existsSync(current));
      assert.strictEqual(
        fs.readFileSync(current, 'utf8'),
        '<h1>API deployment one</h1>'
      );
    });

    await check('Other user cannot deploy to this website', async () => {
      const form = new FormData();

      form.append(
        'file',
        new Blob([await fs.promises.readFile(validZip2)], {
          type: 'application/zip'
        }),
        'website.zip'
      );

      const response = await request(
        base,
        `/api/websites/${websiteId}/deploy`,
        otherUserId,
        {
          method: 'POST',
          body: form
        }
      );

      const body = await json(response);

      assert.strictEqual(response.status, 404);
      assert.strictEqual(body.error.code, 'WEBSITE_NOT_FOUND');
    });

    await check('Temporary upload files are cleaned up', async () => {
      const files = await fs.promises.readdir(UPLOAD_DIR);
      assert.strictEqual(files.length, 0);
    });

    await check('User can deploy a second version', async () => {
      const response = await deploy(validZip2);
      const body = await json(response);

      assert.strictEqual(response.status, 201);
      assert.strictEqual(body.deployment.versionNumber, 2);
    });

    await check('API lists deployment versions', async () => {
      const response = await request(
        base,
        `/api/websites/${websiteId}/versions`,
        userId
      );

      const body = await json(response);

      assert.strictEqual(response.status, 200);
      assert.strictEqual(body.versions.length, 2);
      assert.strictEqual(body.versions[0].is_current, 1);
    });

    await check('User can restore a previous version through the API', async () => {
      const response = await request(
        base,
        `/api/websites/${websiteId}/restore/${firstVersionId}`,
        userId,
        { method: 'POST' }
      );

      const body = await json(response);

      assert.strictEqual(response.status, 200);
      assert.strictEqual(body.restoration.restoredVersionId, firstVersionId);

      const current = path.join(
        SITES_ROOT,
        String(websiteId),
        'current',
        'index.html'
      );

      assert.strictEqual(
        fs.readFileSync(current, 'utf8'),
        '<h1>API deployment one</h1>'
      );
    });

    await check('Other user cannot restore a website version', async () => {
      const response = await request(
        base,
        `/api/websites/${websiteId}/restore/${firstVersionId}`,
        otherUserId,
        { method: 'POST' }
      );

      const body = await json(response);

      assert.strictEqual(response.status, 404);
      assert.strictEqual(body.error.code, 'WEBSITE_NOT_FOUND');
    });

    await check('Other user cannot delete this website', async () => {
      const response = await request(
        base,
        `/api/websites/${websiteId}`,
        otherUserId,
        { method: 'DELETE' }
      );

      const body = await json(response);

      assert.strictEqual(response.status, 404);
      assert.strictEqual(body.error.code, 'WEBSITE_NOT_FOUND');

      assert(
        db.prepare('SELECT id FROM websites WHERE id = ?').get(websiteId)
      );
    });

    await check('Owner can delete website and deployment files through API', async () => {
      const response = await request(
        base,
        `/api/websites/${websiteId}`,
        userId,
        { method: 'DELETE' }
      );

      const body = await json(response);

      assert.strictEqual(response.status, 200);
      assert.strictEqual(body.deletion.success, true);

      assert.strictEqual(
        db.prepare('SELECT id FROM websites WHERE id = ?').get(websiteId),
        undefined
      );

      assert.strictEqual(
        fs.existsSync(path.join(SITES_ROOT, String(websiteId))),
        false
      );
    });

    await check('Deleted website cannot be accessed again', async () => {
      const response = await request(
        base,
        `/api/websites/${websiteId}/versions`,
        userId
      );

      assert.strictEqual(response.status, 404);
    });

  } finally {
    if (server) {
      await new Promise(resolve => server.close(resolve));
    }

    if (validZip1) {
      await fs.promises.rm(validZip1, { force: true }).catch(() => {});
    }

    if (validZip2) {
      await fs.promises.rm(validZip2, { force: true }).catch(() => {});
    }

    for (const item of cleanupPaths) {
      await fs.promises.rm(item, {
        recursive: true,
        force: true
      }).catch(() => {});
    }

    if (userId) {
      db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    }

    if (otherUserId) {
      db.prepare('DELETE FROM users WHERE id = ?').run(otherUserId);
    }

    console.log('\nTemporary API test data cleanup finished.');
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed.`);

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error('VERIFICATION SCRIPT ERROR:', error);
  process.exitCode = 1;
});
