const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { randomUUID } = require('crypto');
const { pipeline } = require('stream/promises');
const yauzl = require('yauzl');
const db = require('./database');

const DATA_ROOT = path.resolve(__dirname, '../data');
const SITES_ROOT = path.join(DATA_ROOT, 'sites');

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 50 * 1024 * 1024;
const MAX_USER_STORAGE_BYTES = 100 * 1024 * 1024;
const MAX_VERSIONS = 3;
const MAX_ZIP_ENTRIES = 5000;

const locks = new Map();

class StorageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
  }
}

async function withLock(key, callback) {
  const previous = locks.get(key) || Promise.resolve();

  let release;
  const current = new Promise(resolve => {
    release = resolve;
  });

  const tail = previous.then(() => current);
  locks.set(key, tail);

  await previous;

  try {
    return await callback();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}

function getWebsite(userId, websiteId) {
  const website = db.prepare(`
    SELECT w.*, u.status AS user_status,
           u.email_verified
    FROM websites w
    JOIN users u ON u.id = w.user_id
    WHERE w.id = ? AND w.user_id = ?
  `).get(websiteId, userId);

  if (!website) {
    throw new StorageError(
      'WEBSITE_NOT_FOUND',
      'Website not found or access denied.'
    );
  }

  if (website.status !== 'active' || website.user_status !== 'active') {
    throw new StorageError(
      'ACCOUNT_OR_WEBSITE_INACTIVE',
      'The account or website is not active.'
    );
  }

  if (website.email_verified !== 1) {
    throw new StorageError(
      'EMAIL_NOT_VERIFIED',
      'Email verification is required.'
    );
  }

  return website;
}

function safeReleasePath(siteDir, releasePath) {
  const releasesRoot = path.resolve(siteDir, 'releases');
  const resolved = path.resolve(releasePath);

  if (!resolved.startsWith(releasesRoot + path.sep)) {
    throw new StorageError(
      'INVALID_RELEASE_PATH',
      'Invalid release path.'
    );
  }

  return resolved;
}

function extractZip(zipPath, destination) {
  return new Promise((resolve, reject) => {
    let zip;
    let settled = false;
    let entryCount = 0;
    let totalBytes = 0;
    const seen = new Set();

    function fail(error) {
      if (settled) return;
      settled = true;

      try {
        if (zip) zip.close();
      } catch (_) {}

      // yauzl can reject unsafe ZIP filenames before emitting
      // the entry event. Normalize that error to our security code.
      const message = error && error.message
        ? error.message
        : String(error);

      if (
        error instanceof StorageError ||
        !/invalid relative path/i.test(message)
      ) {
        reject(error);
      } else {
        reject(new StorageError(
          'UNSAFE_ZIP_PATH',
          'ZIP contains an unsafe file path.'
        ));
      }
    }

    function finish(result) {
      if (settled) return;
      settled = true;
      resolve(result);
    }

    yauzl.open(zipPath, {
      lazyEntries: true,
      autoClose: true,
      decodeStrings: true,
      validateEntrySizes: true
    }, (openError, openedZip) => {
      if (openError) return fail(openError);

      zip = openedZip;

      zip.on('error', fail);

      zip.on('end', () => {
        finish({
          files: entryCount,
          bytes: totalBytes
        });
      });

      zip.on('entry', entry => {
        (async () => {
          entryCount++;

          if (entryCount > MAX_ZIP_ENTRIES) {
            throw new StorageError(
              'TOO_MANY_FILES',
              'ZIP contains too many entries.'
            );
          }

          const originalName = entry.fileName;

          if (
            !originalName ||
            originalName.includes('\0') ||
            originalName.includes('\\') ||
            originalName.startsWith('/') ||
            /^[a-zA-Z]:/.test(originalName) ||
            /[\x00-\x1f]/.test(originalName)
          ) {
            throw new StorageError(
              'UNSAFE_ZIP_PATH',
              'ZIP contains an unsafe file path.'
            );
          }

          const isDirectory = originalName.endsWith('/');
          const trimmedName = isDirectory
            ? originalName.slice(0, -1)
            : originalName;

          const segments = trimmedName.split('/');

          if (
            !trimmedName ||
            segments.some(segment =>
              !segment || segment === '.' || segment === '..'
            )
          ) {
            throw new StorageError(
              'UNSAFE_ZIP_PATH',
              'ZIP contains an unsafe file path.'
            );
          }

          if (originalName.length > 240) {
            throw new StorageError(
              'UNSAFE_ZIP_PATH',
              'ZIP filename is too long.'
            );
          }

          const normalizedName = trimmedName.toLowerCase();

          if (seen.has(normalizedName)) {
            throw new StorageError(
              'DUPLICATE_ZIP_PATH',
              'ZIP contains duplicate file paths.'
            );
          }

          seen.add(normalizedName);

          // Reject encrypted ZIP entries.
          if (entry.generalPurposeBitFlag & 1) {
            throw new StorageError(
              'ENCRYPTED_ZIP',
              'Encrypted ZIP files are not supported.'
            );
          }

          // Reject symlinks and special filesystem objects.
          const unixMode =
            (entry.externalFileAttributes >>> 16) & 0xffff;
          const fileType = unixMode & 0o170000;

          if (
            fileType !== 0 &&
            fileType !== 0o100000 &&
            fileType !== 0o040000
          ) {
            throw new StorageError(
              'UNSAFE_ZIP_ENTRY',
              'ZIP contains a symlink or unsupported file type.'
            );
          }

          const entryPath = path.join(destination, ...segments);
          const relative = path.relative(destination, entryPath);

          if (
            relative.startsWith('..') ||
            path.isAbsolute(relative)
          ) {
            throw new StorageError(
              'UNSAFE_ZIP_PATH',
              'ZIP path escapes the extraction directory.'
            );
          }

          if (isDirectory) {
            if (entry.uncompressedSize !== 0) {
              throw new StorageError(
                'INVALID_DIRECTORY',
                'Invalid ZIP directory entry.'
              );
            }

            await fsp.mkdir(entryPath, {
              recursive: true,
              mode: 0o755
            });
          } else {
            if (
              !Number.isSafeInteger(entry.uncompressedSize) ||
              entry.uncompressedSize < 0
            ) {
              throw new StorageError(
                'INVALID_FILE_SIZE',
                'Invalid ZIP file size.'
              );
            }

            totalBytes += entry.uncompressedSize;

            if (totalBytes > MAX_EXTRACTED_BYTES) {
              throw new StorageError(
                'EXTRACTED_SIZE_LIMIT',
                'Extracted website exceeds 50 MB.'
              );
            }

            await fsp.mkdir(path.dirname(entryPath), {
              recursive: true,
              mode: 0o755
            });

            await new Promise((streamResolve, streamReject) => {
              zip.openReadStream(entry, (streamError, readStream) => {
                if (streamError) return streamReject(streamError);

                const writeStream = fs.createWriteStream(entryPath, {
                  flags: 'wx',
                  mode: 0o644
                });

                pipeline(readStream, writeStream)
                  .then(streamResolve)
                  .catch(streamReject);
              });
            });
          }

          zip.readEntry();
        })().catch(fail);
      });

      zip.readEntry();
    });
  });
}

async function atomicSwitch(siteDir, releasePath) {
  const currentPath = path.join(siteDir, 'current');
  const temporaryLink = path.join(
    siteDir,
    `.current-${randomUUID()}`
  );

  const target = path.relative(siteDir, releasePath);

  const existing = await fsp.lstat(currentPath).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });

  if (existing && !existing.isSymbolicLink()) {
    throw new StorageError(
      'INVALID_CURRENT_PATH',
      'Current deployment path is not a symbolic link.'
    );
  }

  const oldTarget = existing
    ? await fsp.readlink(currentPath)
    : null;

  await fsp.symlink(target, temporaryLink);

  try {
    await fsp.rename(temporaryLink, currentPath);
  } catch (error) {
    await fsp.unlink(temporaryLink).catch(() => {});
    throw error;
  }

  return oldTarget;
}

