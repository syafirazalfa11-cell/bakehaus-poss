/* =====================================================================
   BAKEHAUS POS — SERVER (bagian "Sistem")
   Penghubung antara tampilan kasir (browser) dan database PostgreSQL.

     Browser (UI)  ──HTTP/JSON──▶  server.js (Node.js)  ──SQL──▶  PostgreSQL (DB)
                   ◀──────────────                      ◀────────

   Semua aturan bisnis (nomor struk, potong stok, promo, cek pembayaran)
   tetap dijalankan oleh trigger & procedure di database. Server ini hanya
   meneruskan permintaan dan mengirim balik hasilnya.

   Jalankan:  npm install   lalu   npm start   → buka http://localhost:3000
   ===================================================================== */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

/* ---------- 1. Koneksi database (isi di config.json) ---------- */
// Mode ONLINE (Render): alamat database dari environment variable DATABASE_URL (Neon).
// Mode LAPTOP: dari config.json (salinan config.example.json).
const CONFIG_FILE = path.join(__dirname, 'config.json');
const ONLINE = !!process.env.DATABASE_URL;
if (!ONLINE && !fs.existsSync(CONFIG_FILE)) {
  console.error('\n[!] File config.json belum ada. Salin config.example.json menjadi config.json, lalu isi password PostgreSQL kamu.\n');
  process.exit(1);
}
const cfg = ONLINE ? {} : JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
const PORT = process.env.PORT || cfg.port_aplikasi || 3000;
const PERANGKAT_ID = Number(process.env.PERANGKAT_ID || cfg.perangkat_id || 1);   // = POS 1

const pool = ONLINE
  ? new Pool({ connectionString: process.env.DATABASE_URL, max: 5 })     // Neon: koneksi terenkripsi (sslmode=require)
  : new Pool({
      host: cfg.host || 'localhost',
      port: cfg.port || 5432,
      user: cfg.user || 'postgres',
      password: cfg.password,
      database: cfg.database || 'bakehaus'
    });
// Setiap koneksi baru memakai schema bakehaus & jam Indonesia (WIB)
pool.on('connect', (c) => { c.query("SET search_path TO bakehaus, public; SET TimeZone TO 'Asia/Jakarta'").catch(() => {}); });

/* ---------- Login di server ----------
   PIN dicek di database (md5), bukan di browser. Setelah login, browser mendapat token
   acak yang wajib dikirim di setiap perubahan data. Token hilang bila server restart. */
const sesi = new Map();   // token -> { staf_id, peran, nama, sampai }
function cekSesi(req) {
  const t = req.headers['x-token'];
  const s = t && sesi.get(t);
  if (!s || s.sampai < Date.now()) { if (t) sesi.delete(t); return null; }
  s.sampai = Date.now() + 12 * 3600 * 1000;   // aktif 12 jam sejak dipakai terakhir
  return s;
}

