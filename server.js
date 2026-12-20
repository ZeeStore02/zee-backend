const express = require('express');
const axios = require('axios');
const cors = require('cors');
const app = express();

app.use(cors());

// LIMIT 5MB AGAR BISA TERIMA FOTO BASE64 DARI FRONTEND
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ limit: '5mb', extended: true }));

const FIREBASE_URL = "https://keypengguna-default-rtdb.asia-southeast1.firebasedatabase.app";

function sanitizeKey(str) {
    return str.trim().toLowerCase().replace(/[.#$\[\]\/]/g, '_');
}

function sanitizeFirebaseKey(str) {
    return str.trim().replace(/[.#$\[\]\/]/g, '_');
}

// Ambil tanggal YYYY-MM-DD sesuai WIB (Asia/Jakarta) + offset hari
function getJakartaDateStr(addDays = 0) {
    const now = new Date();
    const wib = new Date(now.getTime() + 7 * 60 * 60 * 1000);
    wib.setUTCDate(wib.getUTCDate() + addDays);
    return wib.toISOString().split('T')[0];
}

// Kompatibel untuk format lama (nested push-key "-P...") & format baru (flat)
function parseMaxDevice(tokenData) {
    if (tokenData && tokenData.maxDevice) return Number(tokenData.maxDevice) || 1;
    if (tokenData && typeof tokenData === 'object') {
        for (const [k, v] of Object.entries(tokenData)) {
            if (k.startsWith('-') && v && typeof v === 'object' && v.maxDevice) {
                return Number(v.maxDevice) || 1;
            }
        }
    }
    return 1;
}

function parseRegisteredDevices(tokenData) {
    const list = new Set();
    const devices = tokenData && tokenData.devices;
    if (devices && typeof devices === 'object') {
        for (const [k, v] of Object.entries(devices)) {
            if (v === true) {
                list.add(k);
            } else if (v && typeof v === 'object') {
                for (const [devId, flag] of Object.entries(v)) {
                    if (flag === true) list.add(devId);
                }
            }
        }
    }
    return Array.from(list);
}

function parseLastFreeClaim(devData) {
    if (!devData || typeof devData !== 'object') return null;
    if (devData.lastFreeClaim) {
        return { lastFreeClaim: devData.lastFreeClaim, lastToken: devData.lastToken || "" };
    }
    let latest = null;
    for (const [k, v] of Object.entries(devData)) {
        if (k.startsWith('-') && v && typeof v === 'object' && v.lastFreeClaim) {
            if (!latest || v.lastFreeClaim > latest.lastFreeClaim) {
                latest = { lastFreeClaim: v.lastFreeClaim, lastToken: v.lastToken || "" };
            }
        }
    }
    return latest;
}

app.get('/', (req, res) => res.send("Server ZEE STORE Active"));

// WEBHOOK SAWERIA (Menerima pembayaran)
app.post('/api/saweria-webhook', async (req, res) => {
    try {
        const { amount_raw, donator_name } = req.body;
        const nominal = parseInt(amount_raw);

        // Minimal pembayaran 15.000 untuk 30 hari
        // Expired baru dihitung saat token pertama kali dipakai di GameGuardian
        if (nominal >= 15000 && donator_name) {
            const totalHari = Math.floor(nominal / 15000) * 30;
            const tokenName = "ZEE_P" + Math.random().toString(36).substring(2, 7).toUpperCase();
            const cleanName = sanitizeKey(donator_name);
            const createdAt = getJakartaDateStr(0);

            // Cek apakah nama sudah pernah terdaftar sebelumnya (Deteksi Nama Doble)
            const checkExisting = await axios.get(`${FIREBASE_URL}/buyers/${cleanName}.json`);
            const isDuplicate = !!(checkExisting.data && checkExisting.data.token);
            if (isDuplicate) {
                console.log(`[PERINGATAN] Pembayaran dengan nama ganda/doble terdeteksi: ${donator_name}`);
            }

            // Simpan Data Pembeli
            await axios.put(`${FIREBASE_URL}/buyers/${cleanName}.json`, {
                token: tokenName,
                status: "premium",
                durationDays: totalHari,
                activated: false,
                expired: "",
                createdAt: createdAt,
                isDuplicate: isDuplicate
            });

            await axios.put(`${FIREBASE_URL}/tokens/${tokenName}.json`, {
                status: "premium",
                durationDays: totalHari,
                activated: false,
                activatedAt: "",
                expired: "",
                createdAt: createdAt,
                maxDevice: 1
            });
        }
        return res.status(200).json({ status: "success" });
    } catch (error) {
        console.error("Webhook Error:", error.message);
        return res.status(500).json({ status: "error", message: error.message });
    }
});

// ENDPOINT CEK TOKEN OTOMATIS (DENGAN PERINGATAN NAMA DOBLE)
app.post('/api/check-token', async (req, res) => {
    const { buyerName, deviceId } = req.body;
    
    if (!buyerName) return res.status(400).json({ success: false, message: "Masukkan nama pembeli!" });
    if (!deviceId) return res.status(400).json({ success: false, message: "Device ID tidak terdeteksi!" });

    try {
        const cleanName = sanitizeKey(buyerName);
        const checkRes = await axios.get(`${FIREBASE_URL}/buyers/${cleanName}.json`);
        
        if (!checkRes.data || !checkRes.data.token) {
            return res.status(404).json({ 
                success: false, 
                message: "Token belum ditemukan. Pastikan pembayaran Saweria sudah lunas dan nama sesuai!" 
            });
        }

        const buyerData = checkRes.data;
        let warningMessage = null;

        // Berikan peringatan jika nama pembeli terdeteksi dobel di database
        if (buyerData.isDuplicate) {
            warningMessage = "⚠️ Peringatan: Nama pembeli ini terdeteksi sama/doble dengan transaksi sebelumnya.";
        }

        // Ambil status aktif/expired terbaru langsung dari node /tokens
        const tokenRes = await axios.get(`${FIREBASE_URL}/tokens/${buyerData.token}.json`);
        const tokenData = tokenRes.data || {};
        const liveExpired = tokenData.expired || buyerData.expired || "";
        const liveDuration = Number(tokenData.durationDays || buyerData.durationDays || 0);
        const isActivated = !!liveExpired;

        // Jika Token Belum Terikat ke Device ID Mana Pun
        if (!buyerData.deviceId) {
            await axios.patch(`${FIREBASE_URL}/buyers/${cleanName}.json`, {
                deviceId: deviceId
            });

            return res.json({
                success: true,
                token: buyerData.token,
                expired: liveExpired,
                activated: isActivated,
                durationDays: liveDuration,
                warning: warningMessage
            });
        }

        // Jika Sudah Terikat, Cocokkan Device ID
        if (buyerData.deviceId === deviceId) {
            return res.json({
                success: true,
                token: buyerData.token,
                expired: liveExpired,
                activated: isActivated,
                durationDays: liveDuration,
                warning: warningMessage
            });
        } else {
            return res.status(403).json({ 
                success: false, 
                message: "Akses Ditolak! Nama pembeli ini sudah terikat pada perangkat lain." 
            });
        }

    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal terhubung ke database." });
    }
});

// ENDPOINT KLAIM FREE
app.post('/api/claim-free', async (req, res) => {
    const { deviceId } = req.body;
    if (!deviceId) return res.status(400).json({ success: false, message: "Device ID tidak ditemukan!" });

    try {
        const cleanDeviceId = sanitizeKey(deviceId);
        const checkRes = await axios.get(`${FIREBASE_URL}/free_claims/${cleanDeviceId}.json`);
        const now = new Date();

        if (checkRes.data && checkRes.data.last_claimed) {
            const lastClaimedDate = new Date(checkRes.data.last_claimed);
            const diffDays = Math.floor((now - lastClaimedDate) / (1000 * 60 * 60 * 24));
            
            if (diffDays < 30) {
                let savedTokenName = checkRes.data.token;
                let savedExpired = checkRes.data.expired || "";
                let savedDuration = Number(checkRes.data.durationDays || 12);

                if (!savedTokenName) {
                    savedTokenName = "ZEE_FREE_" + Math.random().toString(36).substring(2, 7).toUpperCase();
                    await axios.put(`${FIREBASE_URL}/tokens/${savedTokenName}.json`, {
                        status: "free",
                        durationDays: 12,
                        activated: false,
                        activatedAt: "",
                        expired: "",
                        createdAt: getJakartaDateStr(0),
                        maxDevice: 1
                    });
                    await axios.patch(`${FIREBASE_URL}/free_claims/${cleanDeviceId}.json`, {
                        token: savedTokenName,
                        durationDays: 12,
                        expired: ""
                    });
                } else {
                    const tokenRes = await axios.get(`${FIREBASE_URL}/tokens/${savedTokenName}.json`);
                    if (tokenRes.data) {
                        savedExpired = tokenRes.data.expired || savedExpired;
                        savedDuration = Number(tokenRes.data.durationDays || savedDuration);
                    }
                }

                return res.json({
                    success: true,
                    isAlreadyClaimed: true,
                    token: savedTokenName,
                    expired: savedExpired,
                    activated: !!savedExpired,
                    durationDays: savedDuration,
                    message: `Sudah klaim! Tunggu ${30 - diffDays} hari lagi untuk klaim berikutnya.`
                });
            }
        }

        const tokenFreeName = "ZEE_FREE_" + Math.random().toString(36).substring(2, 7).toUpperCase();
        const createdAt = getJakartaDateStr(0);

        await axios.put(`${FIREBASE_URL}/tokens/${tokenFreeName}.json`, { 
            status: "free",
            durationDays: 12,
            activated: false,
            activatedAt: "",
            expired: "",
            createdAt: createdAt,
            maxDevice: 1
        });
        
        await axios.put(`${FIREBASE_URL}/free_claims/${cleanDeviceId}.json`, { 
            last_claimed: now.toISOString(),
            token: tokenFreeName,
            durationDays: 12,
            expired: ""
        });

        return res.json({ 
            success: true, 
            isAlreadyClaimed: false,
            token: tokenFreeName, 
            expired: "",
            activated: false,
            durationDays: 12
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

// ENDPOINT AKTIVASI & VALIDASI TOKEN (DIPANGGIL DARI SCRIPT LUA / GAMEGUARDIAN)
app.post('/api/activate-token', async (req, res) => {
    const rawToken = (req.body.token || "").toString().trim();
    const rawDeviceId = (req.body.deviceId || "").toString().trim();

    if (!rawToken || !/^[A-Za-z0-9_-]+$/.test(rawToken)) {
        return res.status(400).json({ success: false, message: "Format token tidak valid!" });
    }
    if (!rawDeviceId) {
        return res.status(400).json({ success: false, message: "Device ID tidak terdeteksi!" });
    }

    const cleanDevId = sanitizeFirebaseKey(rawDeviceId);

    try {
        const tokenRes = await axios.get(`${FIREBASE_URL}/tokens/${rawToken}.json`);
        const tokenData = tokenRes.data;

        if (!tokenData || typeof tokenData !== 'object') {
            return res.status(404).json({
                success: false,
                message: `Token '${rawToken}' tidak terdaftar atau sudah dihapus.`
            });
        }

        const status = (tokenData.status || "").toLowerCase();
        if (status !== "premium" && status !== "free") {
            return res.status(400).json({ success: false, message: "Status token tidak valid di database!" });
        }

        const todayStr = getJakartaDateStr(0);
        let expiredStr = (tokenData.expired || "").toString().trim();

        // 1. Jika token sudah aktif (atau token lama), cek apakah sudah kedaluwarsa
        if (expiredStr !== "") {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(expiredStr)) {
                return res.status(400).json({ success: false, message: `Format expired salah untuk token '${rawToken}'.` });
            }
            if (todayStr > expiredStr) {
                return res.status(403).json({
                    success: false,
                    message: `Masa aktif token telah habis pada: ${expiredStr}`
                });
            }
        }

        // 2. Cek batas perangkat (maxDevice)
        const maxDevices = parseMaxDevice(tokenData);
        const registeredDevices = parseRegisteredDevices(tokenData);
        const isAlreadyRegistered = registeredDevices.includes(cleanDevId) || registeredDevices.includes(rawDeviceId);

        if (!isAlreadyRegistered && registeredDevices.length >= maxDevices) {
            return res.status(403).json({
                success: false,
                message: `Token mencapai batas maksimal (${registeredDevices.length}/${maxDevices} perangkat)!`
            });
        }

        // 3. Cek jeda 30 hari khusus token FREE sebelum mengaktifkan
        if (status === "free") {
            const devRes = await axios.get(`${FIREBASE_URL}/devices/${cleanDevId}.json`);
            const lastClaim = parseLastFreeClaim(devRes.data);

            if (lastClaim && lastClaim.lastFreeClaim && lastClaim.lastToken !== rawToken) {
                const tClaim = new Date(lastClaim.lastFreeClaim + "T00:00:00Z").getTime();
                const tNow = new Date(todayStr + "T00:00:00Z").getTime();
                const diffDays = Math.floor((tNow - tClaim) / 86400000);

                if (diffDays < 30) {
                    return res.status(403).json({
                        success: false,
                        message: `Perangkat ini sudah memakai Token Free pada ${lastClaim.lastFreeClaim}. Tunggu ${30 - diffDays} hari lagi atau pakai PREMIUM.`
                    });
                }
            }

            if (!lastClaim || lastClaim.lastToken !== rawToken) {
                await axios.patch(`${FIREBASE_URL}/devices/${cleanDevId}.json`, {
                    lastFreeClaim: todayStr,
                    lastToken: rawToken
                });
            }
        }

        // 4. Aktivasi pertama kali jika expired belum ada
        let newlyActivated = false;
        let activatedAt = tokenData.activatedAt || "";
        const patchToken = { maxDevice: maxDevices };

        if (expiredStr === "") {
            const durationDays = Number(tokenData.durationDays);
            if (!durationDays || durationDays <= 0) {
                return res.status(400).json({
                    success: false,
                    message: `Durasi token '${rawToken}' belum diatur di database.`
                });
            }
            activatedAt = todayStr;
            expiredStr = getJakartaDateStr(durationDays);
            patchToken.activated = true;
            patchToken.activatedAt = activatedAt;
            patchToken.expired = expiredStr;
            newlyActivated = true;
        }

        await axios.patch(`${FIREBASE_URL}/tokens/${rawToken}.json`, patchToken);

        if (!isAlreadyRegistered) {
            await axios.patch(`${FIREBASE_URL}/tokens/${rawToken}/devices.json`, {
                [cleanDevId]: true
            });
        }

        return res.json({
            success: true,
            status: status,
            expired: expiredStr,
            activatedAt: activatedAt,
            newlyActivated: newlyActivated,
            serverDate: todayStr
        });
    } catch (err) {
        console.error("Activate Token Error:", err.message);
        return res.status(500).json({ success: false, message: "Gagal memproses aktivasi token." });
    }
});

// ENDPOINT AMBIL SEMUA KOMENTAR MEMBER
app.get('/api/get-chats', async (req, res) => {
    try {
        const checkRes = await axios.get(`${FIREBASE_URL}/chats.json`);
        if (checkRes.data) {
            const chatArray = Object.values(checkRes.data);
            const recentChats = chatArray.slice(-20);
            return res.json({ success: true, chats: recentChats });
        }
        return res.json({ success: true, chats: [] });
    } catch (err) {
        res.status(500).json({ success: false, message: "Gagal mengambil pesan." });
    }
});

// ENDPOINT KIRIM KOMENTAR MEMBER
app.post('/api/send-chat', async (req, res) => {
    const { name, message, image } = req.body;
    
    if (!name || (!message && !image)) {
        return res.status(400).json({ success: false, message: "Lengkapi nama dan pesan/foto!" });
    }

    try {
        const now = new Date();
        const dateFormatted = now.toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short' });
        const timeFormatted = now.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false });

        const fullTimeFormat = `${dateFormatted}, ${timeFormatted}`;
        const chatId = Date.now();

        const payload = {
            name: name.substring(0, 20),
            message: message ? message.substring(0, 150) : "",
            time: fullTimeFormat
        };

        if (image) payload.image = image;

        await axios.put(`${FIREBASE_URL}/chats/${chatId}.json`, payload);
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
