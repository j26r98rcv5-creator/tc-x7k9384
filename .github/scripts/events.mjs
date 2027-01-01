// منطق الأحداث (نفس شروط check() في index.html) — بدون أي اتصال، لسهولة الاختبار.
const LEG = { tcreate:'tasks', tmeta:'tasks', tedit:'tasks', tdelete:'tasks', tprop:'tasks', madd:'members', mapprove:'members', nrname:'members', mdel:'members', rcrit:'rate', review:'approve' };
export const effPerm = (u, k) => {
  const p = (u && u.perms) || {};
  if (p[k] !== undefined) return !!p[k];
  return LEG[k] ? !!p[LEG[k]] : false;
};
export const isAct = u => !u.status || u.status === 'ok';
export const nameOf = u => (u && ((u.nickname || '').trim() || (u.name || '').trim())) || 'عضو';

export function dur(ms) {
  ms = Math.abs(ms);
  const m = Math.round(ms / 60000);
  if (m >= 1440) { const h = Math.floor(m % 1440 / 60); return Math.floor(m / 1440) + ' يوم ' + (h ? h + ' س' : ''); }
  if (m >= 60) return Math.floor(m / 60) + ' س ' + (m % 60 ? (m % 60) + ' د' : '');
  return m + ' د';
}

const revWait = t => !!(t && t.rev && t.rev.status === 'pending');
const isWk = t => t.handoffDay !== undefined && t.handoffDay !== null;

// يرجع null إذا تعذّر حساب الوقت بدقة (مهام الأيام الأسبوعية بدون handoffAt محفوظ)
function leftMs(t, now) {
  if (isWk(t) && !(t.handoffAt > 0)) return null;
  const base = isWk(t) ? t.handoffAt : (t.startedAt || now);
  const pf = t.pending ? ((t.rev && t.rev.status === 'ok') ? (t.rev.subAt || t.rev.at || t.pending.at || 0) : (t.pending.at || 0)) : 0;
  const frozen = (pf && (!t.pausedAt || pf < t.pausedAt)) ? pf : (t.pausedAt || (revWait(t) && t.rev.at) || now);
  return base + t.durMs - frozen;
}

const vk = uid => String(uid).replace(/[./]/g, '_');
const pollClosed = (p, now) => p.status === 'closed' || (+p.endsAt > 0 && now >= p.endsAt);
const canVotePoll = (p, u) => {
  if (!u || !isAct(u) || u.role === 'admin' || p.by === u.id) return false;
  const a = p.audience || 'all';
  if (a === 'custom') return Array.isArray(p.targetUsers) && p.targetUsers.includes(u.id);
  if (a === 'members') return u.role === 'member';
  if (a === 'sups') return u.role === 'sup';
  return true;
};
const canTakeOnce = (b, u) => {
  if (!u || !isAct(u) || b.by === u.id || u.role === 'admin') return false;
  const a = b.audience || 'all';
  if (a === 'custom') return Array.isArray(b.targetUsers) && b.targetUsers.includes(u.id);
  if (u.role === 'member') return a === 'all' || a === 'everyone';
  if (u.role === 'sup') return a === 'everyone' || a === 'sups';
  return false;
};
const RECENT = 24 * 3600e3;

const ratModes = cfg => { const v = cfg && cfg.ratNotif; return Array.isArray(v) ? v : v === undefined ? ['low'] : v === 'off' ? [] : [v]; };
const ratHit = (x, m) => {
  if (!m.length || !x.undo) return false;
  const u = x.undo, h = u.rn !== undefined, rn = h ? +u.rn : (+u.nv || 0), ro = h ? +u.ro : (+u.old || 0);
  return m.includes('all') || (m.includes('low') && rn < 5 - 1e-9) || (m.includes('drop') && ro > 0 && rn < ro - 1e-9);
};


