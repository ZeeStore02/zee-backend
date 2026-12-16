const express = require('express');
const axios = require('axios');
const cors = require('cors');
const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ limit: '5mb', extended: true }));

const FIREBASE_URL = "https://keypengguna-default-rtdb.asia-southeast1.firebasedatabase.app";
function sanitizeKey(str){ return str.trim().toLowerCase().replace(/[.#$\[\]\/]/g, '_'); }
function hariIni(){ return new Date().toISOString().slice(0,10); }

app.get('/', (req,res)=>res.send("Server ZEE STORE Active"));

// ====== POIN SYSTEM: PENDING TOPUP ======
// Frontend panggil ini SEBELUM buka Saweria, biar webhook tau ini topup poin, bukan beli token langsung
app.post('/api/create-topup-pending', async (req,res)=>{
  try{
    const { buyerName, uid, poin, amount } = req.body;
    if(!buyerName || !uid || !poin) return res.json({success:false, message:"Data tidak lengkap"});
    const cleanName = sanitizeKey(buyerName);
    await axios.put(`${FIREBASE_URL}/pending_topups/${cleanName}.json`, { uid, poin: parseInt(poin), amount: parseInt(amount), createdAt: new Date().toISOString(), status: "pending" });
    return res.json({success:true});
  }catch(e){ return res.json({success:false, message:e.message}); }
});

// ====== WEBHOOK SAWERIA - DIPISAH: POIN vs TOKEN LANGSUNG ======
app.post('/api/saweria-webhook', async (req,res)=>{
  try{
    const { amount_raw, donator_name } = req.body;
    const nominal = parseInt(amount_raw);
    if(!donator_name) return res.status(200).json({status:"success"});
    const cleanName = sanitizeKey(donator_name);

    // 1. CEK APAKAH INI TOPUP POIN? Kalau ada pending_topups, prioritaskan POIN
    try{
      const pendingRes = await axios.get(`${FIREBASE_URL}/pending_topups/${cleanName}.json`);
      if(pendingRes.data && pendingRes.data.status === "pending"){
        const poinBeli = parseInt(pendingRes.data.poin);
        const uid = pendingRes.data.uid;
        // Validasi nominal: 1 poin = 1000, toleransi: nominal harus >= poin*1000
        if(nominal >= poinBeli * 1000){
          const userRes = await axios.get(`${FIREBASE_URL}/users/${uid}.json`);
          const saldoLama = (userRes.data && userRes.data.points) || 0;
          const saldoBaru = saldoLama + poinBeli;
          await axios.patch(`${FIREBASE_URL}/users/${uid}.json`, { points: saldoBaru });
          await axios.patch(`${FIREBASE_URL}/pending_topups/${cleanName}.json`, { status: "done", saldoBaru });
          console.log(`[POIN] ${donator_name} topup ${poinBeli} poin, saldo jadi ${saldoBaru}`);
          return res.status(200).json({status:"success", type:"points"});
        }
      }
    }catch(e){ console.log("Cek pending poin gagal", e.message); }

    // 2. KALAU BUKAN TOPUP POIN, JALUR LAMA: BELI LANGSUNG 15K = TOKEN
    if(nominal >= 15000){
      const totalHari = Math.floor(nominal / 15000) * 30;
      const expDate = new Date(); expDate.setDate(expDate.getDate() + totalHari);
      const tokenName = "ZEE_P" + Math.random().toString(36).substring(2,7).toUpperCase();
      const expiredDateStr = expDate.toISOString().split('T')[0];
      const checkExisting = await axios.get(`${FIREBASE_URL}/buyers/${cleanName}.json`);
      let isDuplicate = false;
      if(checkExisting.data && checkExisting.data.token) isDuplicate = true;
      await axios.put(`${FIREBASE_URL}/buyers/${cleanName}.json`, { token: tokenName, status:"premium", expired: expiredDateStr, isDuplicate });
      await axios.put(`${FIREBASE_URL}/tokens/${tokenName}.json`, { status:"premium", expired: expiredDateStr });
    }
    return res.status(200).json({status:"success"});
  }catch(error){ console.error("Webhook Error:", error.message); return res.status(500).json({status:"error", message:error.message}); }
});

// ====== CEK POIN MASUK (setelah bayar topup) ======
app.post('/api/check-points', async (req,res)=>{
  try{
    const { buyerName, uid } = req.body;
    if(!buyerName || !uid) return res.json({success:false, message:"Login & isi nama dulu!"});
    const cleanName = sanitizeKey(buyerName);
    const pendingRes = await axios.get(`${FIREBASE_URL}/pending_topups/${cleanName}.json`);
    const userRes = await axios.get(`${FIREBASE_URL}/users/${uid}.json`);
    const poinSekarang = (userRes.data && userRes.data.points) || 0;
    if(pendingRes.data && pendingRes.data.status === "done"){
      return res.json({success:true, points: poinSekarang, message:`Poin berhasil masuk! +${pendingRes.data.poin} Poin. Saldo tersimpan.`});
    }
    if(pendingRes.data && pendingRes.data.status === "pending"){
      return res.json({success:false, message:"Pembayaran belum terdeteksi. Pastikan sudah bayar di Saweria dengan nama yang sama, tunggu 10-30 detik lalu cek lagi."});
    }
    return res.json({success:false, message:"Belum ada topup. Klik BAYAR VIA SAWERIA dulu."});
  }catch(e){ return res.json({success:false, message:e.message}); }
});

// ====== BELI KEY PAKAI POIN - SISA TETAP TERSIMPAN ======
app.post('/api/buy-with-points', async (req,res)=>{
  try{
    const { uid, poinButuh, hari, deviceId } = req.body;
    if(!uid) return res.json({success:false, message:"Login dulu!"});
    const userRes = await axios.get(`${FIREBASE_URL}/users/${uid}.json`);
    const saldo = (userRes.data && userRes.data.points) || 0;
    if(saldo < poinButuh) return res.json({success:false, message:`Poin kurang! Kamu punya ${saldo}, butuh ${poinButuh}. Topup dulu.`});
    const sisa = saldo - poinButuh;
    const tokenName = "ZEE_P" + Math.random().toString(36).substring(2,7).toUpperCase();
    const expDate = new Date(); expDate.setDate(expDate.getDate() + parseInt(hari));
    const expiredStr = expDate.toISOString().split('T')[0];
    await axios.patch(`${FIREBASE_URL}/users/${uid}.json`, { points: sisa });
    await axios.put(`${FIREBASE_URL}/tokens/${tokenName}.json`, { status:"premium", expired: expiredStr, owner: uid, via:"points" });
    return res.json({success:true, token: tokenName, expired: expiredStr, sisaPoin: sisa});
  }catch(e){ return res.json({success:false, message:e.message}); }
});

// ====== MISI HARIAN - SULIT ======
app.post('/api/misi', async (req,res)=>{
  try{
    const { uid, tipe, jawaban } = req.body;
    if(!uid) return res.json({success:false, message:"Login dulu!"});
    const userRes = await axios.get(`${FIREBASE_URL}/users/${uid}.json`);
    let user = userRes.data || { points:0 };
    user.misi = user.misi || {};
    user.streak = user.streak || { count:0, lastDate:"" };
    const today = hariIni();

    if(tipe === 'nonton'){
      if(user.misi.nonton === today) return res.json({success:false, message:"Misi 1 sudah diklaim hari ini. Besok lagi!"});
      // GANTI KODE INI TIAP VIDEO BARU
      if((jawaban||"").trim().toUpperCase() !== "ZEE2026") return res.json({success:false, message:"Kode salah! Tonton video sampai habis."});
      user.points = (user.points||0) + 2; user.misi.nonton = today;
      await axios.patch(`${FIREBASE_URL}/users/${uid}.json`, { points: user.points, misi: user.misi });
      return res.json({success:true, points: user.points, message:"Misi 1 Berhasil! +2 Poin"});
    }
    if(tipe === 'quiz'){
      if(user.misi.quiz === today) return res.json({success:false, message:"Quiz sudah diklaim hari ini."});
      // GANTI JAWABAN TIAP MINGGU
      if((jawaban||"").trim().toLowerCase() !== "zee") return res.json({success:false, message:"Jawaban salah! Coba besok."});
      user.points = (user.points||0) + 2; user.misi.quiz = today;
      await axios.patch(`${FIREBASE_URL}/users/${uid}.json`, { points: user.points, misi: user.misi });
      return res.json({success:true, points: user.points, message:"Quiz Benar! +2 Poin"});
    }
    if(tipe === 'streak'){
      if(user.misi.streak === today) return res.json({success:false, message:"Streak sudah diklaim hari ini."});
      const kemarin = new Date(Date.now() - 86400000).toISOString().slice(0,10);
      if(user.streak.lastDate === kemarin) user.streak.count += 1;
      else if(user.streak.lastDate === today) return res.json({success:false, message:"Sudah check-in hari ini."});
      else user.streak.count = 1;
      user.streak.lastDate = today;
      let hadiah = 0;
      if(user.streak.count >= 3){ hadiah = 5; user.streak.count = 0; user.misi.streak = today; }
      user.points = (user.points||0) + hadiah;
      await axios.patch(`${FIREBASE_URL}/users/${uid}.json`, { points: user.points, streak: user.streak, misi: user.misi });
      if(hadiah>0) return res.json({success:true, points: user.points, message:"Streak 3 Hari! +5 Poin"});
      else return res.json({success:false, message:`Streak kamu ${user.streak.count}/3 hari. Login lagi besok!`});
    }
    return res.json({success:false, message:"Misi tidak dikenal"});
  }catch(e){ return res.json({success:false, message:e.message}); }
});

// ====== YANG LAMA - JANGAN DIHAPUS ======
app.post('/api/check-token', async (req,res)=>{
  const { buyerName, deviceId } = req.body;
  if(!buyerName) return res.status(400).json({success:false, message:"Masukkan nama pembeli!"});
  if(!deviceId) return res.status(400).json({success:false, message:"Device ID tidak terdeteksi!"});
  try{
    const cleanName = sanitizeKey(buyerName);
    const checkRes = await axios.get(`${FIREBASE_URL}/buyers/${cleanName}.json`);
    if(!checkRes.data || !checkRes.data.token) return res.status(404).json({success:false, message:"Token belum ditemukan. Pastikan pembayaran Saweria sudah lunas dan nama sesuai!"});
    const buyerData = checkRes.data;
    let warningMessage = null;
    if(buyerData.isDuplicate) warningMessage = "⚠️ Peringatan: Nama pembeli ini terdeteksi sama/doble dengan transaksi sebelumnya.";
    if(!buyerData.deviceId){
      await axios.patch(`${FIREBASE_URL}/buyers/${cleanName}.json`, { deviceId: deviceId });
      return res.json({success:true, token: buyerData.token, expired: buyerData.expired, warning: warningMessage});
    }
    if(buyerData.deviceId === deviceId) return res.json({success:true, token: buyerData.token, expired: buyerData.expired, warning: warningMessage});
    else return res.status(403).json({success:false, message:"Akses Ditolak! Nama pembeli ini sudah terikat pada perangkat lain."});
  }catch(err){ res.status(500).json({success:false, message:"Gagal terhubung ke database."}); }
});

app.post('/api/claim-free', async (req,res)=>{
  const { deviceId } = req.body;
  if(!deviceId) return res.status(400).json({success:false, message:"Device ID tidak ditemukan!"});
  try{
    const cleanDeviceId = sanitizeKey(deviceId);
    const checkRes = await axios.get(`${FIREBASE_URL}/free_claims/${cleanDeviceId}.json`);
    const now = new Date();
    if(checkRes.data && checkRes.data.last_claimed){
      const lastClaimedDate = new Date(checkRes.data.last_claimed);
      const diffDays = Math.floor((now - lastClaimedDate) / (1000*60*60*24));
      if(diffDays < 30){
        let savedTokenName = checkRes.data.token; let savedExpired = checkRes.data.expired;
        if(!savedTokenName){ savedTokenName = "ZEE_FREE_" + Math.random().toString(36).substring(2,7).toUpperCase(); const expDate = new Date(lastClaimedDate); expDate.setDate(expDate.getDate()+12); savedExpired = expDate.toISOString().split('T')[0]; await axios.put(`${FIREBASE_URL}/tokens/${savedTokenName}.json`, {status:"free", expired: savedExpired}); await axios.patch(`${FIREBASE_URL}/free_claims/${cleanDeviceId}.json`, {token: savedTokenName, expired: savedExpired}); }
        return res.json({success:true, isAlreadyClaimed:true, token: savedTokenName, expired: savedExpired, message:`Sudah klaim! Tunggu ${30-diffDays} hari lagi.`});
      }
    }
    const expDate = new Date(); expDate.setDate(expDate.getDate()+12); const expiredFormatted = expDate.toISOString().split('T')[0]; const tokenFreeName = "ZEE_FREE_" + Math.random().toString(36).substring(2,7).toUpperCase();
    await axios.put(`${FIREBASE_URL}/tokens/${tokenFreeName}.json`, {status:"free", expired: expiredFormatted});
    await axios.put(`${FIREBASE_URL}/free_claims/${cleanDeviceId}.json`, {last_claimed: now.toISOString(), token: tokenFreeName, expired: expiredFormatted});
    return res.json({success:true, isAlreadyClaimed:false, token: tokenFreeName, expired: expiredFormatted});
  }catch(err){ res.status(500).json({success:false, message:err.message}); }
});

app.get('/api/get-chats', async (req,res)=>{
  try{ const checkRes = await axios.get(`${FIREBASE_URL}/chats.json`); if(checkRes.data){ const chatArray = Object.values(checkRes.data); const recentChats = chatArray.slice(-20); return res.json({success:true, chats: recentChats}); } return res.json({success:true, chats:[]}); }catch(err){ res.status(500).json({success:false, message:"Gagal mengambil pesan."}); }
});

app.post('/api/send-chat', async (req,res)=>{
  const { name, message, image } = req.body;
  if(!name || (!message && !image)) return res.status(400).json({success:false, message:"Lengkapi nama dan pesan/foto!"});
  try{
    const now = new Date();
    const dateFormatted = now.toLocaleDateString('id-ID', {timeZone:'Asia/Jakarta', day:'2-digit', month:'short'});
    const timeFormatted = now.toLocaleTimeString('id-ID', {timeZone:'Asia/Jakarta', hour:'2-digit', minute:'2-digit', hour12:false});
    const fullTimeFormat = `${dateFormatted}, ${timeFormatted}`;
    const chatId = Date.now();
    const payload = { name: name.substring(0,20), message: message ? message.substring(0,150) : "", time: fullTimeFormat };
    if(image) payload.image = image;
    await axios.put(`${FIREBASE_URL}/chats/${chatId}.json`, payload);
    return res.json({success:true});
  }catch(err){ res.status(500).json({success:false, message:"Gagal menyimpan pesan."}); }
});

if(require.main === module){ const PORT = process.env.PORT || 3000; app.listen(PORT, ()=>console.log(`Server berjalan di port ${PORT}`)); }
module.exports = app;