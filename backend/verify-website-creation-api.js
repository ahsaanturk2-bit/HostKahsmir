const assert = require('assert');
const { createApp } = require('./api');
const db = require('./database');

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL: ${name} - ${error.message}`);
  }
}

async function start(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  return {
    server,
    base: `http://127.0.0.1:${server.address().port}`
  };
}

async function main() {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const emails = [];
  let userId;
  let otherUserId;
  let server;
  let productionServer;

  try {
    const user = db.prepare(`
      INSERT INTO users (email, email_verified, status)
      VALUES (?, 1, 'active')
    `).run(`create-api-${suffix}@example.invalid`);
    userId = Number(user.lastInsertRowid);
    emails.push(`create-api-${suffix}@example.invalid`);

    const other = db.prepare(`
      INSERT INTO users (email, email_verified, status)
      VALUES (?, 1, 'active')
    `).run(`create-other-${suffix}@example.invalid`);
    otherUserId = Number(other.lastInsertRowid);
    emails.push(`create-other-${suffix}@example.invalid`);

    const app = createApp({
      authenticate(req, _res, next) {
        const value = req.headers['x-test-user'];
        if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
          req.auth = { userId: Number(value) };
        }
        next();
      }
    });

    const started = await start(app);
    server = started.server;
    const base = started.base;

    const production = await start(createApp());
    productionServer = production.server;

    const request = (route, id, options = {}) => fetch(base + route, {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(id ? { 'x-test-user': String(id) } : {}),
        ...(options.headers || {})
      }
    });

    await check('Production creation route remains protected', async () => {
      const response = await fetch(production.base + '/api/websites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subdomain: `prod-${suffix}` })
      });
      const body = await response.json();
      assert.strictEqual(response.status, 503);
      assert.strictEqual(body.error.code, 'AUTHENTICATION_NOT_CONFIGURED');
    });

    await check('Unauthenticated test request is rejected', async () => {
      const response = await request('/api/websites', null, {
        method: 'POST',
        body: JSON.stringify({ subdomain: `noauth-${suffix}` })
      });
      const body = await response.json();
      assert.strictEqual(response.status, 401);
      assert.strictEqual(body.error.code, 'UNAUTHENTICATED');
    });

    let createdId;

    await check('Verified account can create a public website', async () => {
      const response = await request('/api/websites', userId, {
        method: 'POST',
        body: JSON.stringify({ subdomain: `create-${suffix}` })
      });
      const body = await response.json();

      assert.strictEqual(response.status, 201);
      assert.strictEqual(body.success, true);
      assert.strictEqual(body.website.subdomain, `create-${suffix}`);
      assert.strictEqual(body.website.visibility, 'public');
      createdId = body.website.id;
    });

    await check('Created website appears in owner website listing', async () => {
      const response = await request('/api/websites', userId);
      const body = await response.json();
      assert.strictEqual(response.status, 200);
      assert(body.websites.some(site => site.id === createdId));
    });

    await check('Another account cannot see the created website', async () => {
      const response = await request('/api/websites', otherUserId);
      const body = await response.json();
      assert.strictEqual(response.status, 200);
      assert(!body.websites.some(site => site.id === createdId));
    });

    await check('Private website can be created', async () => {
      const response = await request('/api/websites', userId, {
        method: 'POST',
        body: JSON.stringify({
          subdomain: `private-${suffix}`,
          visibility: 'private'
        })
      });
      const body = await response.json();
      assert.strictEqual(response.status, 201);
      assert.strictEqual(body.website.visibility, 'private');
    });

    await check('Invalid subdomain is rejected', async () => {
      const response = await request('/api/websites', userId, {
        method: 'POST',
        body: JSON.stringify({ subdomain: `bad_name_${suffix}` })
      });
      const body = await response.json();
      assert.strictEqual(response.status, 400);
      assert.strictEqual(body.error.code, 'INVALID_SUBDOMAIN');
    });

    await check('Duplicate subdomain is rejected', async () => {
      const response = await request('/api/websites', userId, {
        method: 'POST',
        body: JSON.stringify({ subdomain: `create-${suffix}` })
      });
      const body = await response.json();
      assert.strictEqual(response.status, 400);
      assert.strictEqual(body.error.code, 'INVALID_SUBDOMAIN');
    });

    await check('Missing subdomain is rejected', async () => {
      const response = await request('/api/websites', userId, {
        method: 'POST',
        body: JSON.stringify({})
      });
      const body = await response.json();
      assert.strictEqual(response.status, 400);
      assert.strictEqual(body.error.code, 'INVALID_INPUT');
    });

    await check('Unverified account cannot create a website', async () => {
      const unverifiedEmail = `unverified-${suffix}@example.invalid`;
      const result = db.prepare(`
        INSERT INTO users (email, email_verified, status)
        VALUES (?, 0, 'active')
      `).run(unverifiedEmail);

      const unverifiedId = Number(result.lastInsertRowid);
      emails.push(unverifiedEmail);

      const response = await request('/api/websites', unverifiedId, {
        method: 'POST',
        body: JSON.stringify({ subdomain: `unverified-${suffix}` })
      });
      const body = await response.json();

      assert.strictEqual(response.status, 403);
      assert.strictEqual(body.error.code, 'EMAIL_NOT_VERIFIED');
    });

    await check('Website limit of five is enforced', async () => {
      const limitEmail = `limit-${suffix}@example.invalid`;
      const result = db.prepare(`
        INSERT INTO users (email, email_verified, status)
        VALUES (?, 1, 'active')
      `).run(limitEmail);

      const limitUserId = Number(result.lastInsertRowid);
      emails.push(limitEmail);

      for (let i = 0; i < 5; i++) {
        const response = await request('/api/websites', limitUserId, {
          method: 'POST',
          body: JSON.stringify({ subdomain: `limit${i}-${suffix}` })
        });
        assert.strictEqual(response.status, 201);
      }

      const response = await request('/api/websites', limitUserId, {
        method: 'POST',
        body: JSON.stringify({ subdomain: `limit-extra-${suffix}` })
      });
      const body = await response.json();

      assert.strictEqual(response.status, 409);
      assert.strictEqual(body.error.code, 'WEBSITE_LIMIT_REACHED');
    });

  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (productionServer) await new Promise(resolve => productionServer.close(resolve));

    for (const email of emails) {
      db.prepare('DELETE FROM users WHERE email = ?').run(email);
    }

    console.log('\nTemporary website-creation test data cleaned up.');
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed.`);
  if (failed) process.exitCode = 1;
}

main().catch(error => {
  console.error('VERIFICATION SCRIPT ERROR:', error);
  process.exitCode = 1;
});
