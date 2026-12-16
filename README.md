# Bakehaus POS — versi online

Aplikasi kasir Bakehaus (UI + server Node.js) yang tersambung ke PostgreSQL.

- **Online (Render + Neon):** isi environment variable `DATABASE_URL` di Render dengan connection string Neon. Build command `npm install`, start command `npm start`.
- **Laptop:** salin `config.example.json` menjadi `config.json`, isi password, lalu `npm install` dan `npm start`, buka http://localhost:3000.
- Database kosong otomatis diisi dari `sql/bakehaus_db.sql` saat server pertama kali jalan.
- Login staf dicek di server (PIN di database disimpan sebagai md5). Ganti PIN:
  `UPDATE bakehaus.staf SET pin_hash = md5('PIN_BARU') WHERE nama = 'Papa';`