async function restoreCurrent(siteDir, oldTarget) {
  const currentPath = path.join(siteDir, 'current');

  if (!oldTarget) {
    await fsp.unlink(currentPath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    return;
  }

  const temporaryLink = path.join(
    siteDir,
    `.restore-${randomUUID()}`
  );

  await fsp.symlink(oldTarget, temporaryLink);
  await fsp.rename(temporaryLink, currentPath);
}

function getUserStorageBytes(userId) {
  const result = db.prepare(`
    SELECT COALESCE(SUM(v.storage_bytes), 0) AS bytes
    FROM website_versions v
    JOIN websites w ON w.id = v.website_id
    WHERE w.user_id = ?
  `).get(userId);

  return result.bytes;
}

async function deployZip({ userId, websiteId, zipPath }) {
  if (
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    !Number.isSafeInteger(websiteId) ||
    websiteId <= 0
  ) {
    throw new StorageError('INVALID_INPUT', 'Invalid user or website ID.');
  }

  return withLock(`user:${userId}`, async () => {
    const website = getWebsite(userId, websiteId);

    const archiveStat = await fsp.stat(zipPath).catch(() => null);

    if (!archiveStat || !archiveStat.isFile()) {
      throw new StorageError('INVALID_UPLOAD', 'ZIP upload not found.');
    }

    if (archiveStat.size > MAX_UPLOAD_BYTES) {
      throw new StorageError(
        'UPLOAD_SIZE_LIMIT',
        'ZIP upload exceeds 50 MB.'
      );
    }

    const siteDir = path.join(SITES_ROOT, String(websiteId));
    const stageDir = path.join(
      siteDir,
      `.staging-${randomUUID()}`
    );

    let finalDir;
    let oldCurrentTarget = null;
    let switched = false;
    let databaseCommitted = false;

    try {
      await fsp.mkdir(stageDir, {
        recursive: true,
        mode: 0o755
      });

      const extracted = await extractZip(zipPath, stageDir);

      const indexPath = path.join(stageDir, 'index.html');
      const indexStat = await fsp.lstat(indexPath).catch(() => null);

      if (!indexStat || !indexStat.isFile() || indexStat.isSymbolicLink()) {
        throw new StorageError(
          'INDEX_HTML_REQUIRED',
          'ZIP must contain index.html at its root.'
        );
      }

      const usedBytes = getUserStorageBytes(userId);

      if (usedBytes + extracted.bytes > MAX_USER_STORAGE_BYTES) {
        throw new StorageError(
          'USER_STORAGE_LIMIT',
          'Upload would exceed the 100 MB user storage limit.'
        );
      }

      const oldVersions = db.prepare(`
        SELECT id, version_number, release_path
        FROM website_versions
        WHERE website_id = ?
        ORDER BY version_number ASC
      `).all(websiteId);

      const maxVersion = db.prepare(`
        SELECT COALESCE(MAX(version_number), 0) AS version
        FROM website_versions
        WHERE website_id = ?
      `).get(websiteId).version;

      const versionNumber = maxVersion + 1;

      const releaseName = `v${versionNumber}-${randomUUID()}`;
      const releasesDir = path.join(siteDir, 'releases');

      await fsp.mkdir(releasesDir, {
        recursive: true,
        mode: 0o755
      });

      finalDir = path.join(releasesDir, releaseName);

      await fsp.rename(stageDir, finalDir);

      oldCurrentTarget = await atomicSwitch(siteDir, finalDir);
      switched = true;

      const versionsToRemove = oldVersions.slice(
        0,
        Math.max(0, oldVersions.length - (MAX_VERSIONS - 1))
      );

      const commit = db.transaction(() => {
        const inserted = db.prepare(`
          INSERT INTO website_versions
          (website_id, version_number, storage_bytes, release_path)
          VALUES (?, ?, ?, ?)
        `).run(
          websiteId,
          versionNumber,
          extracted.bytes,
          finalDir
        );

        const versionId = Number(inserted.lastInsertRowid);

        db.prepare(`
          UPDATE websites
          SET current_version_id = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND user_id = ?
        `).run(versionId, websiteId, userId);

        for (const oldVersion of versionsToRemove) {
          db.prepare(`
            DELETE FROM website_versions
            WHERE id = ? AND website_id = ?
          `).run(oldVersion.id, websiteId);
        }

        return versionId;
      });

      const versionId = commit.immediate();
      databaseCommitted = true;

      for (const oldVersion of versionsToRemove) {
        try {
          const oldPath = safeReleasePath(siteDir, oldVersion.release_path);
          await fsp.rm(oldPath, { recursive: true, force: true });
        } catch (_) {}
      }

      return {
        success: true,
        websiteId,
        subdomain: website.subdomain,
        versionId,
        versionNumber,
        files: extracted.files,
        storageBytes: extracted.bytes,
        userStorageBytes: getUserStorageBytes(userId),
        versionsKept: Math.min(oldVersions.length + 1, MAX_VERSIONS)
      };

    } catch (error) {
      if (switched && !databaseCommitted) {
        await restoreCurrent(siteDir, oldCurrentTarget).catch(() => {});
      }

      if (finalDir && !databaseCommitted) {
        await fsp.rm(finalDir, {
          recursive: true,
          force: true
        }).catch(() => {});
      }

      throw error;

    } finally {
      await fsp.rm(stageDir, {
        recursive: true,
        force: true
      }).catch(() => {});
    }
  });
}

function listVersions(userId, websiteId) {
  getWebsite(userId, websiteId);

  return db.prepare(`
    SELECT v.id, v.version_number, v.storage_bytes,
           v.created_at,
           CASE WHEN w.current_version_id = v.id
                THEN 1 ELSE 0 END AS is_current
    FROM website_versions v
    JOIN websites w ON w.id = v.website_id
    WHERE v.website_id = ? AND w.user_id = ?
    ORDER BY v.version_number DESC
  `).all(websiteId, userId);
}

async function restoreVersion(userId, websiteId, versionId) {
  return withLock(`user:${userId}`, async () => {
    getWebsite(userId, websiteId);

    const version = db.prepare(`
      SELECT v.*
      FROM website_versions v
      JOIN websites w ON w.id = v.website_id
      WHERE v.id = ? AND v.website_id = ? AND w.user_id = ?
    `).get(versionId, websiteId, userId);

    if (!version) {
      throw new StorageError(
        'VERSION_NOT_FOUND',
        'Website version not found or access denied.'
      );
    }

    const siteDir = path.join(SITES_ROOT, String(websiteId));
    const releasePath = safeReleasePath(siteDir, version.release_path);
    const indexPath = path.join(releasePath, 'index.html');

    const indexStat = await fsp.lstat(indexPath).catch(() => null);

    if (!indexStat || !indexStat.isFile() || indexStat.isSymbolicLink()) {
      throw new StorageError(
        'RELEASE_NOT_FOUND',
        'The selected release is missing or invalid.'
      );
    }

    const oldTarget = await atomicSwitch(siteDir, releasePath);

    try {
      db.prepare(`
        UPDATE websites
        SET current_version_id = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND user_id = ?
      `).run(versionId, websiteId, userId);
    } catch (error) {
      await restoreCurrent(siteDir, oldTarget).catch(() => {});
      throw error;
    }

    return {
      success: true,
      websiteId,
      restoredVersionId: versionId,
      versionNumber: version.version_number
    };
  });
}

async function deleteWebsiteWithFiles(userId, websiteId) {
  return withLock(`user:${userId}`, async () => {
    getWebsite(userId, websiteId);

    const siteDir = path.join(SITES_ROOT, String(websiteId));
    const tombstone = path.join(
      SITES_ROOT,
      `.deleted-${websiteId}-${randomUUID()}`
    );

    const exists = await fsp.lstat(siteDir).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });

    if (exists) {
      await fsp.rename(siteDir, tombstone);
    }

    try {
      const result = db.prepare(`
        DELETE FROM websites
        WHERE id = ? AND user_id = ?
      `).run(websiteId, userId);

      if (result.changes !== 1) {
        throw new StorageError(
          'WEBSITE_NOT_FOUND',
          'Website could not be deleted.'
        );
      }
    } catch (error) {
      if (exists) {
        await fsp.rename(tombstone, siteDir).catch(() => {});
      }
      throw error;
    }

    await fsp.rm(tombstone, {
      recursive: true,
      force: true
    }).catch(() => {});

    return {
      success: true,
      websiteId,
      filesDeleted: Boolean(exists)
    };
  });
}

module.exports = {
  deployZip,
  listVersions,
  restoreVersion,
  deleteWebsiteWithFiles,
  StorageError,
  LIMITS: {
    MAX_UPLOAD_BYTES,
    MAX_EXTRACTED_BYTES,
    MAX_USER_STORAGE_BYTES,
    MAX_VERSIONS,
    MAX_ZIP_ENTRIES
  }
};
