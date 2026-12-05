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

const isWk = t => t.handoffDay !== undefined && t.handoffDay !== null;

// يرجع null إذا تعذّر حساب الوقت بدقة (مهام الأيام الأسبوعية بدون handoffAt محفوظ)
function leftMs(t, now) {
  if (isWk(t) && !(t.handoffAt > 0)) return null;
  const base = isWk(t) ? t.handoffAt : (t.startedAt || now);
  return base + t.durMs - (t.pausedAt || now);
}

export function buildEvents(users, tasks, cfg, now) {
  const ev = [];
  const act = users.filter(isAct);
  const byId = new Map(users.map(u => [u.id, u]));
  const staff = act.filter(u => u.role === 'admin' || u.role === 'sup');
  const isStaff = u => u && (u.role === 'admin' || u.role === 'sup');
  const appTitle = ((cfg && cfg.appName) || '').trim() || 'سلسلة المهام';
  const push = (uid, key, body, tag) => ev.push({ uid, key, title: appTitle, body, tag });

  for (const t of tasks) {
    if (t.status !== 'active' || !Array.isArray(t.chain)) continue;
    const curId = t.chain[t.idx];
    const cur = byId.get(curId);
    const sid = t.id + ':' + t.startedAt;
    const l = leftMs(t, now);
    const pct = +(cfg.warnPct ?? 20);
    const th = pct > 0 ? Math.min(t.durMs / 2, Math.max(600000, t.durMs * pct / 100)) : 0;

    if (cur && isAct(cur) && !isStaff(cur)) {
      if (t.urgent) push(curId, 'ug' + sid, '⚠️ مهمة عاجلة: ' + t.title, 'ug' + t.id);
      if (l !== null && !t.pausedAt && th > 0 && l > 0 && l <= th)
        push(curId, 'wn' + sid, '⏰ باقي ' + dur(l) + ' على انتهاء وقتك في «' + t.title + '» — لا تنسَ التسليم', 'wn' + t.id);
      push(curId, 'r' + sid, 'وصلتك مهمة: ' + t.title + ' (المدة ' + dur(t.durMs) + ')', 'r' + t.id);
      if (l !== null && l < 0) push(curId, 'o' + sid, 'تأخرت في مهمة: ' + t.title, 'o' + t.id);
    } else if (l !== null && l < 0) {
      for (const s of staff) push(s.id, 'o' + sid, 'تأخر ' + nameOf(cur) + ' في مهمة: ' + t.title, 'o' + t.id);
    }

    if (t.pending && t.pending.to && isAct(byId.get(t.pending.to) || {}))
      push(t.pending.to, 'q' + t.id + ':' + t.pending.at, 'طلب تسليم من ' + nameOf(cur) + ': ' + t.title, 'q' + t.id);

    if (t.rev && t.rev.status === 'pending')
      for (const s of staff) if (s.role === 'admin' || effPerm(s, 'review'))
        push(s.id, 'rv' + t.id + ':' + t.rev.at, nameOf(cur) + ' سلّم «' + t.title + '» وينتظر مراجعتك', 'rv' + t.id);

    if (t.rev && t.rev.status === 'back' && cur && isAct(cur))
      push(curId, 'rb' + t.id + ':' + t.rev.at, 'أُعيدت إليك «' + t.title + '» للتعديل' + (t.rev.reason ? ': ' + t.rev.reason : ''), 'rb' + t.id);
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
