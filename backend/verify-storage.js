const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const db = require('./database');

const {
  deployZip,
  listVersions,
  restoreVersion,
  deleteWebsiteWithFiles,
  StorageError
} = require('./storage');

const suffix = Date.now();
const tempDir = path.join(os.tmpdir(), `hk-verify-${suffix}`);

let passed = 0;
let failed = 0;
let userId;
let otherUserId;
let quotaUserId;
let websiteId;
let quotaWebsiteId;

const emails = [
  `storage-${suffix}@example.invalid`,
  `other-storage-${suffix}@example.invalid`,
  `quota-storage-${suffix}@example.invalid`
];

function check(name, callback) {
  return Promise.resolve()
    .then(callback)
    .then(() => {
      console.log('PASS:', name);
      passed++;
    })
    .catch(error => {
      console.log('FAIL:', name, '-', error.message);
      failed++;
    });
}

function expectCode(callback, expectedCode) {
  return Promise.resolve()
    .then(callback)
    .then(() => {
      throw new Error(`Expected ${expectedCode}, but operation succeeded`);
    })
    .catch(error => {
      if (error.code !== expectedCode) throw error;
    });
}

function createZip(fileName, entries) {
  const zipPath = path.join(tempDir, fileName);

  const pythonScript = `
import sys, json, zipfile

zip_path = sys.argv[1]
entries = json.loads(sys.argv[2])

with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as archive:
    for name, spec in entries.items():
        if isinstance(spec, dict) and "size" in spec:
            data = b"0" * int(spec["size"])
        else:
            data = str(spec).encode("utf-8")
        archive.writestr(name, data)
`;

  execFileSync('python3', [
    '-c',
    pythonScript,
    zipPath,
    JSON.stringify(entries)
  ]);

  return zipPath;
}

