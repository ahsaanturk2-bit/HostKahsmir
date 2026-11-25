'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = '/opt/hostkashmir';
const BACKUP_DIR = path.join(ROOT, 'backups');
const STAGE = fs.mkdtempSync(path.join(BACKUP_DIR, '.staging-'));
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const archive = path.join(BACKUP_DIR, `hostkashmir-${timestamp}.tar.gz`);
const temporaryArchive = `${archive}.tmp`;

const db = require('./database');

async function main() {
  try {
    fs.mkdirSync(path.join(STAGE, 'data'), { recursive: true });

    console.log('Creating SQLite snapshot...');
    await db.backup(path.join(STAGE, 'data', 'hostkashmir.db'));
    db.close();

    console.log('Copying customer websites...');
    fs.cpSync(
      path.join(ROOT, 'data/sites'),
      path.join(STAGE, 'data/sites'),
      { recursive: true }
    );

    console.log('Copying frontend...');
    fs.cpSync(
      path.join(ROOT, 'frontend'),
      path.join(STAGE, 'frontend'),
      { recursive: true }
    );

    console.log('Copying backend source...');
    fs.cpSync(
      path.join(ROOT, 'backend'),
      path.join(STAGE, 'backend'),
      {
        recursive: true,
        filter: source => {
          const relative = path.relative(path.join(ROOT, 'backend'), source);
          const parts = relative.split(path.sep);
          const base = path.basename(source);

          return !parts.includes('node_modules')
            && !parts.includes('tmp-uploads')
            && !/^\.env($|\.)/i.test(base)
            && !/\.(pem|key)$/i.test(base);
        }
      }
    );

    console.log('Compressing backup...');
    execFileSync('tar', ['-czf', temporaryArchive, '-C', STAGE, '.']);

    fs.renameSync(temporaryArchive, archive);
    fs.chmodSync(archive, 0o600);

    execFileSync('tar', ['-tzf', archive], { stdio: 'ignore' });

    console.log('BACKUP VERIFIED');
    console.log('File:', archive);
    console.log('Size:', fs.statSync(archive).size, 'bytes');

    const oldBackups = fs.readdirSync(BACKUP_DIR)
      .filter(name => /^hostkashmir-.*\.tar\.gz$/.test(name))
      .map(name => ({
        name,
        time: fs.statSync(path.join(BACKUP_DIR, name)).mtimeMs
      }))
      .sort((a, b) => b.time - a.time);

    for (const old of oldBackups.slice(14)) {
      fs.unlinkSync(path.join(BACKUP_DIR, old.name));
    }
  } finally {
    try { db.close(); } catch (_) {}
    fs.rmSync(STAGE, { recursive: true, force: true });
    try { fs.rmSync(temporaryArchive, { force: true }); } catch (_) {}
  }
}

main().catch(error => {
  console.error('BACKUP FAILED:', error);
  process.exitCode = 1;
});
