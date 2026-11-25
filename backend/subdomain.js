const db = require('./database');

const RESERVED_PREFIXES = ['xn--'];

function validateSubdomain(value) {
  if (typeof value !== 'string') {
    return { valid: false, message: 'Subdomain must be text.' };
  }

  const subdomain = value.trim().toLowerCase();

  if (subdomain.length < 3 || subdomain.length > 30) {
    return {
      valid: false,
      message: 'Subdomain must contain 3 to 30 characters.'
    };
  }

  if (!/^[a-z0-9-]+$/.test(subdomain)) {
    return {
      valid: false,
      message: 'Only lowercase letters, numbers and hyphens are allowed.'
    };
  }

  if (subdomain.startsWith('-') || subdomain.endsWith('-')) {
    return {
      valid: false,
      message: 'Subdomain cannot start or end with a hyphen.'
    };
  }

  if (subdomain.includes('--')) {
    return {
      valid: false,
      message: 'Consecutive hyphens are not allowed.'
    };
  }

  if (RESERVED_PREFIXES.some(prefix => subdomain.startsWith(prefix))) {
    return {
      valid: false,
      message: 'This subdomain is not allowed.'
    };
  }

  const reserved = db.prepare(
    'SELECT 1 FROM reserved_subdomains WHERE subdomain = ?'
  ).get(subdomain);

  if (reserved) {
    return {
      valid: false,
      message: 'This subdomain is reserved.'
    };
  }

  const existing = db.prepare(
    'SELECT 1 FROM websites WHERE subdomain = ?'
  ).get(subdomain);

  if (existing) {
    return {
      valid: false,
      message: 'This subdomain is already taken.'
    };
  }

  return {
    valid: true,
    subdomain,
    message: 'Subdomain is available.'
  };
}

module.exports = { validateSubdomain };