async function main() {
  await fsp.mkdir(tempDir, { recursive: true });

  const insertUser = db.prepare(`
    INSERT INTO users (email, email_verified)
    VALUES (?, 1)
  `);

  userId = Number(insertUser.run(emails[0]).lastInsertRowid);
  otherUserId = Number(insertUser.run(emails[1]).lastInsertRowid);
  quotaUserId = Number(insertUser.run(emails[2]).lastInsertRowid);

  websiteId = Number(db.prepare(`
    INSERT INTO websites (user_id, subdomain)
    VALUES (?, ?)
  `).run(userId, `store-${suffix}`).lastInsertRowid);

  quotaWebsiteId = Number(db.prepare(`
    INSERT INTO websites (user_id, subdomain)
    VALUES (?, ?)
  `).run(quotaUserId, `quota-${suffix}`).lastInsertRowid);

  const validZip = createZip('valid.zip', {
    'index.html': '<html><body>HostKashmir test</body></html>',
    'style.css': 'body { margin: 0; }',
    'assets/test.txt': 'test asset'
  });

  await check('Valid ZIP deploys successfully', async () => {
    const result = await deployZip({
      userId,
      websiteId,
      zipPath: validZip
    });

    if (!result.success || result.versionNumber !== 1) {
      throw new Error('Unexpected deployment result');
    }
  });

  await check('Current deployment symlink exists', async () => {
    const current = path.join(
      __dirname,
      '../data/sites',
      String(websiteId),
      'current'
    );

    const stat = await fsp.lstat(current);

    if (!stat.isSymbolicLink()) {
      throw new Error('Current deployment is not a symlink');
    }

    await fsp.access(path.join(current, 'index.html'));
  });

  await check('Other user cannot deploy to this website', async () => {
    await expectCode(() => deployZip({
      userId: otherUserId,
      websiteId,
      zipPath: validZip
    }), 'WEBSITE_NOT_FOUND');
  });

  const traversalZip = createZip('traversal.zip', {
    'index.html': 'safe',
    '../escape.txt': 'unsafe'
  });

  await check('ZIP path traversal is rejected', async () => {
    await expectCode(() => deployZip({
      userId,
      websiteId,
      zipPath: traversalZip
    }), 'UNSAFE_ZIP_PATH');
  });

  const noIndexZip = createZip('no-index.zip', {
    'home.html': '<html>wrong entry point</html>'
  });

  await check('ZIP without root index.html is rejected', async () => {
    await expectCode(() => deployZip({
      userId,
      websiteId,
      zipPath: noIndexZip
    }), 'INDEX_HTML_REQUIRED');
  });

  await check('Rejected ZIPs do not create versions', async () => {
    const versions = listVersions(userId, websiteId);

    if (versions.length !== 1) {
      throw new Error(`Expected 1 version, got ${versions.length}`);
    }
  });

  await check('Four deployments retain only three versions', async () => {
    for (let i = 2; i <= 4; i++) {
      const zip = createZip(`version-${i}.zip`, {
        'index.html': `<html>Version ${i}</html>`
      });

      await deployZip({
        userId,
        websiteId,
        zipPath: zip
      });
    }

    const versions = listVersions(userId, websiteId);

    if (versions.length !== 3) {
      throw new Error(`Expected 3 versions, got ${versions.length}`);
    }

    const numbers = versions.map(v => v.version_number);

    if (!numbers.includes(2) || !numbers.includes(3) || !numbers.includes(4)) {
      throw new Error(`Unexpected retained versions: ${numbers}`);
    }
  });

  await check('Version history identifies current release', async () => {
    const versions = listVersions(userId, websiteId);

    if (versions.filter(v => v.is_current === 1).length !== 1) {
      throw new Error('Expected exactly one current version');
    }
  });

  await check('Previous version can be restored', async () => {
    const versions = listVersions(userId, websiteId);
    const previous = versions.find(v => v.version_number === 3);

    await restoreVersion(userId, websiteId, previous.id);

    const updated = listVersions(userId, websiteId);
    const current = updated.find(v => v.is_current === 1);

    if (!current || current.version_number !== 3) {
      throw new Error('Version 3 was not restored');
    }
  });

  await check('User storage quota blocks excess uploads', async () => {
    const zip40a = createZip('quota-40a.zip', {
      'index.html': { size: 40 * 1024 * 1024 }
    });

    const zip40b = createZip('quota-40b.zip', {
      'index.html': { size: 40 * 1024 * 1024 }
    });

    const zip30 = createZip('quota-30.zip', {
      'index.html': { size: 30 * 1024 * 1024 }
    });

    await deployZip({
      userId: quotaUserId,
      websiteId: quotaWebsiteId,
      zipPath: zip40a
    });

    await deployZip({
      userId: quotaUserId,
      websiteId: quotaWebsiteId,
      zipPath: zip40b
    });

    await expectCode(() => deployZip({
      userId: quotaUserId,
      websiteId: quotaWebsiteId,
      zipPath: zip30
    }), 'USER_STORAGE_LIMIT');
  });

  await check('Storage usage counts saved versions', async () => {
    const usage = db.prepare(`
      SELECT SUM(storage_bytes) AS bytes
      FROM website_versions
      WHERE website_id = ?
    `).get(quotaWebsiteId).bytes;

    if (usage !== 80 * 1024 * 1024) {
      throw new Error(`Expected 80 MB, got ${usage} bytes`);
    }
  });

  await check('Website deletion removes database versions and files', async () => {
    await deleteWebsiteWithFiles(userId, websiteId);

    const website = db.prepare(
      'SELECT id FROM websites WHERE id = ?'
    ).get(websiteId);

    const siteDir = path.join(
      __dirname,
      '../data/sites',
      String(websiteId)
    );

    const directoryExists = await fsp.access(siteDir)
      .then(() => true)
      .catch(() => false);

    if (website || directoryExists) {
      throw new Error('Website or files still exist');
    }
  });

  await check('Quota test website can also be deleted', async () => {
    await deleteWebsiteWithFiles(quotaUserId, quotaWebsiteId);

    const count = db.prepare(
      'SELECT COUNT(*) AS count FROM website_versions WHERE website_id = ?'
    ).get(quotaWebsiteId).count;

    if (count !== 0) {
      throw new Error('Quota test versions remain');
    }
  });
}

main()
  .catch(error => {
    console.error('VERIFICATION SETUP ERROR:', error);
    failed++;
  })
  .finally(async () => {
    // Clean up test websites if an earlier test failed.
    for (const [uid, wid] of [
      [userId, websiteId],
      [quotaUserId, quotaWebsiteId]
    ]) {
      if (!uid || !wid) continue;

      const exists = db.prepare(
        'SELECT id FROM websites WHERE id = ? AND user_id = ?'
      ).get(wid, uid);

      if (exists) {
        try {
          await deleteWebsiteWithFiles(uid, wid);
        } catch (error) {
          console.error('Cleanup warning:', error.message);
        }
      }
    }

    for (const email of emails) {
      db.prepare('DELETE FROM users WHERE email = ?').run(email);
    }

    await fsp.rm(tempDir, { recursive: true, force: true });

    console.log('');
    console.log('Temporary test data cleanup finished.');
    console.log(`Results: ${passed} passed, ${failed} failed.`);

    db.close();

    if (failed > 0) process.exitCode = 1;
  });
