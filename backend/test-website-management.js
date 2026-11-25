const db = require('./database');

const {
  listWebsites,
  renameWebsite,
  changeVisibility,
  deleteWebsite
} = require('./website-management');

const suffix = Date.now();
const emails = [
  `management-${suffix}@example.invalid`,
  `other-${suffix}@example.invalid`
];

let passed = 0;
let failed = 0;
let userId;
let otherUserId;
let websiteId;

function check(name, callback) {
  try {
    callback();
    console.log('PASS:', name);
    passed++;
  } catch (error) {
    console.log('FAIL:', name, '-', error.message);
    failed++;
  }
}

function expectError(callback, expectedCode) {
  try {
    callback();
    throw new Error('Expected error was not thrown');
  } catch (error) {
    if (error.code !== expectedCode) {
      throw error;
    }
  }
}

try {
  const insertUser = db.prepare(`
    INSERT INTO users (email, email_verified)
    VALUES (?, 1)
  `);

  userId = Number(insertUser.run(emails[0]).lastInsertRowid);
  otherUserId = Number(insertUser.run(emails[1]).lastInsertRowid);

  const inserted = db.prepare(`
    INSERT INTO websites (user_id, subdomain)
    VALUES (?, ?)
  `).run(userId, `manage-${suffix}`);

  websiteId = Number(inserted.lastInsertRowid);

  check('User can list their own websites', () => {
    const sites = listWebsites(userId);
    if (!sites.some(site => site.id === websiteId)) {
      throw new Error('Website missing from list');
    }
  });

  check('Other user cannot list this website', () => {
    if (listWebsites(otherUserId).length !== 0) {
      throw new Error('Other user saw another account website');
    }
  });

  check('Owner can rename subdomain', () => {
    const result = renameWebsite(
      userId,
      websiteId,
      `renamed-${suffix}`
    );

    if (result.subdomain !== `renamed-${suffix}`) {
      throw new Error('Rename failed');
    }
  });

  check('Second rename within 7 days is rejected', () => {
    expectError(() => {
      renameWebsite(userId, websiteId, `again-${suffix}`);
    }, 'RENAME_COOLDOWN');
  });

  check('Owner can change visibility to private', () => {
    const result = changeVisibility(userId, websiteId, 'private');

    if (result.visibility !== 'private') {
      throw new Error('Visibility update failed');
    }
  });

  check('Invalid visibility is rejected', () => {
    expectError(() => {
      changeVisibility(userId, websiteId, 'hidden');
    }, 'INVALID_VISIBILITY');
  });

  check('Other user cannot change visibility', () => {
    expectError(() => {
      changeVisibility(otherUserId, websiteId, 'public');
    }, 'WEBSITE_NOT_FOUND');
  });

  check('Other user cannot rename website', () => {
    expectError(() => {
      renameWebsite(otherUserId, websiteId, `stolen-${suffix}`);
    }, 'WEBSITE_NOT_FOUND');
  });

  check('Other user cannot delete website', () => {
    expectError(() => {
      deleteWebsite(otherUserId, websiteId);
    }, 'WEBSITE_NOT_FOUND');
  });

  check('Website version records are deleted with website', () => {
    const version = db.prepare(`
      INSERT INTO website_versions
      (website_id, version_number, storage_bytes, release_path)
      VALUES (?, 1, 1024, ?)
    `).run(websiteId, `/tmp/hostkashmir-test-${suffix}`);

    const versionId = Number(version.lastInsertRowid);

    const deleted = deleteWebsite(userId, websiteId);

    if (!deleted) throw new Error('Website was not deleted');

    const remaining = db.prepare(`
      SELECT id FROM website_versions WHERE id = ?
    `).get(versionId);

    if (remaining) {
      throw new Error('Version record was not deleted');
    }
  });

  check('Deleted website cannot be listed', () => {
    if (listWebsites(userId).some(site => site.id === websiteId)) {
      throw new Error('Deleted website still exists');
    }
  });

} catch (error) {
  console.error('TEST SETUP ERROR:', error.message);
  failed++;
} finally {
  // Remove temporary test users and any remaining test data.
  if (userId) db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  if (otherUserId) db.prepare('DELETE FROM users WHERE id = ?').run(otherUserId);

  console.log('');
  console.log('Temporary test accounts cleaned up.');
  console.log(`Results: ${passed} passed, ${failed} failed.`);

  db.close();
}

if (failed > 0) process.exitCode = 1;