/* ---------- 2. Query data untuk aplikasi ---------- */
// Satu query mengambil semua data yang dibutuhkan layar kasir, dalam bentuk JSON.
const SQL_DATA = `
SELECT json_build_object(
  'outlet',   (SELECT json_build_object('nama', o.nama, 'lokasi', o.lokasi)
               FROM perangkat_pos pp JOIN outlet o USING (outlet_id) WHERE pp.perangkat_id = $1::smallint),
  'pos',      (SELECT json_build_object('id', perangkat_id, 'no', nomor_pos, 'nama', nama, 'terakhir', nomor_struk_terakhir)
               FROM perangkat_pos WHERE perangkat_id = $1::smallint),
  'kategori', (SELECT json_agg(json_build_object('id', kategori_id, 'nama', nama) ORDER BY urutan) FROM kategori),
  'produk',   (SELECT json_agg(json_build_object('id', produk_id, 'k', kategori_id, 'n', nama, 's', satuan_jual,
                                                 'a', is_andalan, 'ao', is_add_on, 'ket', keterangan) ORDER BY produk_id)
               FROM produk WHERE is_aktif),
  'varian',   (SELECT json_agg(json_build_object('id', varian_id, 'p', produk_id, 'n', nama_varian,
                                                 'h', harga_jual::float, 'r', rating_rekomendasi) ORDER BY varian_id)
               FROM varian WHERE is_aktif),
  'bahan',    (SELECT json_agg(json_build_object('id', bahan_id, 'n', nama, 's', satuan, 'stok', stok_saat_ini::float,
                                                 'min', stok_minimum::float, 'harga', harga_per_satuan::float) ORDER BY bahan_id)
               FROM bahan WHERE is_aktif),
  'resep',    (SELECT json_agg(json_build_array(varian_id, bahan_id, jumlah::float)) FROM resep),
  'staf',     (SELECT json_agg(json_build_object('id', staf_id, 'n', nama, 'peran', peran) ORDER BY staf_id)
               FROM staf WHERE is_aktif),
  'kanal',    (SELECT json_agg(json_build_object('id', kanal_id, 'n', nama, 'komisi', komisi_persen::float) ORDER BY kanal_id)
               FROM kanal_penjualan),
  'metode',   (SELECT json_agg(json_build_object('id', metode_id, 'n', nama, 'biaya', biaya_persen::float) ORDER BY metode_id)
               FROM metode_pembayaran WHERE is_aktif),
  'promo',    (SELECT COALESCE(json_agg(json_build_object('id', promo_id, 'n', nama, 'jenis', jenis, 'nilai', nilai::float,
                                                 'min', min_belanja::float, 'mulai', tanggal_mulai, 'selesai', tanggal_selesai)
                                 ORDER BY promo_id), '[]') FROM promo WHERE is_aktif),
  'katpeng',  (SELECT json_agg(json_build_object('id', kategori_pengeluaran_id, 'n', nama) ORDER BY kategori_pengeluaran_id)
               FROM kategori_pengeluaran),
  'pelanggan',(SELECT COALESCE(json_agg(json_build_object('id', pelanggan_id, 'n', nama, 'hp', no_hp) ORDER BY pelanggan_id), '[]')
               FROM pelanggan),
  'pesanan',  (SELECT COALESCE(json_agg(json_build_array(pesanan_id, kode_pesanan,
                                 to_char(waktu_pesan, 'YYYY-MM-DD"T"HH24:MI'), nomor_antrian, staf_id,
                                 COALESCE(nama_pemesan, (SELECT nama FROM pelanggan pl WHERE pl.pelanggan_id = p.pelanggan_id)),
                                 kanal_id, diskon_nominal::float, status, tanggal_ambil, pelanggan_id) ORDER BY pesanan_id), '[]')
               FROM pesanan p),
  'detail',   (SELECT COALESCE(json_agg(json_build_array(detail_id, pesanan_id, varian_id, induk_detail_id, jumlah,
                                 harga_satuan::float, hpp_satuan::float, catatan) ORDER BY detail_id), '[]')
               FROM detail_pesanan),
  'bayar',    (SELECT COALESCE(json_agg(json_build_array(pesanan_id, metode_id, jenis, jumlah::float,
                                 to_char(waktu_bayar, 'YYYY-MM-DD"T"HH24:MI'), staf_id) ORDER BY pembayaran_id), '[]')
               FROM pembayaran),
  'pengeluaran', (SELECT COALESCE(json_agg(json_build_array(tanggal, kategori_pengeluaran_id, deskripsi, jumlah::float)
                                 ORDER BY tanggal, pengeluaran_id), '[]') FROM pengeluaran)
) AS data`;

// Untuk tab "Database": bukti bahwa data benar-benar tersimpan di PostgreSQL.
const SQL_CEK = `
SELECT json_build_object(
  'server',  (SELECT json_build_object('db', current_database(), 'versi', split_part(version(), ' ', 2),
                                       'jam', to_char(now(), 'DD/MM/YY HH24:MI:SS'))),
  'pos',     (SELECT json_build_object('nama', nama, 'terakhir', nomor_struk_terakhir) FROM perangkat_pos WHERE perangkat_id = $1::smallint),
  'pesanan', (SELECT COALESCE(json_agg(x), '[]') FROM (
                SELECT kode_pesanan, nomor_antrian, nama_pemesan, kasir, total::float, status, status_bayar,
                       to_char(waktu_pesan, 'DD/MM HH24:MI') AS waktu
                FROM v_pesanan_nilai ORDER BY pesanan_id DESC LIMIT 6) x),
  'mutasi',  (SELECT COALESCE(json_agg(x), '[]') FROM (
                SELECT to_char(m.waktu, 'DD/MM HH24:MI') AS waktu, b.nama AS bahan, m.jenis, m.jumlah::float AS jumlah,
                       b.satuan, m.keterangan
                FROM mutasi_stok m JOIN bahan b USING (bahan_id) ORDER BY m.mutasi_id DESC LIMIT 8) x),
  'jumlah',  (SELECT json_build_object('pesanan', (SELECT COUNT(*) FROM pesanan),
                                       'detail', (SELECT COUNT(*) FROM detail_pesanan),
                                       'mutasi', (SELECT COUNT(*) FROM mutasi_stok)))
) AS data`;