// ===== تنبيه «أنت التالي»: يحدد التالي في السلسلة (نفس منطق route() في index.html بدون التبديلات المؤجلة) =====
const awayNow = (u, now) => !!(u && u.away && u.away.status === 'ok' && u.away.fromMs && u.away.toMs && now >= u.away.fromMs && now <= u.away.toMs);
export function nextHolder(t, byId, now) {
  const n = t.chain.length;
  if (n < 2) return null;
  const sk = { ...(t.skip || {}) }, csk = { ...(t.cycleSkip || {}) };
  const cur = t.chain[t.idx];
  let ch = t.chain, i = t.idx;
  for (let step = 0; step < n * 2 + 2; step++) {
    i++;
    if (i >= ch.length) {
      if (!t.loop) return null;
      if ((t.nsw || []).length) return null; // تبديلات مؤجلة عند بداية الدورة الجديدة: لا نخمّن
      i = 0; Object.keys(csk).forEach(k => delete csk[k]);
      if (t.base) ch = t.base;
    }
    const u = ch[i];
    if (u === cur) return null;
    if (awayNow(byId.get(u), now)) continue;
    if (csk[u]) continue;
    if ((sk[u] || 0) > 0) { sk[u]--; continue; }
    return u;
  }
  return null;
}

export function buildEvents(users, tasks, cfg, now, once = [], audits = []) {
  const ev = [];
  const act = users.filter(isAct);
  const byId = new Map(users.map(u => [u.id, u]));
  const staff = act.filter(u => u.role === 'admin' || u.role === 'sup');
  const isStaff = u => u && (u.role === 'admin' || u.role === 'sup');
  const appTitle = ((cfg && cfg.appName) || '').trim() || 'سلسلة المهام';
  // lane: 'instant' (أحداث فورية) أو 'time' (قرب انتهاء الوقت / التأخر) — لكلٍّ سرعة فحص مستقلة من إعدادات الموقع
  const push = (uid, key, body, tag, lane = 'instant') => ev.push({ uid, key, title: appTitle, body, tag, lane });

  for (const t of tasks) {
    if (t.deleted || t.duty || t.status !== 'active' || !Array.isArray(t.chain) || !t.chain.length) continue;
    const curId = t.chain[t.idx];
    const cur = byId.get(curId);
    const sid = t.id + ':' + t.startedAt;
    const l = leftMs(t, now);
    const pct = +(cfg.warnPct ?? 20);
    const th = pct > 0 ? Math.min(t.durMs / 2, Math.max(600000, t.durMs * pct / 100)) : 0;

    if (cur && isAct(cur) && !isStaff(cur)) {
      if (t.urgent) push(curId, 'ug' + sid, '⚠️ مهمة عاجلة: ' + t.title, 'ug' + t.id);
      if (l !== null && !t.pausedAt && !revWait(t) && !t.pending && th > 0 && l > 0 && l <= th)
        push(curId, 'wn' + sid, '⏰ باقي ' + dur(l) + ' على انتهاء وقتك في «' + t.title + '» — لا تنسَ التسليم', 'wn' + t.id, 'time');
      push(curId, 'r' + sid, 'وصلتك مهمة: ' + t.title + ' (المدة ' + dur(t.durMs) + ')', 'r' + t.id);
      if (l !== null && !revWait(t) && !t.pending && l < 0) push(curId, 'o' + sid, 'تأخرت في مهمة: ' + t.title, 'o' + t.id, 'time');
    } else if (l !== null && !revWait(t) && !t.pending && l < 0) {
      for (const s of staff) push(s.id, 'o' + sid, 'تأخر ' + nameOf(cur) + ' في مهمة: ' + t.title, 'o' + t.id, 'time');
    }

    // تنبيه مسبق «أنت التالي» قبل وصول الدور بوقت يحدده المالك (cfg.nextMin بالدقائق، 0 = إيقاف، الافتراضي 60)
    const nxMin = +(cfg.nextMin ?? 60);
    if (nxMin > 0 && l !== null && l > 0 && !t.pausedAt && !revWait(t) && !t.pending && cur) {
      const lead = Math.min(nxMin * 60000, t.durMs / 2);
      if (l <= lead) {
        const nid = nextHolder(t, byId, now), nu = nid && byId.get(nid);
        if (nu && isAct(nu) && !isStaff(nu))
          push(nid, 'nx' + sid + ':' + nid, '⏳ أنت التالي في «' + t.title + '»: دورك يبدأ خلال نحو ' + dur(l) + ' (أو أبكر لو سلّم ' + nameOf(cur) + ' قبل). جهّز نفسك.', 'nx' + t.id, 'time');
      }
    }

    if (t.pending && t.pending.to && isAct(byId.get(t.pending.to) || {}))
      push(t.pending.to, 'q' + t.id + ':' + t.pending.at, 'طلب تسليم من ' + nameOf(cur) + ': ' + t.title, 'q' + t.id);

    if (t.rev && t.rev.status === 'pending')
      for (const s of staff) if (s.role === 'admin' || effPerm(s, 'review'))
        push(s.id, 'rv' + t.id + ':' + t.rev.at, nameOf(cur) + ' سلّم «' + t.title + '» وينتظر مراجعتك', 'rv' + t.id);

    if (t.rev && t.rev.status === 'back' && cur && isAct(cur))
      push(curId, 'rb' + t.id + ':' + t.rev.at, 'أُعيدت إليك «' + t.title + '» للتعديل' + (t.rev.reason ? ': ' + t.rev.reason : ''), 'rb' + t.id);
  }

  // ===== المهام العامة (لمرة واحدة) =====
  const pct2 = +(cfg.warnPct ?? 20);
  for (const b of once) {
    const title = b.title || 'مهمة عامة';
    const expired = +b.endsAt > 0 && now >= b.endsAt;
    const mgrIds = [...new Set([...staff.filter(s => s.role === 'admin').map(s => s.id), b.by].filter(id => id && isAct(byId.get(id) || { status: 'x' })))];
    if (b.status === 'open' && !expired && now - (b.createdAt || 0) < RECENT)
      for (const u of act) if (canTakeOnce(b, u))
        push(u.id, 'ob' + b.id, '🎯 مهمة عامة جديدة: ' + title + (b.pts ? ' (' + b.pts + ' نقطة)' : ''), 'ob' + b.id);
    for (const x of (b.takers || [])) {
      const tu = byId.get(x.uid), who = nameOf(tu), tk = b.id + ':' + x.uid;
      if (x.at && now - x.at < RECENT)
        for (const m of mgrIds) if (m !== x.uid) push(m, 'ot' + tk + ':' + x.at, who + ' قبل المهمة العامة «' + title + '»', 'ot' + tk);
      if (x.state === 'review' && x.doneAt && now - x.doneAt < RECENT)
        for (const m of mgrIds) if (m !== x.uid) push(m, 'od' + tk + ':' + x.doneAt, who + ' سلّم إنجاز «' + title + '» وينتظر اعتمادك', 'od' + tk);
      if (x.state === 'paid' && x.paidAt && now - x.paidAt < RECENT && tu && isAct(tu))
        push(x.uid, 'op' + tk + ':' + x.paidAt, '✅ اعتُمد إنجازك في «' + title + '»' + (b.pts ? ' (+' + (b.pts - (x.cut || 0)) + ' نقطة' + (x.cut ? '، خُصم ' + x.cut + ' للتأخير' : '') + ')' : ''), 'op' + tk);
      if (x.state === 'taken' && x.rej && x.rej.at && now - x.rej.at < RECENT && tu && isAct(tu))
        push(x.uid, 'orj' + tk + ':' + x.rej.at, '↩️ رُفض إنجازك في «' + title + '»' + (x.rej.reason ? ': ' + x.rej.reason : ''), 'orj' + tk);
      const bd = +x.dur > 0 ? +x.dur : (+b.durMs || 0);
      if (x.state === 'taken' && bd > 0 && x.at && tu && isAct(tu)) {
        const dl = x.at + bd, left = dl - now;
        const th = pct2 > 0 ? Math.min(bd / 2, Math.max(600000, bd * pct2 / 100)) : 0;
        if (th > 0 && left > 0 && left <= th)
          push(x.uid, 'ow' + tk + ':' + x.at, '⏰ باقي ' + dur(left) + ' على انتهاء وقتك في «' + title + '» — لا تنسَ التسليم', 'ow' + tk, 'time');
        if (left < 0 && -left < RECENT) {
          push(x.uid, 'ol' + tk + ':' + x.at, 'تأخرت في المهمة العامة: ' + title, 'ol' + tk, 'time');
          for (const m of mgrIds) if (m !== x.uid) push(m, 'olm' + tk + ':' + x.at, 'تأخر ' + who + ' في المهمة العامة: ' + title, 'olm' + tk, 'time');
        }
      }
    }
  }
  // ===== طلب سبب التقييم (من المالك للمشرف) وجواب المشرف =====
  for (const t of tasks) (t.history || []).forEach((e, i) => {
    const r = e.rsn; if (!r) return;
    const sup = r.req && byId.get(r.req.sup);
    if (r.req && !r.text && sup && isAct(sup) && now - (r.req.at || 0) < RECENT)
      push(sup.id, 'rq' + t.id + ':' + i + ':' + r.req.at, '📝 المالك يطلب سبب تقييمك لـ ' + nameOf(byId.get(e.uid)) + ' في «' + t.title + '»', 'rq' + t.id + i);
    if (r.text && !r.appr && r.tAt && now - r.tAt < RECENT)
      for (const a of act.filter(u => u.role === 'admin'))
        push(a.id, 'rs' + t.id + ':' + i + ':' + r.tAt, '📝 ' + nameOf(byId.get(r.tBy)) + ' كتب سبب تقييم ' + nameOf(byId.get(e.uid)) + ' وينتظر اعتمادك', 'rs' + t.id + i);
  });

  // ===== تغييرات تقييمات المشرفين (للمالك) =====
  const rm = ratModes(cfg);
  if (rm.length) {
    for (const x of audits) {
      if (x.cat !== 'rate' || x.rv !== false || !ratHit(x, rm) || !(x.at > 0) || now - x.at >= RECENT) continue;
      for (const a of act.filter(u => u.role === 'admin'))
        push(a.id, 'ra' + x.id, '⭐ ' + (x.byName || 'مشرف') + ': ' + (x.text || ''), 'ra' + x.id);
    }
  }
  return ev;
}

