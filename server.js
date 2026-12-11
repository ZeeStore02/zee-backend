const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const admin = require('firebase-admin');
const app = express();

// ==================== KONFIGURASI (ENVIRONMENT VARIABLE DI VERCEL) ====================
// FIREBASE_SERVICE_ACCOUNT  : isi file JSON service account (satu baris penuh)
// SAWERIA_WEBHOOK_SECRET    : kode acak panjang, dipakai di URL webhook Saweria
// ALLOWED_ORIGINS           : (opsional) domain situs, pisahkan koma. Contoh: https://situs1.com,https://situs2.com
const FIREBASE_DB_URL = process.env.FIREBASE_DB_URL || "https://keypengguna-default-rtdb.asia-southeast1.firebasedatabase.app";
const WEBHOOK_SECRET = process.env.SAWERIA_WEBHOOK_SECRET || "";

if (!admin.apps.length) {
    let serviceAccount;
    try {
        serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "{}");
        if (serviceAccount.private_key) {
            serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, '\n');
        }
    } catch (e) {
        console.error("FIREBASE_SERVICE_ACCOUNT tidak valid:", e.message);
    }
    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: FIREBASE_DB_URL
    });
}
const db = admin.database();

// ==================== MIDDLEWARE ====================
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "").split(',').map(s => s.trim()).filter(Boolean);
app.use(cors(allowedOrigins.length ? { origin: allowedOrigins } : undefined));

// LIMIT 5MB AGAR BISA TERIMA FOTO BASE64 DARI FRONTEND
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ limit: '5mb', extended: true }));

