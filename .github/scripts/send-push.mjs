import admin from 'firebase-admin';
import { createHash } from 'node:crypto';
import { buildEvents, buildReminders, resolveAudience, weekWindow, buildWeekSummary, aucCandidates, isAct } from './events.mjs';

// نسخة موفّرة للقراءات: تشغيلة "فارغة" تكلّف ~3 قراءات فقط، والتشغيلة الكاملة ~25.
// السرعة تتحكم بها من الموقع: cfg.pushInstant (فورية) و cfg.pushTime (زمنية) بالدقائق.

const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!raw) { console.error('FIREBASE_SERVICE_ACCOUNT غير موجود في Secrets'); process.exit(1); }
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
const db = admin.firestore();
const fcm = admin.messaging();
const now = Date.now();
const MIN = 60000, SLACK = 20000;
const all = async c => (await db.collection(c).get()).docs.map(d => ({ id: d.id, ...d.data() }));

// 1) قراءات رخيصة: الحالة + الإعدادات + طابور الإشعارات اليدوية
const [stSnap, cfgSnap, queueSnap] = await Promise.all([
  db.doc('pushState/main').get(),
  db.doc('cfg/main').get(),
  db.collection('pushQueue').where('status', '==', 'pending').get()
]);
const cfg = cfgSnap.exists ? cfgSnap.data() : {};
const queue = queueSnap.docs;

let sent = {}, remind = {}, last = {}, firstRun = false, migrated = false;
if (stSnap.exists) {
  const s = stSnap.data();
  try { sent = JSON.parse(s.sentJson || '{}'); } catch { sent = {}; }
  try { remind = JSON.parse(s.remindJson || '{}'); } catch { remind = {}; }
  last = s.last || {};
} else {
  // ترحيل لمرة واحدة من مجموعة pushSent القديمة (حتى لا يتكرر إرسال ما أُرسل سابقًا)
  const old = await db.collection('pushSent').get();
  firstRun = old.empty;
  old.docs.forEach(d => { sent[d.id] = (d.data().at || now); });
  migrated = true;
}

const iv = Math.max(1, +(cfg.pushInstant ?? 2));
const tv = Math.max(1, +(cfg.pushTime ?? 5));
const due = {
  instant: migrated || !last.instant || now - last.instant >= iv * MIN - SLACK,
  time: migrated || !last.time || now - last.time >= tv * MIN - SLACK
};
if (!queue.length && !due.instant && !due.time) { console.log('لا شيء مستحق الآن'); process.exit(0); }

// 2) بيانات التشغيلة
const users = await all('users');
let tasks = [], onceList = [], pollList = [], auditList = [];
const needEvents = due.instant || due.time;
if (needEvents) {
  [tasks, onceList, pollList] = await Promise.all([all('tasks'), all('once'), all('polls').catch(() => [])]);
  const since = Math.max(now - 24 * 3600e3, (last.instant || 0) - 10 * MIN);
  auditList = (await db.collection('audit').where('at', '>', since).get().catch(() => ({ docs: [] }))).docs.map(d => ({ id: d.id, ...d.data() }));
}

// التوكنات تُقرأ فقط عند وجود شيء يُرسل فعلًا
let tokens = null;
const stale = new Set();
async function loadTokens() {
  if (tokens) return tokens;
  tokens = new Map();
  for (const t of await all('fcmTokens')) {
    if (!t.token || !t.uid) continue;
    if (!tokens.has(t.uid)) tokens.set(t.uid, []);
    tokens.get(t.uid).push({ id: t.id, token: t.token });
  }
  return tokens;
}
async function deliver(uid, m) {
  const list = (await loadTokens()).get(uid) || [];
  if (!list.length) return 0;
  const res = await fcm.sendEachForMulticast({
    tokens: list.map(x => x.token),
    data: { title: String(m.title), body: String(m.body), key: String(m.key || ''), tag: String(m.tag || 'task-chain-push'), url: './' },
    webpush: { headers: { Urgency: 'high', TTL: m.lane === 'time' ? '3600' : '86400' } }
  });
  let ok = 0;
  res.responses.forEach((r, i) => {
    if (r.success) ok++;
    else if (/not-registered|invalid-registration|invalid-argument/.test((r.error && r.error.code) || '')) stale.add(list[i].id);
  });
  return ok;
}

// 3) الإشعارات اليدوية (دائمًا، كل تشغيلة)
for (const d of queue) {
  const q = d.data();
  if (now - (q.at || 0) > 24 * 3600e3) { await d.ref.update({ status: 'expired' }); continue; }
  const uids = resolveAudience(q, users);
  if (!uids) { await d.ref.update({ status: 'rejected', note: 'المرسل غير مخوّل' }); continue; }
  let n = 0;
  for (const uid of uids) n += await deliver(uid, { title: q.title, body: q.body, key: 'cu' + d.id, tag: 'cu' + d.id });
  await d.ref.update({ status: 'sent', sentAt: Date.now(), devices: n });
  console.log('custom', d.id, '->', n, 'devices');
}

