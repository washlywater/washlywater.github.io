'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { makeDb } = require('./fake-db');
const { makeService, accountIdFor, sha256 } = require('../src/service');
const { DEFAULT_CONFIG, validateConfig } = require('../src/config');
const { computeMetrics } = require('../src/metrics');
const L = require('../src/lifecycle');

const DAY = 864e5; const T0 = Date.UTC(2026, 0, 10, 3, 0, 0);
const SERVER_KEY = 'SB-Mid-server-TEST';
const sign = (n) => crypto.createHash('sha512').update(n.order_id + n.status_code + n.gross_amount + SERVER_KEY).digest('hex');

function setup({ enforce = true } = {}) {
  const db = makeDb(); const clock = { t: T0 };
  const mid = { statuses: {}, created: [], charged: [] }; const play = { subs: {}, acks: [] }; const pushes = [];
  const s = makeService({
    db, now: () => clock.t, ts: (ms) => new Date(ms), adminEmails: ['boss@x.org'], appUrl: 'https://app/', ntfyTopic: 'wtest', fetch: async (u, o) => { pushes.push(JSON.parse(o.body)); return { ok: true }; },
    midtrans: { serverKey: SERVER_KEY, charge: async (p) => { mid.charged.push(p); if (p.payment_type === 'echannel') return { status_code: '201', transaction_id: 't', bill_key: '7001234', biller_code: '70012', expiry_time: '2026-01-11 10:00:00' }; if (p.payment_type === 'permata') return { status_code: '201', permata_va_number: '8562000111' }; return { status_code: '201', transaction_id: 't', va_numbers: [{ bank: p.bank_transfer.bank, va_number: '12345' + p.bank_transfer.bank.length }] }; }, createSnap: async (p) => { mid.created.push(p); return { token: 'tok-' + p.transaction_details.order_id, redirect_url: 'https://pay/' + p.transaction_details.order_id }; }, getStatus: async (id) => mid.statuses[id] },
    play: { packageName: 'com.washly.app', getSubscription: async (tk) => { if (!play.subs[tk]) throw new Error('404'); return play.subs[tk]; }, acknowledge: async (pid, tk) => { play.acks.push(tk); } },
  });
  const seedUser = async (uid, email, status = 'approved') => db.collection('users').doc(uid).set({ email, name: uid.toUpperCase(), status, createdAt: T0 - 30 * DAY });
  const auth = (uid, email, verified = true) => ({ uid, token: { email, email_verified: verified } });
  const midSettle = (orderId, amount, extra = {}) => { const n = { order_id: orderId, status_code: '200', gross_amount: amount.toFixed(2), transaction_status: 'settlement', transaction_id: 'trx-' + orderId, payment_type: 'qris', currency: 'IDR', settlement_time: '2026-01-10 10:05:00', ...extra }; mid.statuses[orderId] = n; return { ...n, signature_key: sign(n) }; };
  const ent = async (uid) => (await db.collection('entitlements').doc(uid).get()).data();
  if (enforce) db.collection('billing_config').doc('main').set({ ...DEFAULT_CONFIG, enforce: true });
  return { db, s, clock, mid, play, pushes, seedUser, auth, midSettle, ent };
}

test('katalog FREE: dasar saja; cetak laporan, cetak RAB, e-sign, logo, kalkulator & RAB lanjutan khusus PRO', () => {
  const f = DEFAULT_CONFIG.features;
  for (const k of ['map_survey', 'hydraulics', 'calc_basic', 'pump_basic', 'boq_cost', 'report_preview']) assert.equal(f[k].free, true, k);
  for (const k of ['rab_print', 'esign', 'custom_logo', 'calc_advanced', 'pump_advanced', 'treatment_design', 'rab_advanced', 'ded_print', 'report_print']) assert.equal(f[k].free, false, k);
  const e = L.resolveEntitlement([], DEFAULT_CONFIG, Date.now()); assert.equal(e.tier, 'FREE'); assert.equal(e.features.esign, false); assert.equal(e.features.calc_basic, true);
});

test('konfigurasi: harga & paket divalidasi', () => {
  assert.equal(validateConfig(DEFAULT_CONFIG).ok, true);
  const bad = JSON.parse(JSON.stringify(DEFAULT_CONFIG)); bad.plans.PRO_MONTHLY.price = -5; bad.plans.PRO_YEARLY.price = 'x';
  const v = validateConfig(bad); assert.equal(v.ok, false); assert.ok(v.errors.some(e => e.includes('PRO_MONTHLY.price')));
  const noPro = JSON.parse(JSON.stringify(DEFAULT_CONFIG)); noPro.plans.PRO_MONTHLY.active = false; noPro.plans.PRO_YEARLY.active = false;
  assert.equal(validateConfig(noPro).ok, false);
});