export function resolveAudience(q, users) {
  const sender = users.find(u => u.id === q.by);
  const allowed = sender && isAct(sender) && (sender.role === 'admin' || (sender.role === 'sup' && effPerm(sender, 'push')));
  if (!allowed) return null;
  const act = users.filter(u => isAct(u) && u.id !== q.by);
  let list;
  if (q.aud === 'members') list = act.filter(u => u.role === 'member');
  else if (q.aud === 'sups') list = act.filter(u => u.role === 'sup' || u.role === 'admin');
  else if (q.aud === 'user') list = act.filter(u => u.id === q.uid);
  else list = act;
  return list.map(u => u.id);
}

// ===== تذكير دوري بالطلبات المعلّقة (نفس منطق pendingList / pendingRatings في الموقع) =====
export function buildReminders(users, tasks, once, cfg, now, polls = []) {
  const out = new Map();
  const isAdm = u => u.role === 'admin';
  const has = (u, k) => isAdm(u) || (u.role === 'sup' && effPerm(u, k));
  const critsOf = t => (Array.isArray(t.criteria) && t.criteria.length) ? t.criteria
    : (Array.isArray(cfg.criteria) && cfg.criteria.length) ? cfg.criteria.map(c => ({ scope: 'all', ...c }))
    : [{ id: 'main', name: 'التقييم العام', scope: 'all', users: [] }];
  const canRate = (c, u, mode) => {
    if (isAdm(u)) return true;
    const sc = c.scope || 'all';
    if (mode === 'staff') {
      if (u.role === 'member') return false;
      if (u.role === 'sup' && !(u.perms || {}).rate) return false;
      if (sc === 'all') return true;
      if (sc === 'admin') return false;
      if (sc === 'sup_only') return true;
      if (sc === 'custom') return Array.isArray(c.users) && c.users.includes(u.id);
      return false;
    }
    if (u.role !== 'member') return false;
    const o = u.mp && u.mp.prate;
    if (!(typeof o === 'boolean' ? o : ((cfg.mp || {}).prate) !== false)) return false;
    if (sc === 'all' || sc === 'members') return true;
    if (sc === 'custom') return Array.isArray(c.users) && c.users.includes(u.id);
    return false;
  };
  const act = users.filter(isAct);
  const activeTasks = tasks.filter(t => t.status === 'active' && !t.deleted && !t.duty);

  for (const u of act) {
    const parts = [];
    const add = (n, txt) => { if (n > 0) parts.push(n + ' ' + txt); };
    const staff = u.role === 'admin' || u.role === 'sup';

    if (staff) {
      if (has(u, 'review')) add(activeTasks.filter(t => revWait(t)).length, 'مراجعة تسليم');
      if (has(u, 'approve')) add(activeTasks.filter(t => t.early && t.early.status === 'pending').length, 'تسليم مبكر');
      if (has(u, 'swap')) add(activeTasks.filter(t => t.swap && t.swap.status === 'sup').length, 'تبديل');
      if (has(u, 'tprop')) add(tasks.filter(t => t.status === 'proposed').length, 'اقتراح مهمة');
      if (has(u, 'mapprove')) add(users.filter(x => x.role === 'member' && x.status === 'pending').length, 'طلب انضمام');
      if (has(u, 'nrname')) add(users.filter(x => x.nameReq && x.nameReq.status === 'pending').length, 'تغيير اسم');
      if (has(u, 'away')) add(users.filter(x => x.away && x.away.status === 'pending').length, 'انسحاب مؤقت');
      let oc = 0;
      for (const b of once) if (isAdm(u) || b.by === u.id)
        oc += (b.takers || []).filter(x => x.state === 'review').length;
      add(oc, 'اعتماد إنجاز مهمة عامة');
    } else {
      add(activeTasks.filter(t => t.pending && t.pending.to === u.id).length, 'طلب تسليم ينتظر ردّك');
      add(activeTasks.filter(t => t.rev && t.rev.status === 'back' && t.chain && t.chain[t.idx] === u.id).length, 'مهمة أعيدت لك للتعديل');
    }

    let rc = 0;
    for (const t of tasks) {
      const crits = critsOf(t);
      (t.history || []).forEach(e => crits.forEach(c => {
        const cs = isAdm(u) || (u.role === 'sup' && canRate(c, u, 'staff'));
        const cp = !cs && u.role === 'member' && e.to === u.id && e.uid !== u.id && canRate(c, u, 'peer');
        if (cs) {
          const sv = (e.ratings && e.ratings[c.id]) || (c.id === 'main' ? (e.rating || 0) : 0);
          if (!(sv > 0)) rc++;
        } else if (cp) {
          const pv = (e.pratings && e.pratings[c.id]) || (c.id === 'main' ? (e.prate || 0) : 0);
          if (!(pv > 0)) rc++;
        }
      }));
    }
    add(rc, 'تقييم باقي عليك');
    add(polls.filter(p => !pollClosed(p, now) && canVotePoll(p, u) && !(Array.isArray((p.votes || {})[vk(u.id)]) && p.votes[vk(u.id)].length)).length, 'تصويت ينتظرك');

    if (parts.length) out.set(u.id, parts.join(' · '));
  }
  return out;
}

