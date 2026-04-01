'use strict';

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'nexzap.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ── Schema ────────────────────────────────────────────────────────────────────

db.exec(`
  CREATE TABLE IF NOT EXISTS funnels (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT DEFAULT '',
    created_at  TEXT DEFAULT (datetime('now')),
    updated_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS funnel_steps (
    id            TEXT PRIMARY KEY,
    funnel_id     TEXT NOT NULL,
    step_index    INTEGER NOT NULL,
    type          TEXT NOT NULL,
    content       TEXT DEFAULT '',
    media_url     TEXT DEFAULT '',
    delay_before  INTEGER DEFAULT 0,
    delay_seconds INTEGER DEFAULT 0,
    show_typing   INTEGER DEFAULT 0,
    wait_for_reply INTEGER DEFAULT 0,
    FOREIGN KEY (funnel_id) REFERENCES funnels(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS products (
    id           TEXT PRIMARY KEY,
    platform     TEXT NOT NULL,
    product_id   TEXT NOT NULL,
    product_name TEXT NOT NULL,
    funnel_id    TEXT,
    active       INTEGER DEFAULT 1,
    created_at   TEXT DEFAULT (datetime('now')),
    UNIQUE(platform, product_id)
  );

  CREATE TABLE IF NOT EXISTS instances (
    name        TEXT PRIMARY KEY,
    active      INTEGER DEFAULT 1,
    last_used_at TEXT,
    total_sent  INTEGER DEFAULT 0,
    created_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS conversations (
    phone_key     TEXT PRIMARY KEY,
    remote_jid    TEXT NOT NULL,
    funnel_id     TEXT,
    step_index    INTEGER DEFAULT 0,
    customer_name TEXT DEFAULT 'Cliente',
    customer_phone TEXT,
    customer_email TEXT,
    order_id      TEXT,
    platform      TEXT,
    product_name  TEXT,
    instance_name TEXT,
    status        TEXT DEFAULT 'active',
    error_msg     TEXT,
    created_at    TEXT DEFAULT (datetime('now')),
    updated_at    TEXT DEFAULT (datetime('now')),
    completed_at  TEXT
  );

  CREATE TABLE IF NOT EXISTS logs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    level      TEXT NOT NULL,
    type       TEXT NOT NULL,
    message    TEXT NOT NULL,
    data       TEXT,
    phone_key  TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_logs_created  ON logs(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_logs_level    ON logs(level);
  CREATE INDEX IF NOT EXISTS idx_conv_status   ON conversations(status);
  CREATE INDEX IF NOT EXISTS idx_conv_created  ON conversations(created_at DESC);
`);

// Sem seed automático — instâncias são adicionadas pelo painel

// ── Helpers ───────────────────────────────────────────────────────────────────

function uid(prefix) {
  return prefix + '_' + uuidv4().replace(/-/g, '').substring(0, 12).toUpperCase();
}

// ── Funnels ───────────────────────────────────────────────────────────────────

