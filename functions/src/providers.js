'use strict';
// Klien HTTP untuk Midtrans (Snap + API status) dan Google Play Developer API (subscriptionsv2).
// Rahasia (server key) hanya dibaca dari Secret Manager di server; tidak pernah dikirim ke aplikasi.

function midtransClient({ serverKey, signatureKey, isProduction, notificationUrl, fetchImpl = fetch }) {
  const snapBase = isProduction ? 'https://app.midtrans.com' : 'https://app.sandbox.midtrans.com';
  const apiBase = isProduction ? 'https://api.midtrans.com' : 'https://api.sandbox.midtrans.com';
  const headers = () => ({ Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'WASHLY-Billing/1.0', Authorization: 'Basic ' + Buffer.from(serverKey + ':').toString('base64'),
    // alamat notifikasi dikirim per transaksi → tidak perlu diatur di dashboard Midtrans
    ...(notificationUrl ? { 'X-Override-Notification': notificationUrl } : {}) });
  // POST ke Midtrans; bila ditolak 403 dengan header X-Override-Notification, ulangi tanpa header itu
  // (notifikasi lalu memakai Notification URL yang diatur di dashboard Midtrans)
  const post = async (url, payload) => {
    let r = await fetchImpl(url, { method: 'POST', headers: headers(), body: JSON.stringify(payload) });
    let raw = await r.text().catch(() => '');
    if (r.status === 403 && notificationUrl) { const h = headers(); delete h['X-Override-Notification']; r = await fetchImpl(url, { method: 'POST', headers: h, body: JSON.stringify(payload) }); raw = await r.text().catch(() => ''); }
    let j = {}; try { j = JSON.parse(raw); } catch (e) { /* bukan JSON */ }
    return { r, j, text: String(raw || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) };
  };
  return {
    serverKey, isProduction: !!isProduction,
    // Midtrans (2026): notifikasi ditandatangani dengan Signature Secret Key; Server Key hanya untuk API. Terima keduanya selama transisi.
    signatureKeys: [signatureKey, serverKey].filter(k => k && k !== 'NOT_CONFIGURED'),
    async createSnap(payload) {
      const { r, j, text } = await post(snapBase + '/snap/v1/transactions', payload);
      if (!r.ok || !j.token) throw new Error('Midtrans Snap ' + r.status + ': ' + ((j.error_messages || []).join('; ') || j.status_message || text || '(tanpa isi)'));
      return j;
    },
    // Core API: buat transaksi langsung (mis. Virtual Account) tanpa halaman Snap
    async charge(payload) {
      const { r, j, text } = await post(apiBase + '/v2/charge', payload);
      if (!r.ok || !['200', '201'].includes(String(j.status_code))) throw new Error('Midtrans charge ' + r.status + ' ' + (j.status_code || '') + ': ' + (j.status_message || (j.validation_messages || []).join('; ') || text || '(tanpa isi)'));
      return j;
    },
    // Uji kunci tanpa membuat transaksi: order acak → 404 bila kunci benar, 401 bila salah
    async ping() {
      const h = headers(); delete h['X-Override-Notification'];
      const r = await fetchImpl(apiBase + '/v2/WASHLY-CEK-' + Date.now() + '/status', { headers: h });
      const raw = await r.text().catch(() => ''); let j = {}; try { j = JSON.parse(raw); } catch (e) { /* bukan JSON */ }
      const code = String(j.status_code || r.status);
      const message = String(j.status_message || (j.error_messages || []).join('; ') || raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 160);
      return { ok: code === '404' || code === '200', unauthorized: code === '401' || r.status === 401, code, http: r.status, message };
    },
    // Uji kunci lewat Snap tanpa membuat transaksi: badan permintaan sengaja tidak lengkap → 400 bila kunci benar, 401 bila salah
    async pingSnap() {
      const h = headers(); delete h['X-Override-Notification'];
      const r = await fetchImpl(snapBase + '/snap/v1/transactions', { method: 'POST', headers: h, body: '{}' });
      const raw = await r.text().catch(() => ''); let j = {}; try { j = JSON.parse(raw); } catch (e) { /* bukan JSON */ }
      const message = String((j.error_messages || []).join('; ') || j.status_message || raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 160);
      return { ok: r.status === 400 || r.status === 201, unauthorized: r.status === 401, http: r.status, code: String(r.status), message };
    },
    async getStatus(orderId) {
      const r = await fetchImpl(apiBase + '/v2/' + encodeURIComponent(orderId) + '/status', { headers: headers() });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j) throw new Error('Midtrans status ' + r.status);
      return j;
    },
  };
}