/* ---------- 3. Daftar alamat API ---------- */
// Setiap alamat = satu perintah SQL. Nilai dari browser selalu dikirim sebagai
// parameter ($1, $2, ...) — bukan ditempel ke teks SQL — sehingga aman dari SQL injection.
const routes = {
  'POST /api/login': async (b) => {
    const r = await pool.query(
      'SELECT staf_id, nama, peran FROM staf WHERE staf_id = $1::smallint AND pin_hash = md5($2::text) AND is_aktif',
      [b.staf_id, String(b.pin || '')]);
    if (!r.rows.length) throw new Error('PIN salah');
    const token = crypto.randomBytes(24).toString('hex');
    sesi.set(token, { staf_id: r.rows[0].staf_id, peran: r.rows[0].peran, nama: r.rows[0].nama, sampai: Date.now() + 12 * 3600 * 1000 });
    return { token };
  },

  'GET /api/data': async () => (await pool.query(SQL_DATA, [PERANGKAT_ID])).rows[0].data,

  'GET /api/cek':  async () => (await pool.query(SQL_CEK, [PERANGKAT_ID])).rows[0].data,

  // Pesanan baru (online atau kiriman offline) → satu procedure, satu transaksi
  'POST /api/pesanan': async (b) => {
    b.perangkat_id = PERANGKAT_ID;
    const r = await pool.query('CALL sp_simpan_pesanan($1::jsonb, NULL)', [JSON.stringify(b)]);
    return { pesanan_id: Number(r.rows[0].p_pesanan_id) };
  },

  // Tandai pesanan selesai / diproses lagi
  'POST /api/pesanan/status': async (b) => {
    const r = await pool.query(
      `UPDATE pesanan SET status = $2::varchar WHERE pesanan_id = $1::bigint AND status <> 'BATAL' AND $2::varchar IN ('DIPROSES', 'SELESAI')
       RETURNING kode_pesanan`, [b.pesanan_id, b.status]);
    if (!r.rows.length) throw new Error('Pesanan tidak ditemukan atau sudah batal');
    return { ok: true };
  },

  // Batalkan pesanan → trigger mengembalikan stok
  'POST /api/pesanan/batal': async (b) => {
    await pool.query('CALL sp_batal_pesanan($1::bigint, $2::text)', [b.pesanan_id, b.alasan || 'tanpa alasan']);
    return { ok: true };
  },

  // Pembayaran / pelunasan → trigger mengecek tidak lebih bayar
  'POST /api/pembayaran': async (b) => {
    await pool.query(
      `INSERT INTO pembayaran (pesanan_id, metode_id, jenis, jumlah, staf_id) VALUES ($1::bigint, $2::smallint, $3::varchar, $4::numeric, $5::smallint)`,
      [b.pesanan_id, b.metode_id, b.jenis, b.jumlah, b.staf_id]);
    return { ok: true };
  },

  // Belanja bahan → trigger menambah stok & memperbarui harga beli
  'POST /api/pembelian': async (b) => {
    await pool.query(
      `WITH p AS (INSERT INTO pembelian (tanggal, staf_id, catatan)
                  VALUES ((now() AT TIME ZONE 'Asia/Jakarta')::date, $1::smallint, 'Dicatat dari aplikasi kasir')
                  RETURNING pembelian_id)
       INSERT INTO detail_pembelian (pembelian_id, bahan_id, jumlah, harga_satuan)
       SELECT p.pembelian_id, $2::int, $3::numeric, COALESCE($4::numeric, (SELECT harga_per_satuan FROM bahan WHERE bahan_id = $2::int))
       FROM p`,
      [b.staf_id, b.bahan_id, b.jumlah, b.harga_satuan == null ? null : b.harga_satuan]);
    return { ok: true };
  },

  // Stok opname → procedure mencatat selisih
  'POST /api/opname': async (b) => {
    await pool.query('CALL sp_stok_opname($1::int, $2::numeric, $3::smallint, NULL)', [b.bahan_id, b.stok_fisik, b.staf_id]);
    return { ok: true };
  },

  // Pengeluaran operasional
  'POST /api/pengeluaran': async (b) => {
    await pool.query(
      `INSERT INTO pengeluaran (tanggal, kategori_pengeluaran_id, deskripsi, jumlah, staf_id) VALUES ($1::date, $2::smallint, $3::varchar, $4::numeric, $5::smallint)`,
      [b.tanggal, b.kategori_id, b.deskripsi, b.jumlah, b.staf_id]);
    return { ok: true };
  },

  // Tutup toko → procedure menyimpan rekap harian
  'POST /api/tutup-toko': async (b) => {
    await pool.query('CALL sp_tutup_toko($1::date, $2::smallint)', [b.tanggal, b.staf_id]);
    const r = await pool.query('SELECT laba_bersih::float AS laba, omset_bersih::float AS omset FROM rekap_harian WHERE tanggal = $1::date', [b.tanggal]);
    return r.rows[0] || {};
  }
};

