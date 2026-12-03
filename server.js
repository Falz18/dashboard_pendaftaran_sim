const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');
const ExcelJS = require('exceljs');
const {
  createPendaftar,
  listPendaftar,
  deletePendaftar,
  resetPendaftar,
  getStats,
} = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

const ADMIN_USER = process.env.ADMIN_USER || 'dpras';
const ADMIN_PASS = process.env.ADMIN_PASS || 'biawak69';
const SESSION_SECRET =
  process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_COOKIE = 'sim_admin_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

if (process.env.VERCEL && !process.env.SESSION_SECRET) {
  console.warn('WARNING: SESSION_SECRET belum diset di Environment Variables Vercel.');
}

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const VALID_LAYANAN = new Set(['Buat Baru', 'Perpanjang']);
const VALID_SIM = new Set(['SIM A', 'SIM C']);

function parseCookies(cookieHeader = '') {
  const cookies = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

function signSession(username) {
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ u: username, exp })).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifySession(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.exp || Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function getAuthenticatedAdmin(req) {
  const cookies = parseCookies(req.headers.cookie);
  return verifySession(cookies[SESSION_COOKIE]);
}

function isHttpsRequest(req) {
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}

function requireAdminPage(req, res, next) {
  if (!getAuthenticatedAdmin(req)) {
    return res.redirect('/login');
  }
  return next();
}

function requireAdminApi(req, res, next) {
  if (!getAuthenticatedAdmin(req)) {
    return res.status(401).json({ message: 'Silakan login terlebih dahulu.' });
  }
  return next();
}

function formatTanggal(isoString) {
  const date = new Date(isoString);
  return new Intl.DateTimeFormat('id-ID', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Jakarta',
  }).format(date);
}

function validatePayload(body) {
  const errors = [];
  const jenis_layanan = String(body.jenis_layanan || '').trim();
  const tipe_sim = String(body.tipe_sim || '').trim();
  const nama = String(body.nama || '').trim();
  const no_telp = String(body.no_telp || '').trim();
  const ruangan = String(body.ruangan || '').trim();

  if (!VALID_LAYANAN.has(jenis_layanan)) {
    errors.push('Jenis layanan harus dipilih (Buat Baru atau Perpanjang).');
  }
  if (!VALID_SIM.has(tipe_sim)) {
    errors.push('Tipe SIM harus dipilih (SIM A atau SIM C).');
  }
  if (nama.length < 2) {
    errors.push('Nama lengkap minimal 2 karakter.');
  }
  const cleanPhone = no_telp.replace(/[\s\-()]/g, '');
  if (!/^\+?\d{8,15}$/.test(cleanPhone)) {
    errors.push('Nomor telepon harus berupa 8–15 digit angka.');
  }

  return {
    errors,
    data: {
      jenis_layanan,
      tipe_sim,
      nama,
      no_telp: cleanPhone,
      ruangan,
    },
  };
}

// Auth routes
app.get('/login', (req, res) => {
  if (getAuthenticatedAdmin(req)) {
    return res.redirect('/admin');
  }
  return res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/api/login', (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');

  if (username !== ADMIN_USER || password !== ADMIN_PASS) {
    return res.status(401).json({ message: 'Username atau password salah.' });
  }

  const token = signSession(username);
  const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax${secureFlag}; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  );
  return res.json({ message: 'Login berhasil.' });
});

