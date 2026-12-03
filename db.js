const fs = require('node:fs');
const path = require('node:path');

const useTurso = Boolean(process.env.TURSO_DATABASE_URL);

let localDb = null;
let tursoClient = null;
let initPromise = null;

function getClient() {
  if (useTurso) {
    if (!tursoClient) {
      const { createClient } = require('@libsql/client');
      tursoClient = createClient({
        url: process.env.TURSO_DATABASE_URL,
        authToken: process.env.TURSO_AUTH_TOKEN,
      });
    }
    return { type: 'turso', client: tursoClient };
  }

  if (!localDb) {
    const { DatabaseSync } = require('node:sqlite');
    const dataDir = path.join(__dirname, 'data');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    localDb = new DatabaseSync(path.join(dataDir, 'pendaftaran.db'));
  }
  return { type: 'local', client: localDb };
}

async function execSql(sql) {
  const { type, client } = getClient();
  if (type === 'turso') {
    await client.execute(sql);
  } else {
    client.exec(sql);
  }
}

async function runQuery(sql, args = []) {
  const { type, client } = getClient();
  if (type === 'turso') {
    const res = await client.execute({ sql, args });
    return {
      rows: res.rows,
      lastInsertRowid: res.lastInsertRowid != null ? Number(res.lastInsertRowid) : null,
      changes: res.rowsAffected ?? 0,
    };
  }

  const stmt = client.prepare(sql);
  const upper = sql.trimStart().toUpperCase();
  if (upper.startsWith('SELECT') || upper.startsWith('PRAGMA')) {
    return { rows: stmt.all(...args), lastInsertRowid: null, changes: 0 };
  }
  const result = stmt.run(...args);
  return {
    rows: [],
    lastInsertRowid: result.lastInsertRowid != null ? Number(result.lastInsertRowid) : null,
    changes: result.changes ?? 0,
  };
}

async function migrateIfNeeded() {
  const { rows: cols } = await runQuery(`PRAGMA table_info(pendaftar)`);
  const colNames = new Set(cols.map((c) => c.name));

  if (colNames.has('nik') && !colNames.has('ruangan')) {
    await execSql(`
      CREATE TABLE pendaftar_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kode_pendaftaran TEXT UNIQUE NOT NULL,
        jenis_layanan TEXT NOT NULL CHECK (jenis_layanan IN ('Buat Baru', 'Perpanjang')),
        tipe_sim TEXT NOT NULL CHECK (tipe_sim IN ('SIM A', 'SIM C')),
        nama TEXT NOT NULL,
        no_telp TEXT NOT NULL,
        ruangan TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);
    await execSql(`
      INSERT INTO pendaftar_new (id, kode_pendaftaran, jenis_layanan, tipe_sim, nama, no_telp, ruangan, created_at)
      SELECT id, kode_pendaftaran, jenis_layanan, tipe_sim, nama, no_telp, '', created_at FROM pendaftar;
    `);
    await execSql(`DROP TABLE pendaftar;`);
    await execSql(`ALTER TABLE pendaftar_new RENAME TO pendaftar;`);
  }
}

function initDb() {
  if (!initPromise) {
    initPromise = (async () => {
      await execSql(`
        CREATE TABLE IF NOT EXISTS pendaftar (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kode_pendaftaran TEXT UNIQUE NOT NULL,
          jenis_layanan TEXT NOT NULL CHECK (jenis_layanan IN ('Buat Baru', 'Perpanjang')),
          tipe_sim TEXT NOT NULL CHECK (tipe_sim IN ('SIM A', 'SIM C')),
          nama TEXT NOT NULL,
          no_telp TEXT NOT NULL,
          ruangan TEXT DEFAULT '',
          created_at TEXT NOT NULL
        );
      `);
      await migrateIfNeeded();
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

function generateKode(id) {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const seq = String(id).padStart(4, '0');
  return `SIM-${y}${m}${d}-${seq}`;
}

async function createPendaftar({ jenis_layanan, tipe_sim, nama, no_telp, ruangan = '' }) {
  await initDb();
  const createdAt = new Date().toISOString();
  const tempCode = `TEMP-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const result = await runQuery(
    `INSERT INTO pendaftar (kode_pendaftaran, jenis_layanan, tipe_sim, nama, no_telp, ruangan, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [tempCode, jenis_layanan, tipe_sim, nama, no_telp, ruangan, createdAt]
  );

  const id = result.lastInsertRowid;
  const kode = generateKode(id);

  await runQuery(`UPDATE pendaftar SET kode_pendaftaran = ? WHERE id = ?`, [kode, id]);

  const { rows } = await runQuery(`SELECT * FROM pendaftar WHERE id = ?`, [id]);
  return rows[0];
}

async function listPendaftar({ search = '', jenis_layanan = '', tipe_sim = '' } = {}) {
  await initDb();
  const conditions = [];
  const params = [];

  if (jenis_layanan) {
    conditions.push('jenis_layanan = ?');
    params.push(jenis_layanan);
  }

  if (tipe_sim) {
    conditions.push('tipe_sim = ?');
    params.push(tipe_sim);
  }

  if (search) {
    conditions.push('(nama LIKE ? OR ruangan LIKE ? OR no_telp LIKE ? OR kode_pendaftaran LIKE ?)');
    const pattern = `%${search}%`;
    params.push(pattern, pattern, pattern, pattern);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const query = `SELECT * FROM pendaftar ${whereClause} ORDER BY id DESC`;

  const { rows } = await runQuery(query, params);
  return rows;
}

async function deletePendaftar(id) {
  await initDb();
  const result = await runQuery(`DELETE FROM pendaftar WHERE id = ?`, [id]);
  return result.changes > 0;
}

async function resetPendaftar() {
  await initDb();
  await runQuery(`DELETE FROM pendaftar`);
  try {
    await runQuery(`DELETE FROM sqlite_sequence WHERE name = 'pendaftar'`);
  } catch {
    // Ignore if sqlite_sequence does not exist yet
  }
}

async function getStats() {
  await initDb();
  const { rows } = await runQuery(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN jenis_layanan = 'Buat Baru' THEN 1 ELSE 0 END) AS buat_baru,
      SUM(CASE WHEN jenis_layanan = 'Perpanjang' THEN 1 ELSE 0 END) AS perpanjang,
      SUM(CASE WHEN tipe_sim = 'SIM A' THEN 1 ELSE 0 END) AS sim_a,
      SUM(CASE WHEN tipe_sim = 'SIM C' THEN 1 ELSE 0 END) AS sim_c
    FROM pendaftar
  `);
  return rows[0] || { total: 0, buat_baru: 0, perpanjang: 0, sim_a: 0, sim_c: 0 };
}

module.exports = {
  initDb,
  createPendaftar,
  listPendaftar,
  deletePendaftar,
  resetPendaftar,
  getStats,
};
