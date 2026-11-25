const db = require('./database');
const { createWebsite } = require('./website-service');

const suffix = Date.now();
const subdomainPrefix = `hk${suffix}`;
const testEmails = [
  `verified-${suffix}@example.invalid`,
  `unverified-${suffix}@example.invalid`
];

let passed = 0;
let failed = 0;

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

try {
  const insertUser = db.prepare(`
    INSERT INTO users (email, email_verified)
    VALUES (?, ?)
  `);

  const verifiedUser = insertUser.run(testEmails[0], 1);
  const unverifiedUser = insertUser.run(testEmails[1], 0);

  const userId = Number(verifiedUser.lastInsertRowid);
  const unverifiedId = Number(unverifiedUser.lastInsertRowid);

  check('Verified user can create website', () => {
    const site = createWebsite({
      userId,
      subdomain: `${subdomainPrefix}-1`
    });

    if (site.subdomain !== `${subdomainPrefix}-1`) {
      throw new Error('Unexpected subdomain');
    }
  });

  check('Duplicate subdomain is rejected', () => {
    try {
      createWebsite({
        userId,
        subdomain: `${subdomainPrefix}-1`
      });
      throw new Error('Duplicate was accepted');
    } catch (error) {
      if (error.message === 'Duplicate was accepted') throw error;
      if (error.code !== 'INVALID_SUBDOMAIN') throw error;
    }
  });

  check('Unverified user cannot create website', () => {
    try {
      createWebsite({
        userId: unverifiedId,
        subdomain: `${subdomainPrefix}-unverified`
      });
      throw new Error('Unverified user was accepted');
    } catch (error) {
      if (error.message === 'Unverified user was accepted') throw error;
      if (error.code !== 'EMAIL_NOT_VERIFIED') throw error;
    }
  });

  check('Four additional websites can be created', () => {
    for (let i = 2; i <= 5; i++) {
      createWebsite({
        userId,
        subdomain: `${subdomainPrefix}-${i}`
      });
    }

    const count = db.prepare(
      'SELECT COUNT(*) AS count FROM websites WHERE user_id = ?'
    ).get(userId).count;

    if (count !== 5) throw new Error(`Expected 5 websites, got ${count}`);
  });

  check('Sixth website is rejected', () => {
    try {
      createWebsite({
        userId,
        subdomain: `${subdomainPrefix}-6`
      });
      throw new Error('Sixth website was accepted');
    } catch (error) {
      if (error.message === 'Sixth website was accepted') throw error;
      if (error.code !== 'WEBSITE_LIMIT_REACHED') throw error;
    }
  });

} catch (error) {
  console.error('TEST SETUP ERROR:', error.message);
  failed++;
} finally {
  db.prepare('DELETE FROM users WHERE email IN (?, ?)').run(...testEmails);
  console.log('');
  console.log('Temporary test accounts cleaned up.');
  console.log(`Results: ${passed} passed, ${failed} failed.`);
  db.close();
}

if (failed > 0) process.exitCode = 1;
