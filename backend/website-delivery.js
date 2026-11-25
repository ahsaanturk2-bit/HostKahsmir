const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const DOMAIN_SUFFIX = '.hostkashmir.gulfvs.com';

function isInside(parent, target) {
  const relative = path.relative(parent, target);
  return relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
     relative !== '..' &&
     !path.isAbsolute(relative));
}

function notFound(res) {
  return res
    .status(404)
    .set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    })
    .type('text/plain')
    .send('Not found');
}

function getCustomerSubdomain(req) {
  const rawHost = String(req.headers.host || '').toLowerCase();

  if (!rawHost || /[\s,\/\\]/.test(rawHost)) {
    return null;
  }

  let hostname;

  try {
    hostname = new URL(`http://${rawHost}`).hostname.toLowerCase();
  } catch (_) {
    return null;
  }

  hostname = hostname.replace(/\.$/, '');

  if (!hostname.endsWith(DOMAIN_SUFFIX)) {
    return null;
  }

  const subdomain = hostname.slice(0, -DOMAIN_SUFFIX.length);

  // Only one valid subdomain label is accepted.
  if (
    subdomain.length < 3 ||
    subdomain.length > 30 ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(subdomain) ||
    subdomain.includes('--')
  ) {
    return null;
  }

  return subdomain;
}

function getSafeRequestPath(requestPath) {
  if (
    typeof requestPath !== 'string' ||
    /%(?:2f|5c)/i.test(requestPath)
  ) {
    return null;
  }

  let decoded;

  try {
    decoded = decodeURIComponent(requestPath);
  } catch (_) {
    return null;
  }

  if (
    !decoded.startsWith('/') ||
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    /[\x00-\x1f\x7f]/.test(decoded)
  ) {
    return null;
  }

  const segments = decoded.split('/').slice(1);

  if (segments.some(segment =>
    segment === '.' ||
    segment === '..' ||
    segment.startsWith('.')
  )) {
    return null;
  }

  return decoded;
}

function createWebsiteDelivery({ db, sitesRoot }) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('A database connection is required.');
  }

  if (!sitesRoot) {
    throw new TypeError('A sites directory is required.');
  }

  const absoluteSitesRoot = path.resolve(sitesRoot);

  return async function websiteDelivery(req, res, next) {
    try {
      const subdomain = getCustomerSubdomain(req);

      if (!subdomain) {
        return notFound(res);
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return res
          .status(405)
          .set({
            Allow: 'GET, HEAD',
            'Cache-Control': 'no-store'
          })
          .type('text/plain')
          .send('Method not allowed');
      }

      const website = db.prepare(`
        SELECT
          w.id,
          w.subdomain,
          w.visibility,
          w.status,
          w.current_version_id,
          u.status AS user_status,
          u.email_verified,
          v.release_path
        FROM websites w
        JOIN users u ON u.id = w.user_id
        JOIN website_versions v
          ON v.id = w.current_version_id
         AND v.website_id = w.id
        WHERE w.subdomain = ?
          AND w.visibility = 'public'
          AND w.status = 'active'
          AND u.status = 'active'
          AND u.email_verified = 1
        LIMIT 1
      `).get(subdomain);

      // Deliberately hide private, suspended and unknown websites.
      if (!website || !website.current_version_id) {
        return notFound(res);
      }

      const siteRoot = path.resolve(
        absoluteSitesRoot,
        String(website.id)
      );

      const releasesRoot = path.join(siteRoot, 'releases');
      const storedRelease = path.resolve(website.release_path);

      // Never trust a database path outside this website's releases.
      if (!isInside(releasesRoot, storedRelease) ||
          storedRelease === releasesRoot) {
        return notFound(res);
      }

      const safePath = getSafeRequestPath(req.path);

      if (safePath === null) {
        return notFound(res);
      }

      // Resolve actual filesystem paths to detect symlink escapes.
      const realReleasesRoot = await fsp.realpath(releasesRoot);
      const realRelease = await fsp.realpath(storedRelease);

      if (
        !isInside(realReleasesRoot, realRelease) ||
        realRelease === realReleasesRoot
      ) {
        return notFound(res);
      }

      let requestedFile = path.resolve(realRelease, `.${safePath}`);

      if (!isInside(realRelease, requestedFile)) {
        return notFound(res);
      }

      let realFile;
      let fileStat;

      async function resolveFile(candidate) {
        const actualPath = await fsp.realpath(candidate);

        if (!isInside(realRelease, actualPath)) {
          return null;
        }

        const stat = await fsp.stat(actualPath);

        if (stat.isDirectory()) {
          return resolveFile(path.join(actualPath, 'index.html'));
        }

        if (!stat.isFile()) {
          return null;
        }

        return {
          file: actualPath,
          stat
        };
      }

      try {
        const resolved = await resolveFile(requestedFile);

        if (resolved) {
          realFile = resolved.file;
          fileStat = resolved.stat;
        }
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) {
          throw error;
        }
      }

      // Support client-side routes for single-page applications.
      if (!realFile && !path.extname(safePath)) {
        const fallback = await resolveFile(
          path.join(realRelease, 'index.html')
        ).catch(error => {
          if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) {
            return null;
          }
          throw error;
        });

        if (fallback) {
          realFile = fallback.file;
          fileStat = fallback.stat;
        }
      }

      if (!realFile || !fileStat) {
        return notFound(res);
      }

      res.set({
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin'
      });

      res.sendFile(
        realFile,
        {
          dotfiles: 'deny',
          cacheControl: false
        },
        error => {
          if (!error) return;

          if (res.headersSent) {
            return next(error);
          }

          if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) {
            return notFound(res);
          }

          next(error);
        }
      );

    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) {
        return notFound(res);
      }

      next(error);
    }
  };
}

module.exports = {
  createWebsiteDelivery,
  getCustomerSubdomain,
  getSafeRequestPath
};
