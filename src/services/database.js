'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DB_PATH =
  process.env.JARVIS_DB_PATH ||
  '/var/www/jarvis/data/jarvis.sqlite';

fs.mkdirSync(path.dirname(DB_PATH), {
  recursive: true,
});

const db = new Database(DB_PATH);

// SQLite settings
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('busy_timeout = 5000');

// Conversation history table
db.exec(`
  CREATE TABLE IF NOT EXISTS conversation_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_conversation_user_id
  ON conversation_messages(user_id, id);
`);

const MAX_MESSAGES = 12;

const getHistoryStatement = db.prepare(`
  SELECT role, content
  FROM conversation_messages
  WHERE user_id = ?
  ORDER BY id DESC
  LIMIT ?
`);

const insertMessageStatement = db.prepare(`
  INSERT INTO conversation_messages (
    user_id,
    role,
    content,
    created_at
  )
  VALUES (?, ?, ?, ?)
`);

const trimHistoryStatement = db.prepare(`
  DELETE FROM conversation_messages
  WHERE user_id = ?
  AND id NOT IN (
    SELECT id
    FROM conversation_messages
    WHERE user_id = ?
    ORDER BY id DESC
    LIMIT ?
  )
`);

const saveExchangeTransaction = db.transaction(
  (userId, userMessage, assistantMessage) => {
    const now = Date.now();

    insertMessageStatement.run(
      userId,
      'user',
      userMessage,
      now
    );

    insertMessageStatement.run(
      userId,
      'assistant',
      assistantMessage,
      now
    );

    trimHistoryStatement.run(
      userId,
      userId,
      MAX_MESSAGES
    );
  }
);

function getHistory(userId) {
  return getHistoryStatement
    .all(userId, MAX_MESSAGES)
    .reverse();
}

function saveExchange(userId, userMessage, assistantMessage) {
  saveExchangeTransaction(
    userId,
    userMessage,
    assistantMessage
  );
}

function clearConversation(userId) {
  const result = db.prepare(`
    DELETE FROM conversation_messages
    WHERE user_id = ?
  `).run(userId);

  return result.changes;
}

function closeDatabase() {
  if (db.open) {
    db.close();
  }
}

module.exports = {
  getHistory,
  saveExchange,
  clearConversation,
  closeDatabase,
};
