/** SQLite persistence for panes and messages, on Node's built-in SQLite. */
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS panes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  cwd TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pane_id TEXT NOT NULL,
  role TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_pane ON messages (pane_id, id);
`;

const SQLITE_CONSTRAINT = 19;

export class Store {
  #db;
  #sql;

  constructor(path) {
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.#db.exec(SCHEMA);
    const prepare = (sql) => this.#db.prepare(sql);
    this.#sql = {
      panes: prepare('SELECT * FROM panes ORDER BY updated_at DESC, rowid DESC'),
      paneExists: prepare('SELECT 1 FROM panes WHERE id = ?'),
      createPane: prepare(
        'INSERT INTO panes (id, workspace_id, title, cwd, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING *',
      ),
      renamePane: prepare('UPDATE panes SET title = ?, updated_at = ? WHERE id = ? RETURNING *'),
      addMessage: prepare(
        `INSERT INTO messages (pane_id, role, body, created_at)
         SELECT id, ?, ?, ? FROM panes WHERE id = ? RETURNING *`,
      ),
      messages: prepare('SELECT * FROM messages WHERE pane_id = ? ORDER BY id DESC LIMIT ?'),
    };
  }

  /** All panes, most recently updated first. */
  panes() {
    return this.#sql.panes.all();
  }

  /** The new pane, or undefined when the id is already taken. */
  createPane({ id, workspace_id, title, cwd }) {
    try {
      return this.#sql.createPane.get(id, workspace_id, title, cwd, Date.now());
    } catch (err) {
      // The low byte is SQLite's primary result code.
      if ((err.errcode & 0xff) === SQLITE_CONSTRAINT) return undefined;
      throw err;
    }
  }

  /** The renamed pane, or undefined when it does not exist. */
  renamePane(id, title) {
    return this.#sql.renamePane.get(title, Date.now(), id);
  }

  /** The new message, or undefined when the pane does not exist. */
  addMessage(paneId, role, body) {
    return this.#sql.addMessage.get(role, body, Date.now(), paneId);
  }

  /** The newest `limit` messages, oldest first, or undefined when the pane does not exist. */
  messages(paneId, limit) {
    if (!this.#sql.paneExists.get(paneId)) return undefined;
    return this.#sql.messages.all(paneId, limit).reverse();
  }

  close() {
    this.#db.close();
  }
}
