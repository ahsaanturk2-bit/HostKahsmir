const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const Database = require('better-sqlite3');

const {
  createWebsiteDelivery,
  getCustomerSubdomain,
  getSafeRequestPath
} = require('./website-delivery');

const db = new Database(':memory:');
const tempRoot = path.join(
  os.tmpdir(),
  `hostkashmir-delivery-${process.pid}-${Date.now()}`
);
const sitesRoot = path.join(tempRoot, 'sites');

let server;
let baseUrl;
let passed = 0;
let failed = 0;

function check(name, callback) {
  return Promise.resolve()
    .then(callback)
    .then(() => {
      console.log('PASS:', name);
      passed++;
    })
    .catch(error => {
      console.error('FAIL:', name, '-', error.message);
      failed++;
    });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

db.exec(`
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT,
    email_verified INTEGER,
    status TEXT
  );

  CREATE TABLE websites (
    id INTEGER PRIMARY KEY,
    user_id INTEGER,
    subdomain TEXT,
    visibility TEXT,
    status TEXT,
    current_version_id INTEGER
  );

  CREATE TABLE website_versions (
    id INTEGER PRIMARY KEY,
    website_id INTEGER,
    release_path TEXT
  );
`);

async function addWebsite({
  id,
  subdomain,
  visibility = 'public',
  websiteStatus = 'active',
  userStatus = 'active',
  verified = 1,
  files = { 'index.html': `<h1>${subdomain}</h1>` }
}) {
  const userId = id;
  const versionId = id;

  db.prepare(`
    INSERT INTO users (id, email, email_verified, status)
    VALUES (?, ?, ?, ?)
  `).run(userId, `${subdomain}@example.invalid`, verified, userStatus);

  const release = path.join(
    sitesRoot,
    String(id),
    'releases',
    'v1'
  );

  await fsp.mkdir(release, { recursive: true });

  for (const [name, content] of Object.entries(files)) {
    const target = path.join(release, name);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, content);
  }

  db.prepare(`
    INSERT INTO websites
      (id, user_id, subdomain, visibility, status, current_version_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, userId, subdomain, visibility, websiteStatus, versionId);

  db.prepare(`
    INSERT INTO website_versions (id, website_id, release_path)
    VALUES (?, ?, ?)
  `).run(versionId, id, release);

  return release;
}

async function request(
  pathname,
  host = 'publicsite.hostkashmir.gulfvs.com',
  method = 'GET'
) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path: pathname,
      method,
      headers: {
        Host: host
      }
    }, res => {
      const chunks = [];

      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString();

        resolve({
          status: res.statusCode,
          statusCode: res.statusCode,
          headers: res.headers,
          text: async () => body
        });
      });
    });

    req.on('error', reject);
    req.end();
  });
}

async function main() {
  await fsp.mkdir(sitesRoot, { recursive: true });

  const publicRelease = await addWebsite({
    id: 1,
    subdomain: 'publicsite',
    files: {
      'index.html': '<h1>PUBLIC WEBSITE</h1>',
      'assets/app.css': 'body { margin: 0; }',
      'about/index.html': '<h1>ABOUT</h1>',
      '.secret': 'DO NOT SERVE'
    }
  });

  await addWebsite({
    id: 2,
    subdomain: 'privatesite',
    visibility: 'private'
  });

  await addWebsite({
    id: 3,
    subdomain: 'suspendedsite',
    websiteStatus: 'suspended'
  });

  await addWebsite({
    id: 4,
    subdomain: 'suspendeduser',
    userStatus: 'suspended'
  });

  await addWebsite({
    id: 5,
    subdomain: 'unverifieduser',
    verified: 0
  });

  const outsideFile = path.join(tempRoot, 'outside.txt');
  await fsp.writeFile(outsideFile, 'OUTSIDE RELEASE');

  await fsp.symlink(
    outsideFile,
    path.join(publicRelease, 'escape.txt')
  );

  const app = express();
  app.use(createWebsiteDelivery({ db, sitesRoot }));

  server = http.createServer(app);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  baseUrl = `http://127.0.0.1:${server.address().port}`;

  await check('Public homepage is served', async () => {
    const response = await request('/');
    assert(response.status === 200, `HTTP ${response.status}`);
    assert((await response.text()).includes('PUBLIC WEBSITE'), 'Wrong content');
  });

  await check('Static assets are served', async () => {
    const response = await request('/assets/app.css');
    assert(response.status === 200, `HTTP ${response.status}`);
    assert((await response.text()).includes('margin'), 'Asset content missing');
  });

  await check('Directory index is served', async () => {
    const response = await request('/about/');
    assert(response.status === 200, `HTTP ${response.status}`);
    assert((await response.text()).includes('ABOUT'), 'Directory index missing');
  });

  await check('Single-page application route falls back to index.html', async () => {
    const response = await request('/dashboard');
    assert(response.status === 200, `HTTP ${response.status}`);
    assert((await response.text()).includes('PUBLIC WEBSITE'), 'Fallback missing');
  });

  await check('Unknown website returns 404', async () => {
    const response = await request('/', 'unknownsite.hostkashmir.gulfvs.com');
    assert(response.status === 404, `HTTP ${response.status}`);
  });

  await check('Private website returns 404', async () => {
    const response = await request('/', 'privatesite.hostkashmir.gulfvs.com');
    assert(response.status === 404, `HTTP ${response.status}`);
  });

  await check('Suspended website returns 404', async () => {
    const response = await request('/', 'suspendedsite.hostkashmir.gulfvs.com');
    assert(response.status === 404, `HTTP ${response.status}`);
  });

  await check('Suspended account returns 404', async () => {
    const response = await request('/', 'suspendeduser.hostkashmir.gulfvs.com');
    assert(response.status === 404, `HTTP ${response.status}`);
  });

  await check('Unverified account returns 404', async () => {
    const response = await request('/', 'unverifieduser.hostkashmir.gulfvs.com');
    assert(response.status === 404, `HTTP ${response.status}`);
  });

  await check('Hidden files are not served', async () => {
    const response = await request('/.secret');
    assert(response.status === 404, `HTTP ${response.status}`);
  });

  await check('Symlink escaping the release is blocked', async () => {
    const response = await request('/escape.txt');
    assert(response.status === 404, `HTTP ${response.status}`);
  });

  await check('Encoded path traversal is blocked', async () => {
    const response = await request('/%2e%2e/outside.txt');
    assert(response.status === 404, `HTTP ${response.status}`);
  });

  await check('POST requests are rejected', async () => {
    const response = await request(
      '/',
      'publicsite.hostkashmir.gulfvs.com',
      'POST'
    );
    assert(response.status === 405, `HTTP ${response.status}`);
  });

  await check('Unknown hostnames are rejected', async () => {
    const response = await request('/', 'hostkashmir.gulfvs.com');
    assert(response.status === 404, `HTTP ${response.status}`);
  });

  await check('Subdomain parser rejects nested customer domains', async () => {
    const req = {
      headers: {
        host: 'nested.publicsite.hostkashmir.gulfvs.com'
      }
    };
    assert(getCustomerSubdomain(req) === null, 'Nested domain accepted');
  });

  await check('Path parser rejects encoded separators', async () => {
    assert(getSafeRequestPath('/assets%2fsecret') === null, 'Encoded slash accepted');
  });

  console.log('');
  console.log(`RESULT: ${passed} passed, ${failed} failed`);

  if (failed > 0) process.exitCode = 1;
}

main()
  .catch(error => {
    console.error('FATAL TEST ERROR:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (server) {
      await new Promise(resolve => server.close(resolve));
    }

    db.close();
    await fsp.rm(tempRoot, {
      recursive: true,
      force: true
    }).catch(() => {});
  });
