const db = require('./database');
const { validateSubdomain } = require('./subdomain');

class WebsiteManagementError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function requireWebsite(userId, websiteId) {
  const website = db.prepare(`
    SELECT *
    FROM websites
    WHERE id = ? AND user_id = ?
  `).get(websiteId, userId);

  if (!website) {
    throw new WebsiteManagementError(
      'WEBSITE_NOT_FOUND',
      'Website not found or access denied.'
    );
  }

  return website;
}

// 1. List websites belonging to a user.
function listWebsites(userId) {
  return db.prepare(`
    SELECT id, subdomain, visibility, status,
           current_version_id, created_at, updated_at,
           last_renamed_at
    FROM websites
    WHERE user_id = ?
    ORDER BY created_at DESC
  `).all(userId);
}

// 2. Rename a website's subdomain.
function renameWebsite(userId, websiteId, newSubdomain) {
  if (typeof newSubdomain !== 'string') {
    throw new WebsiteManagementError(
      'INVALID_SUBDOMAIN',
      'Subdomain must be text.'
    );
  }

  const rename = db.transaction(() => {
    const website = requireWebsite(userId, websiteId);
    const normalized = newSubdomain.trim().toLowerCase();

    if (normalized === website.subdomain) {
      return website;
    }

    // Seven-day cooldown, evaluated using SQLite UTC time.
    if (website.last_renamed_at) {
      const allowed = db.prepare(`
        SELECT datetime(last_renamed_at, '+7 days') <= CURRENT_TIMESTAMP
        AS allowed
        FROM websites
        WHERE id = ?
      `).get(websiteId).allowed;

      if (!allowed) {
        throw new WebsiteManagementError(
          'RENAME_COOLDOWN',
          'You can rename this website once every 7 days.'
        );
      }
    }

    const validation = validateSubdomain(normalized);

    if (!validation.valid) {
      throw new WebsiteManagementError(
        'INVALID_SUBDOMAIN',
        validation.message
      );
    }

    db.prepare(`
      UPDATE websites
      SET subdomain = ?,
          last_renamed_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND user_id = ?
    `).run(validation.subdomain, websiteId, userId);

    return requireWebsite(userId, websiteId);
  });

  return rename.immediate();
}

// 3. Change public/private visibility.
function changeVisibility(userId, websiteId, visibility) {
  if (!['public', 'private'].includes(visibility)) {
    throw new WebsiteManagementError(
      'INVALID_VISIBILITY',
      'Visibility must be public or private.'
    );
  }

  const update = db.transaction(() => {
    requireWebsite(userId, websiteId);

    db.prepare(`
      UPDATE websites
      SET visibility = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND user_id = ?
    `).run(visibility, websiteId, userId);

    return requireWebsite(userId, websiteId);
  });

  return update.immediate();
}

// 4. Delete a website and its version records.
function deleteWebsite(userId, websiteId) {
  const remove = db.transaction(() => {
    requireWebsite(userId, websiteId);

    const result = db.prepare(`
      DELETE FROM websites
      WHERE id = ? AND user_id = ?
    `).run(websiteId, userId);

    return result.changes === 1;
  });

  return remove.immediate();
}

module.exports = {
  listWebsites,
  renameWebsite,
  changeVisibility,
  deleteWebsite,
  WebsiteManagementError
};