// Rate limit sederhana per IP (in-memory, cukup untuk menahan spam ringan)
const hits = new Map();
function rateLimit(maxPerMinute) {
    return (req, res, next) => {
        const ip = (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();
        const key = ip + '|' + req.path;
        const now = Date.now();
        const arr = (hits.get(key) || []).filter(t => now - t < 60000);
        arr.push(now);
        hits.set(key, arr);
        if (hits.size > 5000) hits.clear();
        if (arr.length > maxPerMinute) {
            return res.status(429).json({ success: false, message: "Terlalu banyak permintaan, coba lagi nanti." });
        }
        next();
    };
}

// ==================== HELPER ====================
function sanitizeKey(str) {
    return String(str).trim().toLowerCase().replace(/[.#$\[\]\/]/g, '_');
}
// ID aman untuk dipakai sebagai key Firebase (token / deviceId)
function cleanId(str) {
    const s = String(str || '').trim();
    return /^[A-Za-z0-9_\-]{1,100}$/.test(s) ? s : '';
}
const ref = (path) => db.ref(path);
const dbGet = async (path) => (await ref(path).once('value')).val();
const dbPut = (path, data) => ref(path).set(data);
const dbPatch = (path, data) => ref(path).update(data);

function todayWIB() {
    return new Date(Date.now() + 7 * 3600 * 1000).toISOString().split('T')[0];
}
function safeEqual(a, b) {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
}

app.get('/', (req, res) => res.send("Server ZEE STORE Active"));

// ==================== WEBHOOK SAWERIA (Menerima pembayaran) ====================
// URL di dashboard Saweria: https://DOMAIN-ANDA/api/saweria-webhook/<SAWERIA_WEBHOOK_SECRET>
app.post('/api/saweria-webhook/:secret', async (req, res) => {
    if (!WEBHOOK_SECRET || !safeEqual(req.params.secret, WEBHOOK_SECRET)) {
        return res.status(404).json({ status: "not_found" });
    }
    try {
        const { amount_raw, donator_name } = req.body;
        const nominal = parseInt(amount_raw);

        // Minimal pembayaran 15.000 untuk 30 hari
        if (nominal >= 15000 && donator_name) {
            const totalHari = Math.floor(nominal / 15000) * 30;
            const expDate = new Date();
            expDate.setDate(expDate.getDate() + totalHari);

            const tokenName = "ZEE_P" + crypto.randomBytes(4).toString('hex').substring(0, 5).toUpperCase();
            const cleanName = sanitizeKey(donator_name);
            const expiredDateStr = expDate.toISOString().split('T')[0];

            // Cek apakah nama sudah pernah terdaftar sebelumnya (Deteksi Nama Doble)
            const existing = await dbGet(`buyers/${cleanName}`);
            let isDuplicate = false;
            if (existing && existing.token) {
                isDuplicate = true;
                console.log(`[PERINGATAN] Pembayaran dengan nama ganda/doble terdeteksi: ${donator_name}`);
            }

            // Simpan Data Pembeli
            await dbPut(`buyers/${cleanName}`, {
                token: tokenName,
                status: "premium",
                expired: expiredDateStr,
                isDuplicate: isDuplicate
            });

            await dbPut(`tokens/${tokenName}`, {
                status: "premium",
                expired: expiredDateStr
            });
        }
        return res.status(200).json({ status: "success" });
    } catch (error) {
        console.error("Webhook Error:", error.message);
        return res.status(500).json({ status: "error" });
    }
});

// ==================== VERIFIKASI TOKEN UNTUK SCRIPT GG (BARU) ====================
// Dipakai script Lua. Selalu balas HTTP 200 untuk hasil logis (sukses/ditolak);
// HTTP 5xx hanya untuk error server, supaya script bisa jatuh ke mode offline.
app.post('/api/verify-token', rateLimit(30), async (req, res) => {
    const token = cleanId(req.body.token);
    const deviceId = cleanId(req.body.deviceId);
    if (!token || !deviceId) return res.json({ success: false, reason: "bad_request" });

    try {
        const t = await dbGet(`tokens/${token}`);
        if (!t || typeof t !== 'object') return res.json({ success: false, reason: "not_found" });

        const status = t.status;
        if (status !== "premium" && status !== "free") {
            return res.json({ success: false, reason: "invalid_status" });
        }

        const expired = t.expired || null;
        if (expired && todayWIB() > expired) {
            return res.json({ success: false, reason: "expired", expired });
        }

        // Batas perangkat
        let maxDevice = parseInt(t.maxDevice !== undefined ? t.maxDevice : t.device);
        if (!maxDevice || maxDevice < 1) {
            maxDevice = 1;
            await dbPatch(`tokens/${token}`, { maxDevice: 1 });
        }
        const devices = (t.devices && typeof t.devices === 'object') ? t.devices : {};
        const ids = Object.keys(devices).filter(k => devices[k] === true);
        const isRegistered = ids.includes(deviceId);

        if (!isRegistered && ids.length >= maxDevice) {
            return res.json({ success: false, reason: "device_limit", count: ids.length, max: maxDevice });
        }

        // Jeda 30 hari khusus token Free
        let writeFreeRecord = false;
        if (status === "free") {
            const dev = await dbGet(`devices/${deviceId}`);
            if (dev && dev.lastFreeClaim) {
                const m = String(dev.lastFreeClaim).match(/^(\d+)-(\d+)-(\d+)$/);
                if (m && dev.lastToken !== token) {
                    const tKlaim = Date.UTC(+m[1], +m[2] - 1, +m[3]);
                    const selisih = Math.floor((Date.now() - tKlaim) / 86400000);
                    if (selisih < 30) {
                        return res.json({
                            success: false, reason: "free_cooldown",
                            days: 30 - selisih, date: dev.lastFreeClaim
                        });
                    }
                }
            } else {
                writeFreeRecord = true;
            }
        }

        // Semua cek lolos: daftarkan perangkat
        if (!isRegistered) await dbPatch(`tokens/${token}/devices`, { [deviceId]: true });
        if (writeFreeRecord) {
            await dbPatch(`devices/${deviceId}`, { lastFreeClaim: todayWIB(), lastToken: token });
        }

        return res.json({ success: true, status, expired: expired || "2099-12-31" });
    } catch (err) {
        console.error("verify-token error:", err.message);
        return res.status(500).json({ success: false, reason: "server_error" });
    }
});

// ==================== ENDPOINT CEK TOKEN OTOMATIS (DENGAN PERINGATAN NAMA DOBLE) ====================
app.post('/api/check-token', rateLimit(20), async (req, res) => {
    const { buyerName, deviceId } = req.body;

    if (!buyerName) return res.status(400).json({ success: false, message: "Masukkan nama pembeli!" });
    if (!deviceId) return res.status(400).json({ success: false, message: "Device ID tidak terdeteksi!" });

    try {
        const cleanName = sanitizeKey(buyerName);
        const buyerData = await dbGet(`buyers/${cleanName}`);

        if (!buyerData || !buyerData.token) {
            return res.status(404).json({
                success: false,
                message: "Token belum ditemukan. Pastikan pembayaran Saweria sudah lunas dan nama sesuai!"
            });
        }

        let warningMessage = null;
        if (buyerData.isDuplicate) {
            warningMessage = "⚠️ Peringatan: Nama pembeli ini terdeteksi sama/doble dengan transaksi sebelumnya.";
        }

        // Jika Token Belum Terikat ke Device ID Mana Pun
        if (!buyerData.deviceId) {
            await dbPatch(`buyers/${cleanName}`, { deviceId: String(deviceId) });
            return res.json({ success: true, token: buyerData.token, expired: buyerData.expired, warning: warningMessage });
        }

        // Jika Sudah Terikat, Cocokkan Device ID
        if (buyerData.deviceId === deviceId) {
            return res.json({ success: true, token: buyerData.token, expired: buyerData.expired, warning: warningMessage });
        }
        return res.status(403).json({
            success: false,
            message: "Akses Ditolak! Nama pembeli ini sudah terikat pada perangkat lain."
        });
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal terhubung ke database." });
    }
});

// ==================== ENDPOINT KLAIM FREE ====================
app.post('/api/claim-free', rateLimit(10), async (req, res) => {
    const { deviceId } = req.body;
    if (!deviceId) return res.status(400).json({ success: false, message: "Device ID tidak ditemukan!" });

    try {
        const cleanDeviceId = sanitizeKey(deviceId);
        const claim = await dbGet(`free_claims/${cleanDeviceId}`);
        const now = new Date();

        if (claim && claim.last_claimed) {
            const lastClaimedDate = new Date(claim.last_claimed);
            const diffDays = Math.floor((now - lastClaimedDate) / (1000 * 60 * 60 * 24));

            if (diffDays < 30) {
                let savedTokenName = claim.token;
                let savedExpired = claim.expired;

                if (!savedTokenName) {
                    savedTokenName = "ZEE_FREE_" + crypto.randomBytes(4).toString('hex').substring(0, 5).toUpperCase();
                    const expDate = new Date(lastClaimedDate);
                    expDate.setDate(expDate.getDate() + 12);
                    savedExpired = expDate.toISOString().split('T')[0];

                    await dbPut(`tokens/${savedTokenName}`, { status: "free", expired: savedExpired });
                    await dbPatch(`free_claims/${cleanDeviceId}`, { token: savedTokenName, expired: savedExpired });
                }

                return res.json({
                    success: true,
                    isAlreadyClaimed: true,
                    token: savedTokenName,
                    expired: savedExpired,
                    message: `Sudah klaim! Tunggu ${30 - diffDays} hari lagi untuk klaim berikutnya.`
                });
            }
        }

        const expDate = new Date();
        expDate.setDate(expDate.getDate() + 12);
        const expiredFormatted = expDate.toISOString().split('T')[0];
        const tokenFreeName = "ZEE_FREE_" + crypto.randomBytes(4).toString('hex').substring(0, 5).toUpperCase();

        await dbPut(`tokens/${tokenFreeName}`, { status: "free", expired: expiredFormatted });
        await dbPut(`free_claims/${cleanDeviceId}`, {
            last_claimed: now.toISOString(),
            token: tokenFreeName,
            expired: expiredFormatted
        });

        return res.json({
            success: true,
            isAlreadyClaimed: false,
            token: tokenFreeName,
            expired: expiredFormatted
        });
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal memproses klaim." });
    }
});

// ==================== ENDPOINT AMBIL SEMUA KOMENTAR MEMBER ====================
app.get('/api/get-chats', async (req, res) => {
    try {
        const data = await dbGet('chats');
        if (data) {
            const chatArray = Object.values(data);
            const recentChats = chatArray.slice(-20);
            return res.json({ success: true, chats: recentChats });
        }
        return res.json({ success: true, chats: [] });
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal mengambil pesan." });
    }
});

// ==================== ENDPOINT KIRIM KOMENTAR MEMBER ====================
app.post('/api/send-chat', rateLimit(10), async (req, res) => {
    const { name, message, image } = req.body;

    if (!name || (!message && !image)) {
        return res.status(400).json({ success: false, message: "Lengkapi nama dan pesan/foto!" });
    }
    if (image && (typeof image !== 'string' || !image.startsWith('data:image/') || image.length > 1500000)) {
        return res.status(400).json({ success: false, message: "Format/ukuran foto tidak valid!" });
    }

    try {
        const now = new Date();
        const dateFormatted = now.toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short' });
        const timeFormatted = now.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false });

        const payload = {
            name: String(name).substring(0, 20),
            message: message ? String(message).substring(0, 150) : "",
            time: `${dateFormatted}, ${timeFormatted}`
        };
        if (image) payload.image = image;

        await dbPut(`chats/${Date.now()}`, payload);
        return res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal menyimpan pesan." });
    }
});

if (require.main === module) {
    const PORT = process.env.PORT || 3000;
    app.listen(PORT, () => console.log(`Server berjalan di port ${PORT}`));
}

module.exports = app;
