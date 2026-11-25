const db = require('./database');
const { validateSubdomain } = require('./subdomain');
const { z } = require('zod');

const MAX_WEBSITES_PER_USER = 5;

const createWebsiteSchema = z.object({
  userId: z.number().int().positive(),
  subdomain: z.string().min(1).max(100),
  visibility: z.enum(['public', 'private']).default('public')
});

class WebsiteError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WebsiteError';
    this.code = code;
  }
}

function createWebsite(input) {
  const parsed = createWebsiteSchema.safeParse(input);

  if (!parsed.success) {
    throw new WebsiteError(
      'INVALID_INPUT',
      'Invalid website creation details.'
    );
  }

  const { userId, subdomain, visibility } = parsed.data;

  // A transaction prevents concurrent requests from exceeding the limit.
  const create = db.transaction(() => {
    const user = db.prepare(`
      SELECT id, status, email_verified
      FROM users
      WHERE id = ?
    `).get(userId);

    if (!user) {
      throw new WebsiteError('USER_NOT_FOUND', 'User account not found.');
    }

    if (user.status !== 'active') {
      throw new WebsiteError('USER_INACTIVE', 'User account is not active.');
    }

    if (user.email_verified !== 1) {
      throw new WebsiteError(
        'EMAIL_NOT_VERIFIED',
        'Email verification is required before creating a website.'
      );
    }

    const websiteCount = db.prepare(`
      SELECT COUNT(*) AS count
      FROM websites
      WHERE user_id = ?
    `).get(userId).count;

    if (websiteCount >= MAX_WEBSITES_PER_USER) {
      throw new WebsiteError(
        'WEBSITE_LIMIT_REACHED',
        'You can create a maximum of 5 websites.'
      );
    }

    const validation = validateSubdomain(subdomain);

    if (!validation.valid) {
      throw new WebsiteError(
        'INVALID_SUBDOMAIN',
        validation.message
      );
    }

    const result = db.prepare(`
      INSERT INTO websites (user_id, subdomain, visibility)
      VALUES (?, ?, ?)
    `).run(userId, validation.subdomain, visibility);

    return db.prepare(`
      SELECT id, user_id, subdomain, visibility, status, created_at
      FROM websites
      WHERE id = ?
    `).get(result.lastInsertRowid);
  });

  return create.immediate();
}

module.exports = {
  createWebsite,
  WebsiteError,
  MAX_WEBSITES_PER_USER
};
