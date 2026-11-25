
const fs = require('fs');
const path = require('path');
const db = require('./database');

const schemaPath = path.join(__dirname, 'schema.sql');
const schema = fs.readFileSync(schemaPath, 'utf8');

try {
  db.exec(schema);

  console.log('========== DATABASE INITIALIZED ==========');

  const tables = db.prepare(`
    SELECT name
    FROM sqlite_master
    WHERE type = 'table'
    ORDER BY name
  `).all();

  console.log('Database tables:');

  for (const table of tables) {
    console.log('PASS:', table.name);
  }

  console.log('');
  console.log('Schema version:',
    db.prepare('SELECT MAX(version) AS version FROM schema_version').get().version
  );

  console.log('Database path:',
    path.join(__dirname, '../data/hostkashmir.db')
  );

} catch (error) {
  console.error('DATABASE ERROR:', error.message);
  process.exitCode = 1;
} finally {
  db.close();
}