/* ---------- 4. Server HTTP ---------- */
const HTML_FILE = path.join(__dirname, 'public', 'index.html');

function kirim(res, status, body, type) {
  res.writeHead(status, { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function bacaBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(new Error('JSON tidak valid')); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  try {
    if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
      // Halaman kasir dikirim bersama data terbaru dari database
      const data = await routes['GET /api/data']();
      const html = fs.readFileSync(HTML_FILE, 'utf8')
        .replace('/*SEED*/null', JSON.stringify(data).replace(/</g, '\\u003c'))
        .replace('/*API*/false', 'true');
      return kirim(res, 200, html, 'text/html; charset=utf-8');
    }
    if (url === '/favicon.ico') { res.writeHead(204); return res.end(); }
    const handler = routes[req.method + ' ' + url];
    if (!handler) return kirim(res, 404, { error: 'Alamat tidak ditemukan: ' + req.method + ' ' + url });
    const body = req.method === 'POST' ? await bacaBody(req) : {};
    if (req.method === 'POST' && url !== '/api/login') {
      const s = cekSesi(req);
      if (!s) return kirim(res, 401, { error: 'Sesi habis, silakan login ulang' });
      body.staf_id = Number(s.staf_id);   // pencatat selalu staf yang sedang login
    }
    const hasil = await handler(body);
    console.log(new Date().toLocaleTimeString('id-ID'), req.method, url, 'OK');
    kirim(res, 200, hasil);
  } catch (e) {
    // Pesan dari RAISE EXCEPTION di trigger/procedure diteruskan apa adanya ke layar kasir
    console.log(new Date().toLocaleTimeString('id-ID'), req.method, url, 'DITOLAK:', e.message);
    kirim(res, 400, { error: e.message });
  }
});

// Database online masih kosong? Jalankan sql/bakehaus_db.sql sekali secara otomatis
// (sama dengan membuka file itu di pgAdmin lalu menekan F5).
async function siapkanDatabase() {
  const r = await pool.query("SELECT to_regclass('bakehaus.varian') AS ada");
  if (r.rows[0].ada) return;
  const file = path.join(__dirname, 'sql', 'bakehaus_db.sql');
  if (!fs.existsSync(file)) throw new Error('Database kosong dan file sql/bakehaus_db.sql tidak ditemukan');
  console.log('Database masih kosong: menjalankan sql/bakehaus_db.sql ...');
  await pool.query(fs.readFileSync(file, 'utf8'));
  console.log('Database siap.');
}

siapkanDatabase()
  .then(() => pool.query('SELECT current_database() AS db, (SELECT COUNT(*) FROM bakehaus.varian) AS menu'))
  .then((r) => {
    server.listen(PORT, () => {
      console.log('====================================================');
      console.log(' Bakehaus POS tersambung ke database "' + r.rows[0].db + '" (' + r.rows[0].menu + ' varian menu)');
      console.log(' Buka di browser:  http://localhost:' + PORT);
      console.log(' Hentikan server:  tekan Ctrl + C');
      console.log('====================================================');
    });
  })
  .catch((e) => {
    console.error('\n[!] Gagal tersambung ke PostgreSQL: ' + e.message);
    console.error('    Cek: pgAdmin/PostgreSQL menyala? password di config.json benar?');
    console.error('    sudah membuat database "' + (cfg.database || 'bakehaus') + '" dan menjalankan bakehaus_db.sql di sana?\n');
    process.exit(1);
  });