// ===== الملخص الأسبوعي التلقائي (نفس حسابات statsRange / awaitRatings في index.html) =====
// حدود الأسبوع بتوقيت المنطقة الزمنية للتشغيلة (TZ في push.yml) وبحسب cfg.weekStart (الافتراضي السبت = 6)
export function weekWindow(now, cfg) {
  const n = new Date(now), d0 = new Date(n.getFullYear(), n.getMonth(), n.getDate());
  const ws = new Date(d0); ws.setDate(d0.getDate() - (d0.getDay() - (+((cfg && cfg.weekStart) ?? 6)) + 7) % 7);
  const pw = new Date(ws); pw.setDate(ws.getDate() - 7);
  return { pw: +pw, ws: +ws, id: 'ws_' + pw.getFullYear() + '_' + (pw.getMonth() + 1) + '_' + pw.getDate() };
}

// نص الملخص الأسبوعي (نفسه في index.html و events.mjs)
function weekBody(x, rk, act, prk, showRank, lab, mon) {
  const last = mon ? 'الشهر الماضي' : 'الأسبوع الماضي', now = mon ? 'هالشهر' : 'هالأسبوع';
  if (!x.n) return 'ما سجّلت تسليمات في ' + (mon ? 'شهر ' : 'أسبوع ') + lab + '. ' + now + ' فرصة جديدة 💪';
  const r = rk[x.u.id], up = prk && r ? prk - r : 0;
  const head = showRank && r === 1 ? '🥇 كنت الأول ' + last + '، كفو!' : showRank && up > 0 ? '🚀 تقدمت ' + up + ' بالترتيب عن ' + (mon ? 'الشهر' : 'الأسبوع') + ' اللي قبله' : !x.lt ? '👏 كل تسليماتك بوقتها' : '💪 ' + now + ' سلّم بوقتك وترتفع';
  const L = [head, '✅ تسليماتك: ' + x.n + ' (بالوقت ' + x.ok + (x.lt ? '، متأخرة ' + x.lt : '') + ')'];
  if (x.avg > 0) L.push('⭐ متوسط تقييمك: ' + (Math.round(x.avg * 10) / 10));
  if (showRank && r) {
    L.push('🏆 ترتيبك: ' + r + ' من ' + act.length + ' · نقاط الترتيب: ' + x.pts);
    const above = act.filter(y => rk[y.u.id] < r).pop(), d = above ? Math.round((above.pts - x.pts) * 10) / 10 : 0;
    if (d > 0) L.push('🎯 كان بينك وبين اللي قبلك ' + d + ' من النقاط، عوّضها ' + now);
  }
  return L.join('\n');
}
export function buildWeekSummary(users, tasks, once, cfg, from, to, noPrev, mon) {
  const peer = cfg.statsSrc === 'peer';
  const critsOf = t => (Array.isArray(t.criteria) && t.criteria.length) ? t.criteria
    : (Array.isArray(cfg.criteria) && cfg.criteria.length) ? cfg.criteria.map(c => ({ scope: 'all', ...c }))
    : [{ id: 'main', name: 'التقييم العام', scope: 'all', users: [] }];
  const rate = (e, t) => {
    const key = peer ? 'pratings' : 'ratings', o = e[key];
    if (o && typeof o === 'object') {
      const vals = critsOf(t).map(c => +o[c.id]).filter(v => v > 0);
      if (vals.length) return vals.reduce((a, b) => a + b, 0) / vals.length;
    }
    return +(peer ? e.prate : e.rating) || 0;
  };
  const m = {};
  users.filter(u => u.role === 'member' && isAct(u)).forEach(u => { m[u.id] = { u, n: 0, ok: 0, okw: 0, r: 0, rs: 0, rsw: 0, oc: 0 }; });
  for (const b of once) for (const k of (b.takers || [])) {
    const x = m[k.uid];
    if (x && k.state === 'paid' && (+k.paidAt || 0) >= from && (+k.paidAt || 0) < to) x.oc++;
  }
  let used = false, pend = 0;
  for (const t of tasks) for (const e of (t.history || [])) {
    const rv = rate(e, t);
    if (rv > 0) used = true; else if (m[e.uid] && e.end >= from && e.end < to) pend++;
    const x = m[e.uid];
    if (!x || e.end < from || e.end >= to) continue;
    const dw = (+e.dw > 0) ? +e.dw : 1; // معامل الصعوبة المحفوظ مع التسليم (نفس statsRange في index.html)
    x.n++; if (!e.late) { x.ok++; x.okw += dw; }
    if (rv > 0) { x.r++; x.rs += rv; x.rsw += rv * dw; }
  }
  const mn = +(cfg.statsMin || 0);
  const rows = Object.values(m).map(x => ({ ...x, avg: x.r ? x.rs / x.r : 0, pts: Math.round((x.rsw + x.okw + (cfg.statsOnce ? x.oc : 0)) * 10) / 10, lt: x.n - x.ok }))
    .sort((a, b) => {
      const ea = a.r >= mn ? 1 : 0, eb = b.r >= mn ? 1 : 0;
      if (ea !== eb) return eb - ea;
      return cfg.statsSort === 'avg' ? (b.avg - a.avg || b.pts - a.pts || b.n - a.n) : (b.pts - a.pts || b.avg - a.avg || b.n - a.n);
    });
  const act = rows.filter(x => x.n > 0);
  const rk = {}; { let r = 0, pk = null; act.forEach(x => { const k = x.pts + '|' + x.avg.toFixed(2) + '|' + x.n; if (k !== pk) { r++; pk = k; } rk[x.u.id] = r; }); }
  const fm = x => new Date(x).toLocaleDateString('ar', { day: 'numeric', month: 'long' });
  const lab = mon ? new Date(from).toLocaleDateString('ar', { month: 'long' }) : fm(from) + ' – ' + fm(to - 1);
  const showRank = (cfg.statsVisPrev || 'all') === 'all';
  const prk = noPrev ? {} : buildWeekSummary(users, tasks, once, cfg, mon ? +new Date(new Date(from).getFullYear(), new Date(from).getMonth() - 1, 1) : from - 7 * 864e5, from, true, mon).rk;
  const items = rows.map(x => ({ uid: x.u.id, body: weekBody(x, rk, act, prk[x.u.id], showRank, lab, mon) }));
  return { items, rk, nAct: act.length, awaiting: used && pend > 0, lab };
}

// ===== المزاد الأسبوعي: مرشّحو الفوز مرتبين (أعلى مزايدة لكل عضو، الأعلى أولًا، وعند التساوي الأسبق) =====
export function aucCandidates(a) {
  const best = {};
  (a.bids || []).forEach(b => { if (!best[b.uid] || b.amt > best[b.uid].amt) best[b.uid] = b; });
  return Object.values(best).sort((x, y) => y.amt - x.amt || x.at - y.at);
}
