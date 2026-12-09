import admin from 'firebase-admin';
import { createHash } from 'node:crypto';
import { buildEvents, buildReminders, resolveAudience } from './events.mjs';

const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!raw) { console.error('FIREBASE_SERVICE_ACCOUNT غير موجود في Secrets'); process.exit(1); }
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
const db = admin.firestore();
const fcm = admin.messaging();
const now = Date.now();

const all = async c => (await db.collection(c).get()).docs.map(d => ({ id: d.id, ...d.data() }));
const [users, tasks, onceList, pollList, tokenDocs, cfgSnap] = await Promise.all([all('users'), all('tasks'), all('once'), all('polls').catch(() => []), all('fcmTokens'), db.doc('cfg/main').get()]);
const cfg = cfgSnap.exists ? cfgSnap.data() : {};
const auditList = (await db.collection('audit').where('at', '>', now - 24 * 3600e3).get().catch(() => ({ docs: [] }))).docs.map(d => ({ id: d.id, ...d.data() }));

const tokens = new Map();
for (const t of tokenDocs) {
  if (!t.token || !t.uid) continue;
  if (!tokens.has(t.uid)) tokens.set(t.uid, []);
  tokens.get(t.uid).push({ id: t.id, token: t.token });
}
const stale = new Set();

async function deliver(uid, m) {
  const list = tokens.get(uid) || [];
  if (!list.length) return 0;
  const res = await fcm.sendEachForMulticast({
    tokens: list.map(x => x.token),
    data: { title: String(m.title), body: String(m.body), key: String(m.key || ''), tag: String(m.tag || 'task-chain-push'), url: './' },
    webpush: { headers: { Urgency: 'high', TTL: '86400' } }
  });
  let ok = 0;
  res.responses.forEach((r, i) => {
    if (r.success) ok++;
    else if (/not-registered|invalid-registration|invalid-argument/.test((r.error && r.error.code) || '')) stale.add(list[i].id);
  });
  return ok;
}

// 1) الإشعارات اليدوية من الطابور
const queue = (await db.collection('pushQueue').where('status', '==', 'pending').get()).docs;
for (const d of queue) {
  const q = d.data();
  if (now - (q.at || 0) > 24 * 3600e3) { await d.ref.update({ status: 'expired' }); continue; }
  const uids = resolveAudience(q, users);
  if (!uids) { await d.ref.update({ status: 'rejected', note: 'المرسل غير مخوّل' }); continue; }
  let sent = 0;
  for (const uid of uids) sent += await deliver(uid, { title: q.title, body: q.body, key: 'cu' + d.id, tag: 'cu' + d.id });
  await d.ref.update({ status: 'sent', sentAt: Date.now(), devices: sent });
  console.log('custom', d.id, '->', sent, 'devices');
}

// 2) الإشعارات التلقائية (مع منع التكرار)
const events = buildEvents(users, tasks, cfg, now, onceList, auditList);
const sid = e => createHash('sha1').update(e.uid + '|' + e.key).digest('hex').slice(0, 40);
const refs = events.map(e => db.collection('pushSent').doc(sid(e)));
const exist = new Set();
for (let i = 0; i < refs.length; i += 300) {
  const part = refs.slice(i, i + 300);
  (await db.getAll(...part)).forEach(s => { if (s.exists) exist.add(s.id); });
}
const firstRun = (await db.collection('pushSent').limit(1).get()).empty;
let sentCount = 0;
for (const e of events) {
  const id = sid(e);
  if (exist.has(id) || !(tokens.get(e.uid) || []).length) continue;
  if (!firstRun) { await deliver(e.uid, e); sentCount++; }
  await db.collection('pushSent').doc(id).set({ uid: e.uid, key: e.key, at: Date.now() });
}
console.log('events:', events.length, 'sent:', sentCount, firstRun ? '(أول تشغيل: تسجيل الحالة الحالية فقط)' : '');

// 2b) تذكير دوري بالطلبات المعلّقة (كل cfg.remindMin دقيقة، 0 = إيقاف)
const remMin = +(cfg.remindMin ?? 60);
if (remMin > 0 && users.length) {
  const rem = buildReminders(users, tasks, onceList, cfg, now, pollList);
  const states = await db.getAll(...users.map(u => db.collection('pushRemind').doc(u.id)));
  const appTitle = ((cfg.appName || '').trim()) || 'سلسلة المهام';
  let rsent = 0;
  for (let i = 0; i < users.length; i++) {
    const u = users[i], st = states[i], last = st.exists ? (st.data().lastAt || 0) : 0, text = rem.get(u.id);
    if (!text) { if (last) await st.ref.set({ lastAt: 0 }); continue; }
    if (!last) { await st.ref.set({ lastAt: now }); continue; }
    if (now - last < remMin * 60000 - 60000) continue;
    if (!(tokens.get(u.id) || []).length) continue;
    await deliver(u.id, { title: appTitle, body: '🔔 تذكير: ' + text, key: 'rm' + u.id + ':' + now, tag: 'rm' + u.id });
    await st.ref.set({ lastAt: now });
    rsent++;
  }
  console.log('reminders sent:', rsent);
}

// 3) تنظيف
for (const id of stale) await db.collection('fcmTokens').doc(id).delete().catch(() => {});
const old = await db.collection('pushSent').where('at', '<', now - 30 * 864e5).limit(400).get();
await Promise.all(old.docs.map(d => d.ref.delete()));
const oldQ = await db.collection('pushQueue').where('at', '<', now - 7 * 864e5).limit(200).get();
await Promise.all(oldQ.docs.map(d => d.ref.delete()));
