
const Database = require('better-sqlite3');
const path = require('path');

const databasePath = path.join(
  __dirname,
  '../data/hostkashmir.db'
);

const db = new Database(databasePath);

db.pragma('foreign_keys = ON');
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

module.exports = db;