app.post('/api/logout', (req, res) => {
  const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax${secureFlag}; Max-Age=0`
  );
  return res.json({ message: 'Logout berhasil.' });
});

// Protected admin page (served from views/ so static middleware cannot bypass auth)
app.get('/admin', requireAdminPage, (_req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'admin.html'));
});

// Public registration endpoint
app.post('/api/pendaftar', async (req, res) => {
  const { errors, data } = validatePayload(req.body || {});
  if (errors.length > 0) {
    return res.status(400).json({ message: errors[0], errors });
  }

  try {
    const created = await createPendaftar(data);
    return res.status(201).json({
      message: 'Pendaftaran berhasil disimpan.',
      data: created,
    });
  } catch (err) {
    console.error('Error creating pendaftar:', err);
    return res.status(500).json({ message: 'Terjadi kesalahan pada server.' });
  }
});

// Protected admin API endpoints
app.get('/api/pendaftar', requireAdminApi, async (req, res) => {
  try {
    const { search = '', jenis_layanan = '', tipe_sim = '' } = req.query;
    const rows = await listPendaftar({ search, jenis_layanan, tipe_sim });
    const stats = await getStats();
    return res.json({ data: rows, stats });
  } catch (err) {
    console.error('Error listing pendaftar:', err);
    return res.status(500).json({ message: 'Gagal memuat data pendaftar.' });
  }
});

app.delete('/api/pendaftar', requireAdminApi, async (_req, res) => {
  try {
    await resetPendaftar();
    return res.json({ message: 'Semua data pendaftar berhasil dikosongkan.' });
  } catch (err) {
    console.error('Error resetting pendaftar:', err);
    return res.status(500).json({ message: 'Gagal mengosongkan data.' });
  }
});

app.delete('/api/pendaftar/:id', requireAdminApi, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ message: 'ID tidak valid.' });
  }

  try {
    const deleted = await deletePendaftar(id);
    if (!deleted) {
      return res.status(404).json({ message: 'Data pendaftar tidak ditemukan.' });
    }
    return res.json({ message: 'Data pendaftar berhasil dihapus.' });
  } catch (err) {
    console.error('Error deleting pendaftar:', err);
    return res.status(500).json({ message: 'Gagal menghapus data.' });
  }
});

app.get('/api/pendaftar/export/excel', requireAdminApi, async (req, res) => {
  try {
    const { search = '', jenis_layanan = '', tipe_sim = '' } = req.query;
    const rows = await listPendaftar({ search, jenis_layanan, tipe_sim });

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Dashboard Pendaftaran SIM';
    workbook.created = new Date();

    const sheet = workbook.addWorksheet('Data Pendaftar SIM');

    sheet.columns = [
      { header: 'No', key: 'no', width: 6 },
      { header: 'Kode Pendaftaran', key: 'kode_pendaftaran', width: 20 },
      { header: 'Tanggal Daftar', key: 'tanggal_daftar', width: 22 },
      { header: 'Nama Lengkap', key: 'nama', width: 28 },
      { header: 'Nama Ruangan', key: 'ruangan', width: 22 },
      { header: 'Nomor Telepon', key: 'no_telp', width: 18 },
      { header: 'Jenis Layanan', key: 'jenis_layanan', width: 16 },
      { header: 'Tipe SIM', key: 'tipe_sim', width: 12 },
    ];

    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0F294A' },
    };
    headerRow.alignment = { vertical: 'middle', horizontal: 'center' };
    headerRow.height = 24;

    rows.forEach((row, index) => {
      const addedRow = sheet.addRow({
        no: index + 1,
        kode_pendaftaran: row.kode_pendaftaran,
        tanggal_daftar: formatTanggal(row.created_at),
        nama: row.nama,
        ruangan: row.ruangan || '-',
        no_telp: String(row.no_telp),
        jenis_layanan: row.jenis_layanan,
        tipe_sim: row.tipe_sim,
      });

      addedRow.getCell('no_telp').numFmt = '@';
      addedRow.getCell('no').alignment = { horizontal: 'center' };
      addedRow.getCell('tipe_sim').alignment = { horizontal: 'center' };
      addedRow.getCell('jenis_layanan').alignment = { horizontal: 'center' };
    });

    const today = new Date().toISOString().slice(0, 10);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="data-pendaftar-sim-${today}.xlsx"`
    );

    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('Error exporting Excel:', err);
    return res.status(500).json({ message: 'Gagal membuat file Excel.' });
  }
});

app.get('/api/pendaftar/export/csv', requireAdminApi, async (req, res) => {
  try {
    const { search = '', jenis_layanan = '', tipe_sim = '' } = req.query;
    const rows = await listPendaftar({ search, jenis_layanan, tipe_sim });

    const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
    const headers = [
      'No',
      'Kode Pendaftaran',
      'Tanggal Daftar',
      'Nama Lengkap',
      'Nama Ruangan',
      'Nomor Telepon',
      'Jenis Layanan',
      'Tipe SIM',
    ];

    const lines = [headers.map(escapeCsv).join(',')];
    rows.forEach((row, idx) => {
      lines.push(
        [
          idx + 1,
          row.kode_pendaftaran,
          formatTanggal(row.created_at),
          row.nama,
          row.ruangan || '-',
          `'${row.no_telp}`,
          row.jenis_layanan,
          row.tipe_sim,
        ]
          .map(escapeCsv)
          .join(',')
      );
    });

    const today = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="data-pendaftar-sim-${today}.csv"`
    );
    res.send(`\uFEFF${lines.join('\r\n')}`);
  } catch (err) {
    console.error('Error exporting CSV:', err);
    return res.status(500).json({ message: 'Gagal membuat file CSV.' });
  }
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server berjalan di http://localhost:${PORT}`);
    console.log(`Halaman Pendaftaran : http://localhost:${PORT}/`);
    console.log(`Login Admin         : http://localhost:${PORT}/login`);
  });
}

module.exports = app;