function playClient({ packageName, getAccessToken, fetchImpl = fetch }) {
  const base = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' + encodeURIComponent(packageName);
  const call = async (url, opt = {}) => {
    const token = await getAccessToken();
    const r = await fetchImpl(url, { ...opt, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
    const text = await r.text(); if (!r.ok) throw new Error('Google Play API ' + r.status + ': ' + text.slice(0, 300));
    return text ? JSON.parse(text) : {};
  };
  return {
    packageName,
    getSubscription: (token) => call(base + '/purchases/subscriptionsv2/tokens/' + encodeURIComponent(token)),
    acknowledge: (productId, token) => call(base + '/purchases/subscriptions/' + encodeURIComponent(productId) + '/tokens/' + encodeURIComponent(token) + ':acknowledge', { method: 'POST', body: '{}' }),
  };
}

// Klien Duitku (API v2). Tanda tangan: inquiry = MD5(merchantCode+orderId+amount+apiKey), status = MD5(merchantCode+orderId+apiKey),
// callback = MD5(merchantCode+amount+orderId+apiKey), daftar metode = SHA256(merchantCode+amount+datetime+apiKey).
function duitkuClient({ merchantCode, apiKey, isProduction, callbackUrl, returnUrl, fetchImpl = fetch }) {
  const crypto = require('crypto'); const md5 = (s) => crypto.createHash('md5').update(s).digest('hex'); const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const base = isProduction ? 'https://passport.duitku.com/webapi/api/merchant' : 'https://sandbox.duitku.com/webapi/api/merchant';
  const post = async (path, body) => {
    const r = await fetchImpl(base + path, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'WASHLY-Billing/1.0' }, body: JSON.stringify(body) });
    const raw = await r.text().catch(() => ''); let j = null; try { j = JSON.parse(raw); } catch (e) { /* bukan JSON */ }
    return { http: r.status, ok: r.ok, j: j || {}, text: String(j ? (j.Message || j.message || j.statusMessage || j.responseMessage || '') : raw).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) };
  };
  const wib = () => { const d = new Date(Date.now() + 7 * 36e5); return d.toISOString().slice(0, 19).replace('T', ' '); };
  return {
    provider: 'duitku', merchantCode, isProduction: !!isProduction,
    async getMethods(amount) {
      const datetime = wib(); const r = await post('/paymentmethod/getpaymentmethod', { merchantcode: merchantCode, amount: Math.round(amount), datetime, signature: sha256(merchantCode + Math.round(amount) + datetime + apiKey) });
      const ok = r.ok && String(r.j.responseCode) === '00';
      return { ok, http: r.http, message: r.text || (r.j.responseMessage || ''), methods: ok ? (r.j.paymentFee || []).map(m => ({ code: String(m.paymentMethod), name: String(m.paymentName || m.paymentMethod), fee: Number(m.totalFee || 0), image: m.paymentImage || null })) : [] };
    },
    async inquiry({ orderId, amount, method, productDetails, email, customerVaName, expiryMinutes, phoneNumber }) {
      const body = { merchantCode, paymentAmount: Math.round(amount), paymentMethod: method, merchantOrderId: orderId, productDetails, email, customerVaName, phoneNumber: phoneNumber || '',
        callbackUrl, returnUrl: returnUrl ? returnUrl + (returnUrl.includes('?') ? '&' : '?') + 'billing=finish&order=' + encodeURIComponent(orderId) : undefined, signature: md5(merchantCode + orderId + Math.round(amount) + apiKey), expiryPeriod: expiryMinutes };
      const r = await post('/v2/inquiry', body);
      if (!r.ok || String(r.j.statusCode) !== '00') throw new Error('Duitku inquiry ' + r.http + ' ' + (r.j.statusCode || '') + ': ' + (r.text || '(tanpa isi)'));
      return r.j;
    },
    async status(orderId) {
      const r = await post('/transactionStatus', { merchantCode, merchantOrderId: orderId, signature: md5(merchantCode + orderId + apiKey) });
      if (!r.ok || !r.j.statusCode) throw new Error('Duitku status ' + r.http + ': ' + (r.text || '(tanpa isi)'));
      return r.j;
    },
    verifyCallback(b) {
      if (!b || !b.merchantOrderId || b.amount == null || !b.signature || String(b.merchantCode) !== String(merchantCode)) return false;
      const want = md5(merchantCode + String(b.amount) + b.merchantOrderId + apiKey); const got = String(b.signature).toLowerCase();
      return want.length === got.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got));
    },
  };
}

module.exports = { midtransClient, playClient, duitkuClient };