test('checkout web: butuh login, akun aktif (tidak ditangguhkan), paket valid; tagihan PENDING tanpa mengaktifkan PRO', async () => {
  const { s, seedUser, auth, db, ent } = setup();
  await assert.rejects(s.createCheckout(null, { planCode: 'PRO_MONTHLY' }), { code: 'unauthenticated' });
  await seedUser('u1', 'u1@x.org', 'suspended'); // akun ditangguhkan admin tidak boleh membeli
  await assert.rejects(s.createCheckout(auth('u1', 'u1@x.org'), { planCode: 'PRO_MONTHLY' }), { code: 'failed-precondition' });
  await seedUser('u0', 'u0@x.org', 'pending'); // pendaftar lama berstatus pending kini dianggap aktif
  assert.ok((await s.createCheckout(auth('u0', 'u0@x.org'), { planCode: 'PRO_MONTHLY' })).orderId);
  await seedUser('u2', 'u2@x.org');
  await assert.rejects(s.createCheckout(auth('u2', 'u2@x.org'), { planCode: 'FREE' }), { code: 'invalid-argument' });
  const r = await s.createCheckout(auth('u2', 'u2@x.org'), { planCode: 'PRO_MONTHLY' });
  assert.match(r.redirectUrl, /^https:\/\/pay\//); assert.equal(r.amount, 125000);
  const p = (await db.collection('payments').doc(r.orderId).get()).data();
  assert.equal(p.status, 'PENDING'); assert.equal(p.userId, 'u2'); assert.equal(await ent('u2'), undefined);
});

test('checkout web: batas 5 tagihan tertunda per jam', async () => {
  const { s, seedUser, auth } = setup(); await seedUser('u', 'u@x.org');
  for (let i = 0; i < 5; i++) await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' });
  await assert.rejects(s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' }), { code: 'resource-exhausted' });
});

test('webhook Midtrans: tanda tangan salah ditolak, tidak ada aktivasi', async () => {
  const { s, seedUser, auth, midSettle, ent } = setup(); await seedUser('u', 'u@x.org');
  const { orderId } = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' });
  const n = midSettle(orderId, 125000); n.signature_key = 'f'.repeat(128);
  await assert.rejects(s.handleMidtransNotification(n), { code: 'permission-denied' });
  assert.equal(await ent('u'), undefined);
});

test('webhook Midtrans: lunas → PRO aktif 1 bulan, notifikasi, duplikat tidak memperpanjang dua kali', async () => {
  const { s, db, seedUser, auth, midSettle, ent, pushes } = setup(); await seedUser('u', 'u@x.org');
  const { orderId } = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' });
  const n = midSettle(orderId, 125000);
  const r1 = await s.handleMidtransNotification(n); assert.equal(r1.changed, true);
  const e = await ent('u'); assert.equal(e.tier, 'PRO'); assert.equal(e.planCode, 'PRO_MONTHLY'); assert.equal(e.features.ded_print, true);
  for (const f of ['rab_print', 'esign', 'custom_logo', 'calc_advanced', 'pump_advanced', 'treatment_design', 'rab_advanced']) assert.equal(e.features[f], true, f);
  assert.equal(e.accessUntil, L.addMonths(T0, 1));
  const p = (await db.collection('payments').doc(orderId).get()).data(); assert.equal(p.status, 'PAID'); assert.equal(p.method, 'qris');
  const notes = (await db.collection('notifications').get()).docs.map(d => d.data()); assert.ok(notes.some(x => x.toEmail === 'u@x.org' && /Selamat datang di WASHLY PRO/.test(x.body)));
  assert.ok(pushes.length >= 1 && !JSON.stringify(pushes).includes('u@x.org'), 'push ntfy tanpa email');
  const r2 = await s.handleMidtransNotification(n); assert.equal(r2.duplicate, true);
  // notifikasi berbeda (mis. dikirim ulang dengan transaction_id lain) tetap tidak memperpanjang karena pembayaran sudah PAID
  const n3 = { ...n, transaction_id: 'other' }; n3.signature_key = sign(n3); await s.handleMidtransNotification(n3);
  assert.equal((await ent('u')).accessUntil, L.addMonths(T0, 1));
  const evs = (await db.collection('subscription_events').get()).docs.map(d => d.data().type);
  assert.equal(evs.filter(t => t === 'subscription_created').length, 1);
});

test('webhook Midtrans: isi notifikasi tidak dipercaya — status diambil dari API Midtrans', async () => {
  const { s, mid, seedUser, auth, midSettle, ent } = setup(); await seedUser('u', 'u@x.org');
  const { orderId } = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' });
  const n = midSettle(orderId, 125000); mid.statuses[orderId] = { ...mid.statuses[orderId], transaction_status: 'pending', status_code: '201' };
  await s.handleMidtransNotification(n); const e = await ent('u'); assert.ok(!e || e.tier === 'FREE');
});

test('webhook Midtrans: nominal tidak cocok ditolak', async () => {
  const { s, mid, db, seedUser, auth, midSettle, ent } = setup(); await seedUser('u', 'u@x.org');
  const { orderId } = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_YEARLY' });
  const n = midSettle(orderId, 1000); // penyerang membuat transaksi Rp1.000 dengan order_id yang sama
  await assert.rejects(s.handleMidtransNotification(n)); assert.equal(await ent('u'), undefined);
  assert.equal((await db.collection('payments').doc(orderId).get()).data().status, 'PENDING');
  assert.equal((await db.collection('webhook_events').get()).docs[0].data().status, 'FAILED');
});

test('pembayaran gagal / kedaluwarsa: tetap FREE, tagihan EXPIRED', async () => {
  const { s, db, seedUser, auth, midSettle, ent } = setup(); await seedUser('u', 'u@x.org');
  const { orderId } = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' });
  const n = midSettle(orderId, 125000, { transaction_status: 'expire', status_code: '407' }); n.signature_key = sign({ ...n });
  await s.handleMidtransNotification(n);
  assert.equal((await db.collection('payments').doc(orderId).get()).data().status, 'EXPIRED');
  assert.ok(!(await ent('u')) || (await ent('u')).tier === 'FREE');
  // bayar ulang (retry) dengan tagihan baru → aktif
  const r2 = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' });
  await s.handleMidtransNotification(midSettle(r2.orderId, 125000)); assert.equal((await ent('u')).tier, 'PRO');
});

test('upgrade bulanan → tahunan ditumpuk setelah periode berjalan', async () => {
  const { s, db, clock, seedUser, auth, midSettle, ent } = setup(); await seedUser('u', 'u@x.org');
  const a = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' }); await s.handleMidtransNotification(midSettle(a.orderId, 125000));
  clock.t += 10 * DAY;
  const b = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_YEARLY' }); await s.handleMidtransNotification(midSettle(b.orderId, 499000));
  const e = await ent('u'); assert.equal(e.planCode, 'PRO_YEARLY'); assert.equal(e.accessUntil, L.addMonths(L.addMonths(T0, 1), 12));
  const evs = (await db.collection('subscription_events').get()).docs.map(d => d.data().type); assert.ok(evs.includes('subscription_upgraded')); assert.ok(evs.includes('subscription_renewed'));
});

test('pembatalan: PRO tetap sampai akhir periode, lalu turun ke FREE', async () => {
  const { s, db, clock, seedUser, auth, midSettle, ent } = setup(); await seedUser('u', 'u@x.org');
  const a = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' }); await s.handleMidtransNotification(midSettle(a.orderId, 125000));
  clock.t += 5 * DAY; const r = await s.cancelWeb(auth('u', 'u@x.org'));
  assert.equal(r.status, 'CANCELED'); let e = await ent('u'); assert.equal(e.tier, 'PRO'); assert.equal(e.autoRenew, false);
  clock.t = L.addMonths(T0, 1) + 1000; await s.sweep(); e = await ent('u'); assert.equal(e.tier, 'FREE');
  const notes = (await db.collection('notifications').get()).docs.map(d => d.data().body);
  assert.ok(notes.some(b => /dibatalkan.*sampai/.test(b))); assert.ok(notes.some(b => /sudah berakhir/.test(b)));
});

test('perpanjangan manual: pengingat H-7, masa tenggang, lalu kedaluwarsa; bayar saat tenggang menyambung periode', async () => {
  const { s, db, clock, seedUser, auth, midSettle, ent } = setup(); await seedUser('u', 'u@x.org');
  const a = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' }); await s.handleMidtransNotification(midSettle(a.orderId, 125000));
  const end = L.addMonths(T0, 1);
  clock.t = end - 6 * DAY; let r = await s.sweep(); assert.equal(r.reminders, 1); r = await s.sweep(); assert.equal(r.reminders, 0, 'pengingat tidak dobel');
  clock.t = end + 3600e3; await s.sweep(); let e = await ent('u'); assert.equal(e.status, 'GRACE_PERIOD'); assert.equal(e.tier, 'PRO');
  const b = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' }); await s.handleMidtransNotification(midSettle(b.orderId, 125000));
  e = await ent('u'); assert.equal(e.status, 'ACTIVE'); assert.equal(e.accessUntil, L.addMonths(end, 1), 'periode baru dihitung dari akhir periode lama');
  // tanpa pembayaran: tenggang 3 hari lalu FREE
  clock.t = L.addMonths(end, 1) + 1000; await s.sweep(); assert.equal((await ent('u')).status, 'GRACE_PERIOD');
  clock.t = L.addMonths(end, 1) + 3 * DAY + 1000; await s.sweep(); assert.equal((await ent('u')).tier, 'FREE');
  const evs = (await db.collection('subscription_events').get()).docs.map(d => d.data().type);
  for (const t of ['grace_period_started', 'grace_period_ended', 'subscription_expired', 'renewal_reminder_sent']) assert.ok(evs.includes(t), t);
});

test('refund penuh mencabut PRO dan tercatat', async () => {
  const { s, db, seedUser, auth, midSettle, ent } = setup(); await seedUser('u', 'u@x.org');
  const a = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' }); await s.handleMidtransNotification(midSettle(a.orderId, 125000));
  const n = midSettle(a.orderId, 125000, { transaction_status: 'refund', status_code: '200', refund_amount: '125000.00' }); await s.handleMidtransNotification(n);
  const p = (await db.collection('payments').doc(a.orderId).get()).data(); assert.equal(p.status, 'REFUNDED'); assert.equal(p.refundAmount, 125000);
  assert.equal((await ent('u')).tier, 'FREE');
});

test('tagihan tertunda kedaluwarsa otomatis oleh sweep', async () => {
  const { s, db, clock, seedUser, auth } = setup(); await seedUser('u', 'u@x.org');
  const a = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' }); clock.t += 26 * 36e5; await s.sweep();
  assert.equal((await db.collection('payments').doc(a.orderId).get()).data().status, 'EXPIRED');
});

test('kode promo diverifikasi di server', async () => {
  const { s, db, seedUser, auth } = setup(); await seedUser('u', 'u@x.org');
  await assert.rejects(s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_YEARLY', promoCode: 'HEMAT' }), { code: 'invalid-argument' });
  const cfg = { ...DEFAULT_CONFIG, enforce: true, promo: { enabled: true, codes: { HEMAT: { percent: 20, planCodes: ['PRO_YEARLY'], active: true } } } };
  await db.collection('billing_config').doc('main').set(cfg);
  const r = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_YEARLY', promoCode: 'hemat' }); assert.equal(r.amount, 399200);
  await assert.rejects(s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY', promoCode: 'HEMAT' }), { code: 'invalid-argument' });
});

function playSub(state, { exp, autoRenew = true, base = 'monthly', order = 'GPA.1', acct, ack = 'ACKNOWLEDGEMENT_STATE_PENDING', linked } = {}) {
  return { subscriptionState: state, latestOrderId: order, acknowledgementState: ack, startTime: new Date(T0).toISOString(), linkedPurchaseToken: linked,
    externalAccountIdentifiers: acct ? { obfuscatedExternalAccountId: acct } : undefined,
    lineItems: [{ productId: 'washly_pro', expiryTime: new Date(exp).toISOString(), autoRenewingPlan: { autoRenewEnabled: autoRenew }, offerDetails: { basePlanId: base } }] };
}

test('Google Play: token harus milik akun ini; berhasil → PRO, acknowledge, transaksi tercatat; sinkron lintas perangkat', async () => {
  const { s, db, play, seedUser, auth, ent } = setup(); await seedUser('a', 'a@x.org'); await seedUser('b', 'b@x.org');
  play.subs.TK1 = playSub('SUBSCRIPTION_STATE_ACTIVE', { exp: T0 + 30 * DAY, acct: accountIdFor('a') });
  await assert.rejects(s.playVerify(auth('b', 'b@x.org'), { purchaseToken: 'TK1' }), { code: 'permission-denied' });
  await assert.rejects(s.playVerify(auth('a', 'a@x.org'), { purchaseToken: 'NOPE' }), { code: 'failed-precondition' });
  const r = await s.playVerify(auth('a', 'a@x.org'), { purchaseToken: 'TK1', productId: 'washly_pro' });
  assert.equal(r.status, 'ACTIVE'); assert.deepEqual(play.acks, ['TK1']);
  const e = await ent('a'); assert.equal(e.tier, 'PRO'); assert.equal(e.provider, 'google_play');
  const pays = (await db.collection('payments').get()).docs.map(d => d.data()); assert.equal(pays.length, 1); assert.equal(pays[0].amount, 125000);
  // restore di perangkat lain oleh akun yang sama: ok; oleh akun lain: ditolak
  await s.playVerify(auth('a', 'a@x.org'), { purchaseToken: 'TK1' });
  assert.equal((await db.collection('payments').get()).docs.length, 1, 'restore tidak membuat transaksi ganda');
  await assert.rejects(s.playVerify(auth('b', 'b@x.org'), { purchaseToken: 'TK1' }), { code: 'permission-denied' });
  // token tidak pernah disimpan di koleksi yang bisa dibaca pengguna
  const sub = (await db.collection('subscriptions').get()).docs[0].data(); assert.ok(!JSON.stringify(sub).includes('TK1'));
});

test('Google Play RTDN: dibatalkan (tetap PRO), tenggang, kedaluwarsa, duplikat, refund (voided), perpanjangan', async () => {
  const { s, db, play, clock, seedUser, auth, ent } = setup(); await seedUser('a', 'a@x.org');
  play.subs.TK = playSub('SUBSCRIPTION_STATE_ACTIVE', { exp: T0 + 30 * DAY, acct: accountIdFor('a') });
  await s.playVerify(auth('a', 'a@x.org'), { purchaseToken: 'TK' });
  const note = (type) => ({ subscriptionNotification: { notificationType: type, purchaseToken: 'TK', subscriptionId: 'washly_pro' } });
  play.subs.TK = playSub('SUBSCRIPTION_STATE_ACTIVE', { exp: T0 + 60 * DAY, order: 'GPA.1..0', acct: accountIdFor('a'), ack: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED' });
  clock.t = T0 + 30 * DAY; await s.handleRtdn('m1', note(2));
  assert.equal((await db.collection('payments').get()).docs.length, 2, 'perpanjangan = transaksi baru');
  assert.equal((await s.handleRtdn('m1', note(2))).duplicate, true);
  play.subs.TK = playSub('SUBSCRIPTION_STATE_ACTIVE', { exp: T0 + 60 * DAY, order: 'GPA.1..0', autoRenew: false, acct: accountIdFor('a'), ack: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED' });
  await s.handleRtdn('m2', note(3)); let e = await ent('a'); assert.equal(e.status, 'CANCELED'); assert.equal(e.tier, 'PRO');
  play.subs.TK = playSub('SUBSCRIPTION_STATE_IN_GRACE_PERIOD', { exp: T0 + 63 * DAY, order: 'GPA.1..0', acct: accountIdFor('a'), ack: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED' });
  clock.t = T0 + 61 * DAY; await s.handleRtdn('m3', note(6)); e = await ent('a'); assert.equal(e.status, 'GRACE_PERIOD'); assert.equal(e.tier, 'PRO');
  play.subs.TK = playSub('SUBSCRIPTION_STATE_ON_HOLD', { exp: T0 + 61 * DAY, order: 'GPA.1..0', acct: accountIdFor('a'), ack: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED' });
  clock.t = T0 + 64 * DAY; await s.handleRtdn('m4', note(5)); e = await ent('a'); assert.equal(e.tier, 'FREE'); assert.equal(e.status, 'FREE');
  await s.handleRtdn('m5', { voidedPurchaseNotification: { purchaseToken: 'TK', orderId: 'GPA.1..0' } });
  const p = (await db.collection('payments').doc('play_GPA.1..0').get()).data(); assert.equal(p.status, 'REFUNDED');
  assert.equal((await s.handleRtdn('m6', { subscriptionNotification: { notificationType: 4, purchaseToken: 'UNKNOWN' } })).ignored, 'unlinked');
});

test('Google Play: upgrade (linkedPurchaseToken) menonaktifkan langganan lama', async () => {
  const { s, db, play, seedUser, auth, ent } = setup(); await seedUser('a', 'a@x.org');
  play.subs.OLD = playSub('SUBSCRIPTION_STATE_ACTIVE', { exp: T0 + 30 * DAY, acct: accountIdFor('a') }); await s.playVerify(auth('a', 'a@x.org'), { purchaseToken: 'OLD' });
  play.subs.NEW = playSub('SUBSCRIPTION_STATE_ACTIVE', { exp: T0 + 365 * DAY, base: 'yearly', order: 'GPA.2', acct: accountIdFor('a'), linked: 'OLD' }); await s.playVerify(auth('a', 'a@x.org'), { purchaseToken: 'NEW' });
  const old = (await db.collection('subscriptions').doc('play_' + sha256('OLD').slice(0, 40)).get()).data(); assert.equal(old.status, 'EXPIRED');
  assert.equal((await ent('a')).planCode, 'PRO_YEARLY');
});

test('admin: hanya email admin terverifikasi; pemberian manual wajib alasan & tercatat; langganan berbayar tidak bisa dicabut manual', async () => {
  const { s, db, seedUser, auth, midSettle, ent } = setup(); await seedUser('u', 'u@x.org'); await seedUser('boss', 'boss@x.org');
  await assert.rejects(s.adminMetrics(auth('u', 'u@x.org'), {}), { code: 'permission-denied' });
  await assert.rejects(s.adminMetrics(auth('boss', 'boss@x.org', false), {}), { code: 'permission-denied' });
  await assert.rejects(s.adminGrant(auth('u', 'u@x.org'), { uid: 'u', planCode: 'PRO_MONTHLY', months: 1, reason: 'saya sendiri' }), { code: 'permission-denied' });
  await assert.rejects(s.adminSaveConfig(auth('u', 'u@x.org'), { config: DEFAULT_CONFIG }), { code: 'permission-denied' });
  const A = auth('boss', 'boss@x.org');
  await assert.rejects(s.adminGrant(A, { uid: 'u', planCode: 'PRO_MONTHLY', months: 1, reason: '' }), { code: 'invalid-argument' });
  const g = await s.adminGrant(A, { uid: 'u', planCode: 'PRO_MONTHLY', months: 2, reason: 'Hadiah relawan lapangan' });
  assert.equal((await ent('u')).tier, 'PRO');
  const aud = (await db.collection('admin_audit').get()).docs.map(d => d.data()); assert.equal(aud[0].actorEmail, 'boss@x.org'); assert.equal(aud[0].reason, 'Hadiah relawan lapangan');
  await s.adminRevoke(A, { subscriptionId: g.subscriptionId, reason: 'Salah pemberian' }); assert.equal((await ent('u')).tier, 'FREE');
  const c = await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' }); await s.handleMidtransNotification(midSettle(c.orderId, 125000));
  await assert.rejects(s.adminRevoke(A, { subscriptionId: 'web_u', reason: 'coba cabut' }), { code: 'failed-precondition' });
  const users = await s.adminUsers(A, { q: 'u@x' }); assert.equal(users[0].tier, 'PRO');
  const det = await s.adminUserDetail(A, { uid: 'u' }); assert.ok(det.payments.length >= 1); assert.ok(!JSON.stringify(det).includes('snapToken'));
});

test('admin: ubah harga tanpa deploy — tervalidasi & dipakai checkout berikutnya', async () => {
  const { s, seedUser, auth } = setup(); await seedUser('u', 'u@x.org');
  const A = auth('boss', 'boss@x.org'); const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG)); cfg.plans.PRO_MONTHLY.price = 99000; cfg.enforce = true;
  await s.adminSaveConfig(A, { config: cfg, reason: 'Harga peluncuran' });
  assert.equal((await s.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' })).amount, 99000);
  cfg.plans.PRO_MONTHLY.price = 5; await assert.rejects(s.adminSaveConfig(A, { config: cfg }), { code: 'invalid-argument' });
});

test('metrik: MRR dinormalisasi, pending bukan pendapatan, refund dikurangi, ARPPU, konversi, churn', () => {
  const cfg = DEFAULT_CONFIG; const to = T0 + 30 * DAY, from = T0;
  const users = [{ uid: 'a', createdAt: T0 - DAY }, { uid: 'b', createdAt: T0 - DAY }, { uid: 'c', createdAt: T0 - DAY }, { uid: 'd', createdAt: T0 - DAY }];
  const subs = [
    { userId: 'a', provider: 'midtrans', planCode: 'PRO_MONTHLY', status: 'ACTIVE', currentPeriodEnd: to + 10 * DAY },
    { userId: 'b', provider: 'google_play', planCode: 'PRO_YEARLY', status: 'CANCELED', currentPeriodEnd: to + 100 * DAY },
    { userId: 'c', provider: 'admin', planCode: 'PRO_MONTHLY', status: 'ACTIVE', currentPeriodEnd: to + 10 * DAY },
  ];
  const payments = [
    { userId: 'a', provider: 'midtrans', planCode: 'PRO_MONTHLY', amount: 125000, status: 'PAID', paidAt: T0 + DAY, createdAt: T0 + DAY },
    { userId: 'b', provider: 'google_play', planCode: 'PRO_YEARLY', amount: 499000, status: 'REFUNDED', paidAt: T0 + 2 * DAY, createdAt: T0 + 2 * DAY, refundedAt: T0 + 3 * DAY, refundAmount: 499000 },
    { userId: 'd', provider: 'midtrans', planCode: 'PRO_YEARLY', amount: 499000, status: 'PENDING', createdAt: T0 + 4 * DAY },
    { userId: 'd', provider: 'midtrans', planCode: 'PRO_MONTHLY', amount: 125000, status: 'FAILED', createdAt: T0 + 5 * DAY },
  ];
  const m = computeMetrics({ users, subs, payments, events: [{ type: 'subscription_expired', at: T0 + 5 * DAY }] }, cfg, { from, to, granularity: 'week' });
  assert.equal(m.overview.mrr, Math.round(125000 + 499000 / 12)); assert.equal(m.overview.committedMrr, 125000); assert.equal(m.overview.arr, m.overview.mrr * 12);
  assert.equal(m.current.revenueGross, 624000); assert.equal(m.current.refunds, 499000); assert.equal(m.current.revenueNet, 125000);
  assert.equal(m.current.pendingAmount, 499000); assert.equal(m.current.failedCount, 1); assert.equal(m.current.arppu, Math.round(125000 / 2));
  assert.equal(m.current.converted, 2); assert.equal(m.current.eligible, 4); assert.equal(m.overview.proUsers, 3); assert.equal(m.overview.freeUsers, 1);
  assert.ok(m.series.length >= 4); assert.equal(m.series.reduce((a, b) => a + b.revenue, 0), 624000);
});

test('transfer manual: tagihan nominal unik → bukti → admin konfirmasi → PRO; bukti saja tidak mengaktifkan', async () => {
  const { s, db, seedUser, auth, ent } = setup(); await seedUser('u', 'u@x.org'); await seedUser('v', 'v@x.org');
  await assert.rejects(s.createManualOrder(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' }), { code: 'failed-precondition' }); // belum dibuka
  const A = auth('boss', 'boss@x.org'); await seedUser('boss', 'boss@x.org');
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG)); cfg.enforce = true; cfg.manual = { enabled: true, bankName: 'BRI', accountNumber: '1234 5678', accountName: 'WASHLY', hours: 72 };
  await s.adminSaveConfig(A, { config: cfg, reason: 'Buka transfer manual' });
  const o = await s.createManualOrder(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' });
  assert.ok(o.amount > 125000 && o.amount < 125500 && o.uniqueCode >= 1, 'nominal unik');
  assert.equal((await s.createManualOrder(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' })).orderId, o.orderId, 'tagihan terbuka dipakai ulang');
  await assert.rejects(s.submitManualProof(auth('v', 'v@x.org'), { orderId: o.orderId, senderName: 'V' }), { code: 'not-found' }); // bukan pemilik
  await assert.rejects(s.submitManualProof(auth('u', 'u@x.org'), { orderId: o.orderId, senderName: 'U', image: 'javascript:alert(1)' }), { code: 'invalid-argument' });
  await s.submitManualProof(auth('u', 'u@x.org'), { orderId: o.orderId, senderName: 'Budi', senderBank: 'BCA', image: 'data:image/png;base64,AAAA' });
  assert.ok(!(await ent('u')) || (await ent('u')).tier === 'FREE', 'bukti transfer saja TIDAK mengaktifkan PRO');
  const notes = (await db.collection('notifications').get()).docs.map(d => d.data()); assert.ok(notes.some(n => n.toEmail === 'boss@x.org' && /Konfirmasi transfer/.test(n.title)));
  await assert.rejects(s.adminManualList(auth('u', 'u@x.org'), {}), { code: 'permission-denied' });
  await assert.rejects(s.adminManualDecide(auth('u', 'u@x.org'), { orderId: o.orderId, decision: 'approve' }), { code: 'permission-denied' });
  const list = await s.adminManualList(A, {}); assert.equal(list[0].id, o.orderId); assert.equal(list[0].proofData.senderName, 'Budi');
  await s.adminManualDecide(A, { orderId: o.orderId, decision: 'approve' });
  const e = await ent('u'); assert.equal(e.tier, 'PRO'); assert.equal(e.provider, 'manual');
  const p = (await db.collection('payments').doc(o.orderId).get()).data(); assert.equal(p.status, 'PAID'); assert.equal(p.confirmedByEmail, 'boss@x.org');
  await assert.rejects(s.adminManualDecide(A, { orderId: o.orderId, decision: 'approve' }), { code: 'failed-precondition' }); // tidak dobel
  assert.ok((await db.collection('admin_audit').get()).docs.some(d => d.data().action === 'manual_confirm'));
  // ditolak: tetap FREE, pengguna diberi tahu alasannya
  const o2 = await s.createManualOrder(auth('v', 'v@x.org'), { planCode: 'PRO_YEARLY' });
  await assert.rejects(s.adminManualDecide(A, { orderId: o2.orderId, decision: 'reject', reason: '' }), { code: 'invalid-argument' });
  await s.adminManualDecide(A, { orderId: o2.orderId, decision: 'reject', reason: 'Dana belum masuk ke rekening' });
  assert.ok(!(await ent('v')) || (await ent('v')).tier === 'FREE');
  assert.ok((await db.collection('notifications').get()).docs.some(d => d.data().toEmail === 'v@x.org' && /Dana belum masuk/.test(d.data().body)));
});

test('transfer manual: konfigurasi divalidasi & tagihan kedaluwarsa setelah batas jam', async () => {
  const bad = JSON.parse(JSON.stringify(DEFAULT_CONFIG)); bad.manual = { enabled: true }; assert.equal(validateConfig(bad).ok, false);
  bad.manual = { enabled: true, qris: 'https://evil/x.png' }; assert.equal(validateConfig(bad).ok, false);
  const { s, db, clock, seedUser, auth } = setup(); await seedUser('u', 'u@x.org'); await seedUser('boss', 'boss@x.org');
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG)); cfg.manual = { enabled: true, bankName: 'BRI', accountNumber: '1', accountName: 'W', hours: 24 };
  await s.adminSaveConfig(auth('boss', 'boss@x.org'), { config: cfg, reason: 'uji' });
  const o = await s.createManualOrder(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' });
  clock.t += 26 * 36e5; await s.sweep();
  assert.equal((await db.collection('payments').doc(o.orderId).get()).data().status, 'EXPIRED');
});

test('Virtual Account: nomor VA tampil di aplikasi; lunas lewat webhook → PRO otomatis; tagihan terbuka dipakai ulang', async () => {
  const { s, db, mid, seedUser, auth, midSettle, ent } = setup(); await seedUser('u', 'u@x.org');
  await assert.rejects(s.createVaCharge(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY', bank: 'bank-palsu' }), { code: 'invalid-argument' });
  const r = await s.createVaCharge(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY', bank: 'bni' });
  assert.equal(r.va.number, '123453'); assert.equal(mid.charged[0].payment_type, 'bank_transfer'); assert.equal(mid.charged[0].transaction_details.gross_amount, 125000);
  assert.equal((await s.createVaCharge(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY', bank: 'bni' })).orderId, r.orderId);
  const m = await s.createVaCharge(auth('u', 'u@x.org'), { planCode: 'PRO_YEARLY', bank: 'mandiri' }); assert.equal(m.va.billKey, '7001234'); assert.equal(m.va.billerCode, '70012');
  assert.equal((await s.createVaCharge(auth('u', 'u@x.org'), { planCode: 'PRO_YEARLY', bank: 'permata' })).va.number, '8562000111');
  assert.ok(!(await ent('u')), 'belum dibayar → belum PRO');
  await s.handleMidtransNotification(midSettle(r.orderId, 125000, { payment_type: 'bank_transfer' }));
  assert.equal((await ent('u')).tier, 'PRO');
  assert.equal((await db.collection('payments').doc(r.orderId).get()).data().status, 'PAID');
});

test('Sandbox Midtrans: hanya admin yang boleh membuat transaksi (cegah PRO gratis lewat simulator)', async () => {
  const db = makeDb(); const auth = (uid, email) => ({ uid, token: { email, email_verified: true } });
  for (const [u, e] of [['u', 'u@x.org'], ['boss', 'boss@x.org']]) await db.collection('users').doc(u).set({ email: e, name: u, status: 'approved' });
  const sv = makeService({ db, now: () => T0, adminEmails: ['boss@x.org'], midtrans: { serverKey: SERVER_KEY, isProduction: false,
    createSnap: async (p) => ({ token: 't', redirect_url: 'https://pay/x' }), charge: async (p) => ({ status_code: '201', va_numbers: [{ va_number: '111' }] }), getStatus: async () => null } });
  await assert.rejects(sv.createVaCharge(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY', bank: 'bni' }), { code: 'failed-precondition' });
  await assert.rejects(sv.createCheckout(auth('u', 'u@x.org'), { planCode: 'PRO_MONTHLY' }), { code: 'failed-precondition' });
  assert.equal((await sv.createVaCharge(auth('boss', 'boss@x.org'), { planCode: 'PRO_MONTHLY', bank: 'bni' })).va.number, '111');
  assert.ok((await sv.createCheckout(auth('boss', 'boss@x.org'), { planCode: 'PRO_MONTHLY' })).redirectUrl);
});

test('Midtrans 2026: notifikasi bertanda tangan Signature Secret Key diterima; kunci lain ditolak; transaksi sandbox tidak dihitung pendapatan', async () => {
  const db = makeDb(); const SIG = 'sig-secret-XYZ'; const st = {};
  await db.collection('users').doc('boss').set({ email: 'boss@x.org', name: 'Boss', status: 'approved', createdAt: T0 });
  const sv = makeService({ db, now: () => T0, adminEmails: ['boss@x.org'], midtrans: { serverKey: 'SB-Mid-server-API', signatureKeys: [SIG, 'SB-Mid-server-API'], isProduction: false,
    charge: async () => ({ status_code: '201', va_numbers: [{ va_number: '9' }] }), getStatus: async (id) => st[id] } });
  const A = { uid: 'boss', token: { email: 'boss@x.org', email_verified: true } };
  const r = await sv.createVaCharge(A, { planCode: 'PRO_MONTHLY', bank: 'bni' });
  const n = { order_id: r.orderId, status_code: '200', gross_amount: '125000.00', transaction_status: 'settlement', transaction_id: 'x', payment_type: 'bank_transfer', settlement_time: '2026-01-10 10:00:00' }; st[r.orderId] = n;
  const bad = { ...n, signature_key: crypto.createHash('sha512').update(n.order_id + n.status_code + n.gross_amount + 'kunci-lain').digest('hex') };
  await assert.rejects(sv.handleMidtransNotification(bad), { code: 'permission-denied' });
  await sv.handleMidtransNotification({ ...n, signature_key: crypto.createHash('sha512').update(n.order_id + n.status_code + n.gross_amount + SIG).digest('hex') });
  assert.equal((await db.collection('entitlements').doc('boss').get()).data().tier, 'PRO');
  const m = await sv.adminMetrics(A, { from: T0 - 864e5, to: T0 + 864e5 });
  assert.equal(m.current.revenueGross, 0, 'sandbox bukan pendapatan'); assert.equal(m.overview.mrr, 0);
});

test('Pengaturan Midtrans dari aplikasi: hanya admin, format & lingkungan divalidasi, kunci diuji ke Midtrans, kunci tidak pernah dikembalikan; transaksi memakai kunci baru', async () => {
  const db = makeDb(); const made = [];
  const factory = (o) => { made.push(o); return { serverKey: o.serverKey, signatureKeys: [o.signatureKey, o.serverKey].filter(Boolean), isProduction: o.isProduction,
    ping: async () => o.serverKey.endsWith('SALAH1234') || (o.serverKey.endsWith('SBNEW1234') && o.isProduction) ? { ok: false, unauthorized: true } : { ok: true, code: '404' },
    charge: async () => ({ status_code: '201', va_numbers: [{ va_number: 'VA-' + o.serverKey.slice(-4) }] }), getStatus: async () => null }; };
  await db.collection('users').doc('boss').set({ email: 'boss@x.org', name: 'Boss', status: 'approved' });
  await db.collection('users').doc('u').set({ email: 'u@x.org', name: 'U', status: 'approved' });
  const sv = makeService({ db, now: () => T0, adminEmails: ['boss@x.org'], midtrans: { serverKey: 'NOT_CONFIGURED', isProduction: false, getStatus: async () => null }, midtransFactory: factory });
  const A = { uid: 'boss', token: { email: 'boss@x.org', email_verified: true } }, U = { uid: 'u', token: { email: 'u@x.org', email_verified: true } };
  await assert.rejects(sv.adminSetMidtrans(U, { serverKey: 'SB-Mid-server-ABCDEFGH12', mode: 'sandbox' }), { code: 'permission-denied' });
  await assert.rejects(sv.adminSetMidtrans(A, { serverKey: 'Mid-client-ABCDEFGH12', mode: 'sandbox' }), { code: 'invalid-argument' });
  await assert.rejects(sv.adminSetMidtrans(A, { serverKey: 'Mid-server-ABCDEFGH12', mode: 'sandbox' }), { code: 'invalid-argument' }); // kunci Production di mode Sandbox
  await assert.rejects(sv.adminSetMidtrans(A, { serverKey: 'SB-Mid-server-SALAH1234', mode: 'sandbox' }), { code: 'failed-precondition' }); // ditolak Midtrans
  await assert.rejects(sv.adminSetMidtrans(A, { serverKey: 'Mid-server-SBNEW1234', mode: 'production' }), (e) => e.code === 'failed-precondition' && /kunci Sandbox/.test(e.message)); // kunci Sandbox format baru di mode Production
  const r = await sv.adminSetMidtrans(A, { serverKey: 'SB-Mid-server-BENAR9999', signatureKey: 'Mid-server-SIGNATURE77', mode: 'sandbox' });
  assert.equal(r.serverKeyHint, '…9999'); assert.ok(!JSON.stringify(r).includes('BENAR'));
  const g = await sv.adminGetMidtrans(A); assert.equal(g.configured, true); assert.ok(!JSON.stringify(g).includes('BENAR') && !JSON.stringify(g).includes('SIGNATURE'));
  const pub = (await db.collection('billing_config').doc('main').get()).data(); assert.ok(!JSON.stringify(pub).includes('BENAR')); assert.equal(pub.midtrans.mode, 'sandbox');
  assert.equal(pub.enforce, true, 'konfigurasi baru tetap membatasi FREE'); assert.ok(pub.plans && pub.plans.PRO_MONTHLY, 'konfigurasi lengkap');
  assert.ok(!JSON.stringify((await db.collection('admin_audit').get()).docs.map(d => d.data())).includes('BENAR9999'), 'audit tanpa kunci utuh');
  const va = await sv.createVaCharge(A, { planCode: 'PRO_MONTHLY', bank: 'bni' }); assert.equal(va.va.number, 'VA-9999', 'memakai kunci yang disimpan admin');
  await assert.rejects(sv.createVaCharge(U, { planCode: 'PRO_MONTHLY', bank: 'bni' }), { code: 'failed-precondition' }); // sandbox: hanya admin
  // format kunci baru / tersalin dengan spasi & baris baru: dibersihkan, lalu diuji ke Midtrans (bukan ditolak karena format)
  const r2 = await sv.adminSetMidtrans(A, { serverKey: ' Mid-server-new.Format:Key/AB12\n', signatureKey: ' SigKey_2026.xyz \u200B', mode: 'production' });
  assert.equal(r2.ok !== false, true); assert.equal(made[made.length - 1].serverKey, 'Mid-server-new.Format:Key/AB12'); assert.equal(made[made.length - 1].signatureKey, 'SigKey_2026.xyz');
  await assert.rejects(sv.adminSetMidtrans(A, { serverKey: 'SB-Mid-server-BENAR9999', mode: 'production' }), { code: 'invalid-argument' });
  await assert.rejects(sv.adminSetMidtrans(A, { serverKey: 'Mid-server-ABCDEFGH12', signatureKey: 'Mid-server-ABCDEFGH12', mode: 'production' }), { code: 'invalid-argument' });
});

test('Midtrans: kunci dikenali tetapi Core API 403 → uji lewat Snap, VA aplikasi dimatikan, webhook memakai notifikasi bertanda tangan', async () => {
  const db = makeDb(); const crypto = require('crypto');
  const factory = (o) => ({ serverKey: o.serverKey, signatureKeys: [o.signatureKey, o.serverKey].filter(Boolean), isProduction: o.isProduction,
    ping: async () => ({ ok: false, unauthorized: false, http: 403, code: '403', message: 'forbidden' }), pingSnap: async () => ({ ok: true, http: 400 }),
    getStatus: async () => { throw new Error('Midtrans status 403'); } });
  await db.collection('users').doc('boss').set({ email: 'boss@x.org', name: 'Boss', status: 'approved' });
  const sv = makeService({ db, now: () => T0, adminEmails: ['boss@x.org'], midtrans: { serverKey: 'NOT_CONFIGURED', isProduction: false, getStatus: async () => null }, midtransFactory: factory });
  const A = { uid: 'boss', token: { email: 'boss@x.org', email_verified: true } };
  const r = await sv.adminSetMidtrans(A, { serverKey: 'Mid-server-CORE403KEY', signatureKey: 'SIGKEY-1234567890', mode: 'production' });
  assert.equal(r.coreApi, false);
  const cfg = (await db.collection('billing_config').doc('main').get()).data(); assert.equal(cfg.va.enabled, false); assert.equal(cfg.enforce, true);
  await db.collection('payments').doc('WSH-X1').set({ id: 'WSH-X1', userId: 'boss', subscriptionId: 'web_boss', provider: 'midtrans', planCode: 'PRO_MONTHLY', amount: 125000, listPrice: 125000, currency: 'IDR', status: 'PENDING', createdAt: T0 });
  const n = { order_id: 'WSH-X1', status_code: '200', gross_amount: '125000.00', transaction_status: 'settlement', payment_type: 'bank_transfer', transaction_id: 't1', currency: 'IDR' };
  n.signature_key = crypto.createHash('sha512').update(n.order_id + n.status_code + n.gross_amount + 'SIGKEY-1234567890').digest('hex');
  await sv.handleMidtransNotification(n);
  assert.equal((await db.collection('payments').doc('WSH-X1').get()).data().status, 'PAID');
  await assert.rejects(sv.handleMidtransNotification({ ...n, signature_key: 'x'.repeat(128) }), { code: 'permission-denied' });
});

test('Webhook: notifikasi uji dari dashboard (order tak dikenal Midtrans) diabaikan tanpa error', async () => {
  const { s, db } = setup();
  const n = { order_id: 'test-notif-123', status_code: '200', gross_amount: '10000.00', transaction_status: 'settlement' };
  const r = await s.handleMidtransNotification({ ...n, signature_key: sign(n) });
  assert.equal(r.ignored, 'unknown transaction');
  assert.equal((await db.collection('webhook_events').get()).docs[0].data().status, 'IGNORED');
});

test('migrasi katalog: konfigurasi lama dengan cetak laporan gratis → cetak laporan khusus PRO, pratinjau tetap FREE', () => {
  const old = JSON.parse(JSON.stringify(DEFAULT_CONFIG)); delete old.featuresRev; delete old.features.report_preview; old.features.report_print = { free: true, pro: true };
  const v = validateConfig(old); assert.equal(v.ok, true); assert.equal(v.config.features.report_print.free, false); assert.equal(v.config.features.report_preview.free, true); assert.equal(v.config.featuresRev, 2);
  const v2 = JSON.parse(JSON.stringify(v.config)); v2.features.report_print.free = true; assert.equal(validateConfig(v2).config.features.report_print.free, true, 'admin tetap bisa membuka lagi lewat dasbor');
  const e = L.resolveEntitlement([], v.config, Date.now()); assert.equal(e.features.report_print, false);
});

test('tim proyek: pemilik PRO mencari anggota lewat e-mail; FREE ditolak; e-mail tak terdaftar/nonaktif diberi pesan jelas', async () => {
  const { s, db, seedUser, auth } = setup();
  await seedUser('own', 'own@x.org'); await seedUser('mem', 'mem@x.org'); await seedUser('sus', 'sus@x.org', 'suspended');
  await assert.rejects(s.findProjectMember(auth('own', 'own@x.org'), { email: 'mem@x.org' }), { code: 'permission-denied' }); // FREE
  await db.collection('entitlements').doc('own').set({ tier: 'PRO', accessUntil: T0 + 30 * DAY });
  const r = await s.findProjectMember(auth('own', 'own@x.org'), { email: '  MEM@x.org ' });
  assert.deepEqual({ uid: r.uid, email: r.email, name: r.name }, { uid: 'mem', email: 'mem@x.org', name: 'MEM' });
  assert.equal(r.plan, 'FREE', 'anggota tanpa langganan = FREE');
  await db.collection('entitlements').doc('mem').set({ tier: 'PRO', accessUntil: T0 + 5 * DAY });
  assert.equal((await s.findProjectMember(auth('own', 'own@x.org'), { email: 'mem@x.org' })).plan, 'PRO');
  await assert.rejects(s.findProjectMember(auth('own', 'own@x.org'), { email: 'nobody@x.org' }), { code: 'not-found' });
  await assert.rejects(s.findProjectMember(auth('own', 'own@x.org'), { email: 'sus@x.org' }), { code: 'failed-precondition' });
  await assert.rejects(s.findProjectMember(auth('own', 'own@x.org'), { email: 'bukan-email' }), { code: 'invalid-argument' });
  await db.collection('entitlements').doc('own').set({ tier: 'PRO', accessUntil: T0 - 1 }); // PRO berakhir
  await assert.rejects(s.findProjectMember(auth('own', 'own@x.org'), { email: 'mem@x.org' }), { code: 'permission-denied' });
  assert.equal((await s.findProjectMember(auth('boss', 'boss@x.org'), { email: 'mem@x.org' })).uid, 'mem'); // admin
  await assert.rejects(s.findProjectMember(null, { email: 'mem@x.org' }), { code: 'unauthenticated' });
});

test('hapus akun lewat server: wajib login ulang; menghapus proyek (opsional), profil & akun Auth', async () => {
  const { db } = setup(); const deleted = [];
  const s2 = makeService({ db, now: () => T0, adminEmails: ['boss@x.org'], deleteAuthUser: async (uid) => deleted.push(uid) });
  await db.collection('users').doc('u').set({ email: 'u@x.org', status: 'approved' }); await db.collection('profiles').doc('u').set({ a: 1 });
  for (const id of ['p1', 'p2']) { await db.collection('projects').doc(id).set({ ownerUid: 'u' }); await db.collection('projectData').doc(id).set({ ownerUid: 'u' }); await db.collection('projectNet').doc(id).set({ ownerUid: 'u' }); }
  await db.collection('projects').doc('px').set({ ownerUid: 'v' }); await db.collection('photos').doc('f1').set({ ownerUid: 'u' });
  const a = (secAgo) => ({ uid: 'u', token: { email: 'u@x.org', email_verified: true, auth_time: Math.floor((T0 - secAgo * 1000) / 1000) } });
  await assert.rejects(s2.deleteMyAccount(a(3600), { withProjects: true }), { code: 'failed-precondition' }); // login sudah lama
  assert.ok((await db.collection('projects').doc('p1').get()).exists);
  const r = await s2.deleteMyAccount(a(30), { withProjects: true });
  assert.equal(r.projects, 2); assert.deepEqual(deleted, ['u']);
  for (const [c, id] of [['projects', 'p1'], ['projectData', 'p2'], ['projectNet', 'p1'], ['photos', 'f1'], ['users', 'u'], ['profiles', 'u']]) assert.equal((await db.collection(c).doc(id).get()).exists, false, c + '/' + id);
  assert.ok((await db.collection('projects').doc('px').get()).exists, 'proyek orang lain tidak tersentuh');
});

test('VA: bila Core API menolak charge, server membuat tagihan Snap khusus VA bank itu', async () => {
  const db = makeDb(); let snapReq = null;
  await db.collection('users').doc('u').set({ email: 'u@x.org', name: 'U', status: 'approved' });
  const M = { serverKey: 'Mid-server-X', isProduction: true, signatureKeys: ['k'], charge: async () => { throw new Error('Midtrans charge 403 : forbidden'); },
    createSnap: async (p) => { snapReq = p; return { token: 'tok', redirect_url: 'https://app.midtrans.com/snap/v4/redirection/tok' }; }, getStatus: async () => null };
  const sv = makeService({ db, now: () => T0, adminEmails: ['boss@x.org'], midtrans: M });
  const r = await sv.createVaCharge({ uid: 'u', token: { email: 'u@x.org', email_verified: true } }, { planCode: 'PRO_MONTHLY', bank: 'bni' });
  assert.equal(r.snapFallback, true); assert.match(r.redirectUrl, /midtrans/); assert.deepEqual(snapReq.enabled_payments, ['bni_va']);
  const pd = (await db.collection('payments').doc(r.orderId).get()).data(); assert.equal(pd.status, 'PENDING'); assert.equal(pd.method, 'snap_va_bni'); assert.match(pd.chargeError, /403/);
});

test('Klien Midtrans: charge 403 dengan header override notifikasi diulang tanpa header itu', async () => {
  const { midtransClient } = require('../src/providers');
  const calls = [];
  const fetchImpl = async (url, o) => { calls.push(o.headers); const ok = !o.headers['X-Override-Notification'];
    return { ok, status: ok ? 201 : 403, text: async () => ok ? JSON.stringify({ status_code: '201', va_numbers: [{ va_number: '123' }] }) : '' }; };
  const c = midtransClient({ serverKey: 'Mid-server-X', isProduction: true, notificationUrl: 'https://x.example/hook', fetchImpl });
  const r = await c.charge({ a: 1 });
  assert.equal(r.va_numbers[0].va_number, '123'); assert.equal(calls.length, 2); assert.ok(calls[0]['X-Override-Notification']); assert.ok(!calls[1]['X-Override-Notification']);
});

test('Duitku: admin menyimpan kunci (diuji ke Duitku), pengguna membuat VA, callback bertanda tangan mengaktifkan PRO', async () => {
  const crypto = require('crypto'); const { duitkuClient } = require('../src/providers');
  const db = makeDb(); const calls = []; let statusCode = '01';
  const fetchImpl = async (url, o) => { const b = JSON.parse(o.body); calls.push([url, b]);
    const J = (x) => ({ ok: true, status: 200, text: async () => JSON.stringify(x) });
    if (/getpaymentmethod/.test(url)) return b.merchantcode === 'D1234' ? J({ responseCode: '00', paymentFee: [{ paymentMethod: 'I1', paymentName: 'BNI VA', totalFee: '4000' }, { paymentMethod: 'SP', paymentName: 'ShopeePay QRIS', totalFee: '0' }, { paymentMethod: 'OV', paymentName: 'OVO', totalFee: '0' }] }) : { ok: false, status: 401, text: async () => '{"Message":"Merchant not found"}' };
    if (/inquiry/.test(url)) { assert.equal(b.signature, crypto.createHash('md5').update('D1234' + b.merchantOrderId + b.paymentAmount + 'APIKEY-1234567890abcdef').digest('hex')); return J({ statusCode: '00', reference: 'REF1', vaNumber: '8800123', paymentUrl: 'https://pay/x' }); }
    if (/transactionStatus/.test(url)) return J({ merchantOrderId: b.merchantOrderId, reference: 'REF1', amount: '125000', statusCode });
    throw new Error('url ' + url); };
  const factory = (o) => duitkuClient({ ...o, callbackUrl: 'https://cb', returnUrl: 'https://app/', fetchImpl });
  await db.collection('users').doc('boss').set({ email: 'boss@x.org', name: 'Boss', status: 'approved' });
  await db.collection('users').doc('u').set({ email: 'u@x.org', name: 'U', status: 'approved' });
  const sv = makeService({ db, now: () => Date.now(), adminEmails: ['boss@x.org'], midtrans: { serverKey: 'NOT_CONFIGURED', isProduction: false, getStatus: async () => null }, duitkuFactory: factory });
  const A = { uid: 'boss', token: { email: 'boss@x.org', email_verified: true } }, U = { uid: 'u', token: { email: 'u@x.org', email_verified: true } };
  await assert.rejects(sv.adminSetDuitku(U, { merchantCode: 'D1234', apiKey: 'APIKEY-1234567890abcdef', mode: 'production' }), { code: 'permission-denied' });
  await assert.rejects(sv.adminSetDuitku(A, { merchantCode: 'D9999', apiKey: 'APIKEY-1234567890abcdef', mode: 'production' }), { code: 'failed-precondition' });
  const r = await sv.adminSetDuitku(A, { merchantCode: ' d1234 ', apiKey: 'APIKEY-1234567890abcdef\n', mode: 'production' });
  assert.equal(r.merchantCode, 'D1234'); assert.ok(!JSON.stringify(r).includes('APIKEY-1234567890abcdef'));
  const cfg = (await db.collection('billing_config').doc('main').get()).data(); assert.equal(cfg.gateway, 'duitku');
  assert.deepEqual(cfg.duitku.methods.map(m => [m.code, m.on]), [['I1', true], ['SP', true], ['OV', false]]);
  await assert.rejects(sv.duitkuCharge(U, { planCode: 'PRO_MONTHLY', method: 'I1' }), /belum dibuka/); // belum dibuka untuk umum
  await db.collection('billing_config').doc('main').set({ paymentsPublic: true }, { merge: true });
  await assert.rejects(sv.duitkuCharge(U, { planCode: 'PRO_MONTHLY', method: 'OV' }), { code: 'invalid-argument' }); // metode dimatikan
  const c = await sv.duitkuCharge(U, { planCode: 'PRO_MONTHLY', method: 'I1' });
  assert.equal(c.va.number, '8800123'); assert.equal(c.amount, 125000); assert.equal(c.bank, 'bni');
  assert.equal((await sv.duitkuCharge(U, { planCode: 'PRO_MONTHLY', method: 'I1' })).orderId, c.orderId, 'tagihan terbuka dipakai ulang');
  const sig = (amt) => crypto.createHash('md5').update('D1234' + amt + c.orderId + 'APIKEY-1234567890abcdef').digest('hex');
  await assert.rejects(sv.handleDuitkuCallback({ merchantCode: 'D1234', amount: '125000', merchantOrderId: c.orderId, resultCode: '00', signature: 'f'.repeat(32) }), { code: 'permission-denied' });
  statusCode = '00';
  await sv.handleDuitkuCallback({ merchantCode: 'D1234', amount: '125000', merchantOrderId: c.orderId, resultCode: '00', reference: 'REF1', signature: sig('125000') });
  assert.equal((await db.collection('payments').doc(c.orderId).get()).data().status, 'PAID');
  const ent = (await db.collection('entitlements').doc('u').get()).data(); assert.equal(ent.tier, 'PRO');
  const sub = (await db.collection('subscriptions').doc('web_u').get()).data(); assert.equal(sub.provider, 'duitku');
});

test('Duitku Sandbox: hanya admin & akun uji (sandboxTesters) yang boleh membuat tagihan', async () => {
  const { duitkuClient } = require('../src/providers'); const db = makeDb();
  const fetchImpl = async (url, o) => { const b = JSON.parse(o.body); const J = (x) => ({ ok: true, status: 200, text: async () => JSON.stringify(x) });
    if (/getpaymentmethod/.test(url)) return J({ responseCode: '00', paymentFee: [{ paymentMethod: 'I1', paymentName: 'BNI VA', totalFee: '4000' }] });
    if (/inquiry/.test(url)) return J({ statusCode: '00', reference: 'R', vaNumber: '123' }); throw new Error(url); };
  const sv = makeService({ db, now: () => Date.now(), adminEmails: ['boss@x.org'], midtrans: { serverKey: 'NOT_CONFIGURED', isProduction: false, getStatus: async () => null }, duitkuFactory: (o) => duitkuClient({ ...o, fetchImpl }) });
  for (const [id, e] of [['boss', 'boss@x.org'], ['t', 'uji@x.org'], ['u', 'u@x.org']]) await db.collection('users').doc(id).set({ email: e, name: id, status: 'approved' });
  const au = (id, e) => ({ uid: id, token: { email: e, email_verified: true } });
  await sv.adminSetDuitku(au('boss', 'boss@x.org'), { merchantCode: 'DS123', apiKey: 'SANDBOXKEY-1234567890', mode: 'sandbox' });
  await db.collection('billing_config').doc('main').set({ sandboxTesters: ['uji@x.org'] }, { merge: true });
  assert.equal((await sv.duitkuCharge(au('t', 'uji@x.org'), { planCode: 'PRO_MONTHLY', method: 'I1' })).va.number, '123');
  await assert.rejects(sv.duitkuCharge(au('u', 'u@x.org'), { planCode: 'PRO_MONTHLY', method: 'I1' }), /uji coba/);
});