// 4) الإشعارات التلقائية للمسارات المستحقة فقط
let changed = false;
if (needEvents) {
  const events = buildEvents(users, tasks, cfg, now, onceList, auditList).filter(e => due[e.lane || 'instant']);
  const sid = e => createHash('sha1').update(e.uid + '|' + e.key).digest('hex').slice(0, 40);
  let sentCount = 0;
  for (const e of events) {
    const id = sid(e);
    if (sent[id]) continue;
    if (!(await hasTokens(e.uid))) continue;
    if (!firstRun) { await deliver(e.uid, e); sentCount++; }
    sent[id] = Date.now();
    changed = true;
  }
  console.log('events:', events.length, 'sent:', sentCount, firstRun ? '(أول تشغيل: تسجيل الحالة الحالية فقط)' : '');

  // تذكير دوري بالطلبات المعلّقة (ضمن المسار الزمني)
  const remMin = +(cfg.remindMin ?? 60);
  if (due.time && remMin > 0 && users.length) {
    const rem = buildReminders(users, tasks, onceList, cfg, now, pollList);
    const appTitle = ((cfg.appName || '').trim()) || 'سلسلة المهام';
    let rsent = 0;
    for (const u of users) {
      const lastAt = remind[u.id] || 0, text = rem.get(u.id);
      if (!text) { if (lastAt) { delete remind[u.id]; changed = true; } continue; }
      if (!lastAt) { remind[u.id] = now; changed = true; continue; }
      if (now - lastAt < remMin * MIN - 60000) continue;
      if (!(await hasTokens(u.id))) continue;
      await deliver(u.id, { title: appTitle, body: '🔔 تذكير: ' + text, key: 'rm' + u.id + ':' + now, tag: 'rm' + u.id });
      remind[u.id] = now; changed = true; rsent++;
    }
    console.log('reminders sent:', rsent);
  }

  // الملخص الأسبوعي التلقائي: مرة واحدة لكل أسبوع، لكل عضو (تسليمات + نقاط الترتيب + المركز)
  if (due.time && cfg.weekSum !== false) {
    const w = weekWindow(now, cfg);
    const hourMs = Math.min(23, Math.max(0, +(cfg.weekSumHour ?? 9))) * 3600e3;
    if (!(cfg.awardDone || {})[w.id] && now >= w.ws + hourMs) {
      const cfgRef = db.doc('cfg/main');
      if (now >= w.ws + 2 * 864e5) {
        // ملخص قديم ما له فايدة: نعلّمه منتهيًا بدون إرسال
        await cfgRef.set({ awardDone: { [w.id]: now } }, { merge: true });
        console.log('weekly summary: stale, skipped', w.id);
      } else {
        const s = buildWeekSummary(users, tasks, onceList, cfg, w.pw, w.ws);
        if (s.awaiting && now < w.ws + 864e5) console.log('weekly summary: waiting for ratings');
        else if (!s.nAct) {
          await cfgRef.set({ awardDone: { [w.id]: now } }, { merge: true });
          console.log('weekly summary: no deliveries, skipped');
        } else {
          // قفل: لا يرسل الملخص إلا جهة واحدة (هذا المرسل أو تطبيق المشرف الاحتياطي)
          const got = await db.runTransaction(async tx => {
            const snap = await tx.get(cfgRef), c = snap.exists ? snap.data() : {};
            if ((c.awardDone || {})[w.id]) return false;
            tx.set(cfgRef, { awardDone: { [w.id]: now } }, { merge: true });
            return true;
          });
          if (got) {
            const title = '📊 ملخص أسبوعك';
            const okIds = [];
            try {
              for (const it of s.items) {
                await deliver(it.uid, { title, body: it.body, key: 'ws' + w.id + ':' + it.uid, tag: 'ws' + it.uid });
                okIds.push(it.uid);
              }
            } catch (e) {
              console.error('weekly summary failed:', e.message);
              if (!okIds.length) await cfgRef.set({ awardDone: { [w.id]: 0 } }, { merge: true }); // نفك القفل لتنعاد المحاولة
            }
            if (okIds.length) await db.collection('pushLog').add({ title, body: 'ملخص أسبوع ' + s.lab + ' (تلقائي)', aud: 'members', n: okIds.length, uids: okIds, kind: 'weeksum', by: '', at: now });
            console.log('weekly summary sent to', okIds.length, 'members');
          }
        }
      }
    }
  }

  // الملخص الشهري: أول الشهر عن الشهر اللي قبله، مرة واحدة
  if (due.time && cfg.monthSum !== false) {
    const d = new Date(now), ms = +new Date(d.getFullYear(), d.getMonth(), 1), pm = new Date(d.getFullYear(), d.getMonth() - 1, 1);
    const id = 'ms_' + pm.getFullYear() + '_' + (pm.getMonth() + 1);
    const hourMs = Math.min(23, Math.max(0, +(cfg.weekSumHour ?? 9))) * 3600e3;
    if (!(cfg.awardDone || {})[id] && now >= ms + hourMs) {
      const cfgRef = db.doc('cfg/main');
      const s = buildWeekSummary(users, tasks, onceList, cfg, +pm, ms, false, true);
      if (now >= ms + 3 * 864e5 || !s.nAct) await cfgRef.set({ awardDone: { [id]: now } }, { merge: true });
      else if (s.awaiting && now < ms + 864e5) console.log('monthly summary: waiting for ratings');
      else {
        const got = await db.runTransaction(async tx => {
          const snap = await tx.get(cfgRef), c = snap.exists ? snap.data() : {};
          if ((c.awardDone || {})[id]) return false;
          tx.set(cfgRef, { awardDone: { [id]: now } }, { merge: true });
          return true;
        });
        if (got) {
          const title = '📊 ملخص شهرك', okIds = [];
          try {
            for (const it of s.items) {
              await deliver(it.uid, { title, body: it.body, key: id + ':' + it.uid, tag: 'ms' + it.uid });
              okIds.push(it.uid);
            }
          } catch (e) {
            console.error('monthly summary failed:', e.message);
            if (!okIds.length) await cfgRef.set({ awardDone: { [id]: 0 } }, { merge: true });
          }
          if (okIds.length) await db.collection('pushLog').add({ title, body: 'ملخص شهر ' + s.lab + ' (تلقائي)', aud: 'members', n: okIds.length, uids: okIds, kind: 'monthsum', by: '', at: now });
          console.log('monthly summary sent to', okIds.length, 'members');
        }
      }
    }
  }

  // المزاد الأسبوعي: إعلان الفائز وخصم نقاطه عند انتهاء المدة (نفس منطق التطبيق، ومقفل بحالة المزاد فلا يتكرر)
  if (due.time) {
    const openA = (await db.collection('auctions').where('status', '==', 'open').get().catch(() => ({ docs: [] }))).docs.map(d => ({ id: d.id, ...d.data() }));
    const closedNow = new Set();
    const ptsOf = async uid => (await db.collection('pts').where('uid', '==', uid).get()).docs.reduce((s, d) => s + (+d.data().amt || 0), 0);
    const pendOf = async uid => (await db.collection('orders').where('uid', '==', uid).where('status', '==', 'pending').get()).docs.reduce((s, d) => s + (+d.data().price || 0), 0);
    const holdOf = (uid, skipId) => openA.filter(x => x.id !== skipId && !closedNow.has(x.id) && x.topUid === uid).reduce((s, x) => s + (+x.topAmt || 0), 0);
    let settled = 0;
    for (const a of openA.filter(x => now >= (+x.endsAt || 0)).sort((x, y) => x.endsAt - y.endsAt)) {
      let win = null;
      for (const c of aucCandidates(a)) {
        const u = users.find(x => x.id === c.uid);
        if (!u || !isAct(u)) continue;
        if ((await ptsOf(c.uid)) - (await pendOf(c.uid)) - holdOf(c.uid, a.id) >= c.amt) { win = c; break; }
      }
      const ref = db.doc('auctions/' + a.id);
      const got = await db.runTransaction(async tx => {
        const s = await tx.get(ref), x = s.exists ? s.data() : null;
        if (!x || x.status !== 'open') return false;
        tx.update(ref, { status: 'closed', winner: win ? { uid: win.uid, amt: win.amt } : null, noFund: !win && (a.bids || []).length > 0, settledAt: Date.now() });
        return true;
      });
      if (!got) continue;
      closedNow.add(a.id); settled++;
      if (win) {
        const by = a.by || (users.find(u => u.role === 'admin') || {}).id || '';
        await db.doc('pts/auc_' + a.id).set({ uid: win.uid, amt: -win.amt, reason: 'فوز بمزاد: ' + a.title, kind: 'auction', by, aucId: a.id, at: Date.now() });
        await deliver(win.uid, { title: '🏆 فزت بالمزاد', body: 'فزت بجائزة «' + a.title + '» بمزايدة ' + win.amt + ' نقطة، وتم خصمها من رصيدك.', key: 'auc' + a.id, tag: 'auc' + a.id });
      }
    }
    if (settled) console.log('auctions settled:', settled);
  }
  if (due.instant) last.instant = now;
  if (due.time) last.time = now;
  changed = true;
}
async function hasTokens(uid) { return ((await loadTokens()).get(uid) || []).length > 0; }

// 5) تنظيف دوري (كل 6 ساعات فقط) + حفظ الحالة
if (stale.size || !last.clean || now - last.clean > 6 * 3600e3) {
  for (const id of stale) await db.collection('fcmTokens').doc(id).delete().catch(() => {});
  if (!last.clean || now - last.clean > 6 * 3600e3) {
    const cut = now - 30 * 864e5;
    for (const k of Object.keys(sent)) if ((sent[k] || 0) < cut) delete sent[k];
    const old = await db.collection('pushSent').where('at', '<', cut).limit(400).get();
    await Promise.all(old.docs.map(d => d.ref.delete()));
    const oldQ = await db.collection('pushQueue').where('at', '<', now - 7 * 864e5).limit(200).get();
    await Promise.all(oldQ.docs.map(d => d.ref.delete()));
    last.clean = now; changed = true;
  }
}
if (changed) {
  await db.doc('pushState/main').set({ sentJson: JSON.stringify(sent), remindJson: JSON.stringify(remind), last, v: 2, updatedAt: now });
}