const Funnels = {
  list() {
    const rows = db.prepare('SELECT * FROM funnels ORDER BY created_at DESC').all();
    return rows.map(f => ({
      ...f,
      steps: db.prepare('SELECT * FROM funnel_steps WHERE funnel_id = ? ORDER BY step_index').all(f.id)
    }));
  },

  get(id) {
    const f = db.prepare('SELECT * FROM funnels WHERE id = ?').get(id);
    if (!f) return null;
    f.steps = db.prepare('SELECT * FROM funnel_steps WHERE funnel_id = ? ORDER BY step_index').all(id);
    return f;
  },

  create(data) {
    const id = uid('FNL');
    db.prepare('INSERT INTO funnels (id, name, description) VALUES (?, ?, ?)')
      .run(id, data.name.trim(), data.description || '');
    return id;
  },

  save(id, data) {
    // Atualiza metadados
    db.prepare("UPDATE funnels SET name = ?, description = ?, updated_at = datetime('now') WHERE id = ?")
      .run(data.name.trim(), data.description || '', id);

    // Substitui os passos
    db.prepare('DELETE FROM funnel_steps WHERE funnel_id = ?').run(id);

    const ins = db.prepare(`
      INSERT INTO funnel_steps
        (id, funnel_id, step_index, type, content, media_url, delay_before, delay_seconds, show_typing, wait_for_reply)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    (data.steps || []).forEach((s, idx) => {
      ins.run(
        uid('STP'), id, idx,
        s.type,
        s.content    || '',
        s.media_url  || '',
        Number(s.delay_before)  || 0,
        Number(s.delay_seconds) || 0,
        s.show_typing    ? 1 : 0,
        s.wait_for_reply ? 1 : 0
      );
    });
  },

  delete(id) {
    db.prepare('DELETE FROM funnels WHERE id = ?').run(id);
  }
};

// ── Products ──────────────────────────────────────────────────────────────────

const Products = {
  list() {
    return db.prepare(`
      SELECT p.*, f.name as funnel_name
      FROM products p
      LEFT JOIN funnels f ON p.funnel_id = f.id
      ORDER BY p.created_at DESC
    `).all();
  },

  get(id) {
    return db.prepare('SELECT * FROM products WHERE id = ?').get(id);
  },

  findByPlatformProduct(platform, productId) {
    return db.prepare(
      'SELECT * FROM products WHERE platform = ? AND product_id = ? AND active = 1'
    ).get(platform, String(productId));
  },

  create(data) {
    const id = uid('PRD');
    db.prepare('INSERT INTO products (id, platform, product_id, product_name, funnel_id) VALUES (?, ?, ?, ?, ?)')
      .run(id, data.platform, String(data.product_id), data.product_name, data.funnel_id || null);
    return id;
  },

  update(id, data) {
    db.prepare(`
      UPDATE products
      SET platform = ?, product_id = ?, product_name = ?, funnel_id = ?, active = ?
      WHERE id = ?
    `).run(data.platform, String(data.product_id), data.product_name, data.funnel_id || null, data.active ? 1 : 0, id);
  },

  delete(id) {
    db.prepare('DELETE FROM products WHERE id = ?').run(id);
  }
};

// ── Instances ─────────────────────────────────────────────────────────────────

const Instances = {
  list() {
    return db.prepare('SELECT * FROM instances ORDER BY name').all();
  },

  getActive() {
    return db.prepare(
      "SELECT * FROM instances WHERE active = 1 ORDER BY COALESCE(last_used_at, '1970-01-01')"
    ).all();
  },

  toggle(name, active) {
    db.prepare('UPDATE instances SET active = ? WHERE name = ?').run(active ? 1 : 0, name);
  },

  markUsed(name) {
    db.prepare("UPDATE instances SET last_used_at = datetime('now'), total_sent = total_sent + 1 WHERE name = ?").run(name);
  },

  add(name) {
    db.prepare('INSERT OR IGNORE INTO instances (name) VALUES (?)').run(name.trim());
  },

  remove(name) {
    db.prepare('DELETE FROM instances WHERE name = ?').run(name);
  }
};

// ── Conversations ─────────────────────────────────────────────────────────────

const Conversations = {
  list() {
    return db.prepare(`
      SELECT c.*, f.name as funnel_name
      FROM conversations c
      LEFT JOIN funnels f ON c.funnel_id = f.id
      ORDER BY c.created_at DESC
      LIMIT 300
    `).all();
  },

  get(phoneKey) {
    return db.prepare('SELECT * FROM conversations WHERE phone_key = ?').get(phoneKey);
  },

  upsert(data) {
    db.prepare(`
      INSERT INTO conversations
        (phone_key, remote_jid, funnel_id, step_index, customer_name, customer_phone, customer_email,
         order_id, platform, product_name, instance_name, status)
      VALUES
        (@phone_key, @remote_jid, @funnel_id, @step_index, @customer_name, @customer_phone, @customer_email,
         @order_id, @platform, @product_name, @instance_name, @status)
      ON CONFLICT(phone_key) DO UPDATE SET
        remote_jid    = excluded.remote_jid,
        funnel_id     = excluded.funnel_id,
        step_index    = excluded.step_index,
        customer_name = excluded.customer_name,
        customer_phone= excluded.customer_phone,
        order_id      = excluded.order_id,
        platform      = excluded.platform,
        product_name  = excluded.product_name,
        instance_name = excluded.instance_name,
        status        = excluded.status,
        customer_email= excluded.customer_email,
        error_msg     = NULL,
        completed_at  = NULL,
        updated_at    = datetime('now')
    `).run(data);
  },

  setStep(phoneKey, stepIndex, status) {
    db.prepare("UPDATE conversations SET step_index = ?, status = ?, updated_at = datetime('now') WHERE phone_key = ?")
      .run(stepIndex, status, phoneKey);
  },

  setError(phoneKey, msg) {
    db.prepare("UPDATE conversations SET status = 'error', error_msg = ?, updated_at = datetime('now') WHERE phone_key = ?")
      .run(msg, phoneKey);
  },

  updateInstance(phoneKey, instanceName) {
    db.prepare("UPDATE conversations SET instance_name = ?, updated_at = datetime('now') WHERE phone_key = ?")
      .run(instanceName, phoneKey);
  },

  complete(phoneKey) {
    db.prepare("UPDATE conversations SET status = 'completed', completed_at = datetime('now'), updated_at = datetime('now') WHERE phone_key = ?")
      .run(phoneKey);
  },

  stats() {
    return {
      total:     db.prepare("SELECT COUNT(*) as c FROM conversations").get().c,
      active:    db.prepare("SELECT COUNT(*) as c FROM conversations WHERE status = 'active'").get().c,
      waiting:   db.prepare("SELECT COUNT(*) as c FROM conversations WHERE status = 'waiting_reply'").get().c,
      completed: db.prepare("SELECT COUNT(*) as c FROM conversations WHERE status = 'completed'").get().c,
      error:     db.prepare("SELECT COUNT(*) as c FROM conversations WHERE status = 'error'").get().c,
    };
  }
};

// ── Logs ──────────────────────────────────────────────────────────────────────

const Logs = {
  add(level, type, message, data = null, phoneKey = null) {
    try {
      db.prepare('INSERT INTO logs (level, type, message, data, phone_key) VALUES (?, ?, ?, ?, ?)')
        .run(level, type, message, data ? JSON.stringify(data) : null, phoneKey || null);
      // Limpar logs antigos periodicamente (mantém 5000)
      if (Math.random() < 0.01) {
        db.prepare('DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY id DESC LIMIT 5000)').run();
      }
    } catch (e) {
      console.error('[LOGS] Erro ao salvar log:', e.message);
    }
  },

  list({ level, type, phoneKey, limit = 200 } = {}) {
    let q = 'SELECT * FROM logs';
    const conds = [];
    const params = [];
    if (level)    { conds.push('level = ?');        params.push(level); }
    if (type)     { conds.push('type LIKE ?');       params.push('%' + type + '%'); }
    if (phoneKey) { conds.push('phone_key = ?');     params.push(phoneKey); }
    if (conds.length) q += ' WHERE ' + conds.join(' AND ');
    q += ' ORDER BY id DESC LIMIT ' + Math.min(parseInt(limit) || 200, 1000);
    return db.prepare(q).all(...params);
  }
};

module.exports = { db, Funnels, Products, Instances, Conversations, Logs };
