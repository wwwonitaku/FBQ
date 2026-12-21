'use strict';

const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '128kb' }));
const PORT = Number(process.env.PORT || 3000);
const SCRIPT_URL = process.env.GOOGLE_SCRIPT_URL;
const SHEET_SECRET = process.env.SHEET_API_SECRET;
const AUTH_SECRET = process.env.AUTH_SECRET || SHEET_SECRET;
const SYNC_INTERVAL_MS = Math.max(10000, Number(process.env.SYNC_INTERVAL_MS || 300000));
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*'); res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// As in GOAT, the running Render instance serves requests from memory and appends
// incremental snapshots to Sheets. Use one instance; Sheets is the durable store.
const state = { accounts: [], tasks: [], submissions: [], ledger: [], pendingAccounts: [], pendingTasks: [], pendingSubmissions: [], pendingLedger: [], loaded: false, lastSync: null, syncError: null };
let syncBusy = false;
const signupReservations = new Set();
const rateWindows = new Map();
function limited(req, res, action, max, windowMs) {
  const key = `${action}:${req.ip || req.socket.remoteAddress || 'unknown'}`, now = Date.now();
  let e = rateWindows.get(key); if (!e || e.reset <= now) e = { n: 0, reset: now + windowMs }; e.n++; rateWindows.set(key, e);
  if (rateWindows.size > 10000) for (const [k, v] of rateWindows) if (v.reset <= now) rateWindows.delete(k);
  if (e.n <= max) return true;
  res.setHeader('Retry-After', String(Math.max(1, Math.ceil((e.reset - now) / 1000)))); res.status(429).json({ error: 'Quá nhiều yêu cầu. Vui lòng thử lại sau.' }); return false;
}
function uid() { return crypto.randomUUID(); }
function nextAccountUid() {
  const used = new Set(state.accounts.map(a => String(a.uid)));
  let next = state.accounts.reduce((max, a) => { const n = Number(a.uid); return Number.isSafeInteger(n) && n > max ? n : max; }, 0) + 1;
  while (used.has(String(next))) next++;
  return String(next);
}
function nextNumericId(items) { return String(items.reduce((max, x) => { const n = Number(x.id); return Number.isSafeInteger(n) && n > max ? n : max; }, 0) + 1); }
function money(v) { const n = Number(v); return Number.isSafeInteger(n) ? n : NaN; }
function escPublic(a) { return { uid: a.uid, username: a.username, name: a.name, balance: a.balance, locked: a.locked, banned: !!a.banned }; }
function cleanAccount(a) { const createdAt = Number(a.createdAt) || Date.parse(a.createdAt) || 0; return { ...a, uid: String(a.uid || ''), fid: String(a.fid || ''), username: String(a.username || ''), name: String(a.name || a.username || ''), password: String(a.password || ''), createdAt, balance: Number(a.balance || 0), locked: Number(a.locked || 0), banned: String(a.banned) === 'true' || a.banned === true }; }
function timestamp(v) { const n = Number(v); if (Number.isFinite(n) && n > 0) return n; const parsed = Date.parse(v); return Number.isFinite(parsed) ? parsed : 0; }
function cleanTask(t) { return { ...t, id: String(t.id || ''), uid: String(t.uid || ''), commentText: String(t.commentText || ''), url: String(t.url || ''), action: String(t.action || 'comment'), reward: Number(t.reward || 0), slots: Number(t.slots || 0), durationHours: Number(t.durationHours || 24), createdAt: timestamp(t.createdAt), expiresAt: timestamp(t.expiresAt), status: String(t.status || 'open') }; }
function cleanSubmission(s) { return { ...s, id: String(s.id || ''), taskId: String(s.taskId || ''), wid: String(s.wid || ''), status: String(s.status || 'pending'), createdAt: timestamp(s.createdAt), completedAt: s.completedAt ? timestamp(s.completedAt) : '', evidence: String(s.evidence || ''), note: String(s.note || '') }; }
function cleanLedger(x) { return { ...x, id: String(x.id || ''), uid: String(x.uid || ''), taskId: String(x.taskId || ''), submissionId: String(x.submissionId || ''), amount: Number(x.amount || 0), type: String(x.type || ''), createdAt: String(x.createdAt || '') }; }
async function sheetRequest(method, payload) {
  if (!SCRIPT_URL || !SHEET_SECRET) throw new Error('Missing GOOGLE_SCRIPT_URL or SHEET_API_SECRET');
  const url = new URL(SCRIPT_URL); url.searchParams.set('key', SHEET_SECRET);
  const r = await fetch(url, { method, headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined, body: method === 'POST' ? JSON.stringify(payload) : undefined, redirect: 'follow', signal: AbortSignal.timeout(30000) });
  const d = await r.json(); if (!r.ok || !d.ok) throw new Error(d.error || `Apps Script returned ${r.status}`); return d;
}
async function loadSheet() {
  const d = await sheetRequest('GET');
  state.accounts = (d.accounts || []).map(cleanAccount).filter(a => a.uid && a.password);
  state.tasks = (d.tasks || []).map(cleanTask).filter(t => t.id);
  state.submissions = (d.submissions || []).map(cleanSubmission).filter(s => s.id);
  state.ledger = (d.ledger || []).map(cleanLedger).filter(x => x.id);
  state.pendingAccounts = []; state.pendingTasks = []; state.pendingSubmissions = []; state.pendingLedger = []; state.loaded = true; state.lastSync = new Date().toISOString(); state.syncError = null;
}
async function flush() {
  if (syncBusy || !state.loaded) return;
  const batches = { accounts: state.pendingAccounts.slice(), tasks: state.pendingTasks.slice(), submissions: state.pendingSubmissions.slice(), ledger: state.pendingLedger.slice() };
  if (!Object.values(batches).some(a => a.length)) return;
  syncBusy = true;
  try {
    await sheetRequest('POST', batches);
    for (const k of Object.keys(batches)) {
      const sentCounts = new Map(); batches[k].forEach(x => { const id = x.id || x.uid; sentCounts.set(id, (sentCounts.get(id) || 0) + 1); });
      state[`pending${k[0].toUpperCase()}${k.slice(1)}`] = state[`pending${k[0].toUpperCase()}${k.slice(1)}`].filter(x => { const id = x.id || x.uid, n = sentCounts.get(id) || 0; if (!n) return true; sentCounts.set(id, n - 1); return false; });
    }
    state.lastSync = new Date().toISOString(); state.syncError = null;
  } catch (e) { state.syncError = e.message; console.error('Sheets sync failed:', e.message); } finally { syncBusy = false; }
}
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) { return new Promise((resolve, reject) => crypto.scrypt(password, salt, 64, (e, h) => e ? reject(e) : resolve(`${salt}:${h.toString('hex')}`))); }
function checkPassword(password, stored) { const [salt, hex] = String(stored || '').split(':'); const valid = /^[a-f\d]{128}$/i.test(hex || ''); const expected = valid ? Buffer.from(hex, 'hex') : Buffer.alloc(64); return new Promise((resolve, reject) => crypto.scrypt(password, /^[a-f\d]{32}$/i.test(salt || '') ? salt : 'marketplace-dummy-salt', 64, (e, actual) => e ? reject(e) : resolve(Boolean(salt && valid) && crypto.timingSafeEqual(actual, expected)))); }
function makeToken(userId) { const p = Buffer.from(JSON.stringify({ uid: userId, exp: Date.now() + 30 * 86400000 })).toString('base64url'); return `${p}.${crypto.createHmac('sha256', AUTH_SECRET).update(p).digest('base64url')}`; }
function getUser(req) { const [p, sig] = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').split('.'); if (!p || !sig || !AUTH_SECRET) return null; const expected = crypto.createHmac('sha256', AUTH_SECRET).update(p).digest(); let actual; try { actual = Buffer.from(sig, 'base64url'); } catch { return null; } if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null; try { const d = JSON.parse(Buffer.from(p, 'base64url')); return d.exp > Date.now() ? state.accounts.find(a => a.uid === d.uid) || null : null; } catch { return null; } }
function auth(req, res, next) { const user = getUser(req); if (!user) return res.status(401).json({ error: 'Vui lòng đăng nhập.' }); req.user = user; next(); }
function ready(req, res, next) { if (!state.loaded) return res.status(503).json({ error: 'Dữ liệu đang tải. Vui lòng thử lại sau.' }); next(); }
function ledger(user, type, amount, taskId = '', submissionId = '') { const x = { id: uid(), uid: user.uid, type, amount, taskId, submissionId, createdAt: new Date().toISOString() }; state.ledger.push(x); state.pendingLedger.push(x); }
function taskRemaining(task) { return task.slots - state.submissions.filter(s => s.taskId === task.id && !['rejected'].includes(s.status)).length; }
function settleSubmission(task, sub, approved, reason, punishOwner = false) {
  const owner = state.accounts.find(a => a.uid === task.uid), worker = state.accounts.find(a => a.uid === sub.wid); if (!owner || !worker) throw new Error('Không tìm thấy tài khoản liên quan.');
  if (approved) { owner.locked -= task.reward; worker.balance += task.reward; sub.status = 'approved'; ledger(worker, 'reward', task.reward, task.id, sub.id); if (punishOwner) { owner.banned = true; owner.banReason = 'Báo cáo sai trong tranh chấp'; } }
  else { owner.locked -= task.reward; owner.balance += task.reward; worker.banned = true; sub.status = 'rejected'; sub.reason = reason || 'Admin xác nhận báo cáo đúng'; ledger(owner, 'refund', task.reward, task.id, sub.id); }
  sub.resolvedAt = Date.now(); task.updatedAt = sub.resolvedAt; state.pendingAccounts.push(owner, worker); state.pendingSubmissions.push(sub); state.pendingTasks.push(task);
}
function sweepExpired() {
  const now = Date.now();
  for (const task of state.tasks) if (task.status === 'open' && Number(task.expiresAt) <= now) {
    task.status = 'expired'; task.updatedAt = Date.now(); state.pendingTasks.push(task);
    for (const s of state.submissions.filter(x => x.taskId === task.id && x.status === 'submitted')) settleSubmission(task, s, true, 'Tự động duyệt khi nhiệm vụ hết hạn');
    const remaining = taskRemaining(task); const refund = remaining * task.reward; const owner = state.accounts.find(a => a.uid === task.uid);
    if (owner && refund > 0) { owner.locked -= refund; owner.balance += refund; ledger(owner, 'refund_unused', refund, task.id); state.pendingAccounts.push(owner); }
  }
}
function publicTask(t) { const owner = state.accounts.find(a => a.uid === t.uid); return { ...t, ownerName: owner?.name || 'Tài khoản', remaining: taskRemaining(t), accepted: state.submissions.filter(s => s.taskId === t.id).length }; }

app.get('/', (_req, res) => res.json({ name: 'Social Task Marketplace API', health: '/api/health' }));
app.get('/api/health', (_req, res) => res.json({ ok: true, loaded: state.loaded, accounts: state.accounts.length, tasks: state.tasks.length, lastSync: state.lastSync, syncError: state.syncError }));
app.post('/api/auth/signup', ready, async (req, res) => {
  if (!limited(req, res, 'signup', 5, 3600000)) return;
  const username = String(req.body?.username || '').trim(), name = String(req.body?.name || username).trim(), password = String(req.body?.password || '');
  if (!/^[\p{L}\p{N}_.-]{3,30}$/u.test(username)) return res.status(400).json({ error: 'Username dài 3–30 ký tự; dùng chữ, số, dấu chấm, gạch dưới hoặc gạch ngang.' });
  if (name.length < 2 || name.length > 60) return res.status(400).json({ error: 'Tên hiển thị cần có từ 2 đến 60 ký tự.' });
  if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'Mật khẩu cần có ít nhất 8 ký tự.' });
  const key = username.toLowerCase(); if (signupReservations.has(key) || state.accounts.some(a => a.username.toLowerCase() === key)) return res.status(409).json({ error: 'Username đã được sử dụng.' });
  signupReservations.add(key); try { const a = { uid: nextAccountUid(), username, name, password: await hashPassword(password), balance: 10, locked: 0, banned: false, createdAt: Date.now() }; state.accounts.push(a); state.pendingAccounts.push(a); return res.status(201).json({ token: makeToken(a.uid), account: escPublic(a) }); } finally { signupReservations.delete(key); }
});
app.post('/api/auth/login', ready, async (req, res) => {
  if (!limited(req, res, 'login', 12, 900000)) return;
  const username = String(req.body?.username || '').trim(), password = String(req.body?.password || ''), a = state.accounts.find(x => x.username.toLowerCase() === username.toLowerCase());
  if (username.length > 30 || password.length > 200 || !await checkPassword(password, a?.password)) return res.status(401).json({ error: 'Username hoặc mật khẩu không đúng.' });
  res.json({ token: makeToken(a.uid), account: escPublic(a) });
});
app.get('/api/auth/me', auth, (_req, res) => res.json({ account: escPublic(_req.user) }));
app.get('/api/account', ready, auth, (req, res) => res.json({ account: escPublic(req.user), ledger: state.ledger.filter(x => x.uid === req.user.uid).slice(-100).reverse() }));
app.get('/api/tasks', ready, (req, res) => { sweepExpired(); const mine = req.query.mine === '1' ? getUser(req) : null; res.json({ tasks: state.tasks.filter(t => mine ? t.uid === mine.uid : t.status === 'open' && Number(t.expiresAt) > Date.now() && taskRemaining(t) > 0).sort((a,b) => b.createdAt - a.createdAt).map(publicTask) }); });
app.get('/api/tasks/:id', ready, (req, res) => { sweepExpired(); const t = state.tasks.find(x => x.id === req.params.id); if (!t) return res.status(404).json({ error: 'Không tìm thấy nhiệm vụ.' }); res.json({ task: publicTask(t), submissions: state.submissions.filter(s => s.taskId === t.id).map(s => ({ ...s, workerName: state.accounts.find(a => a.uid === s.wid)?.name || 'Tài khoản' })) }); });
app.post('/api/tasks', ready, auth, (req, res) => {
  if (!limited(req, res, 'task', 20, 3600000)) return;
  let url = String(req.body?.url || '').trim(); const action = String(req.body?.action || ''), commentText = String(req.body?.commentText || '').trim(), reward = money(req.body?.reward), slots = money(req.body?.slots), durationHours = money(req.body?.durationHours);
  if (req.user.banned) return res.status(403).json({ error: 'Tài khoản đang bị khóa khỏi hệ thống nhiệm vụ.' });
  if (!['comment', 'share', 'follow'].includes(action)) return res.status(400).json({ error: 'Loại nhiệm vụ không hợp lệ.' });
  if (action === 'follow') {
    const raw = url.replace(/^@/, '').trim(), isFacebookUrl = /^(?:https?:\/\/)?(?:www\.|m\.)?facebook\.com\//i.test(raw); let profile;
    if (isFacebookUrl) {
      try { profile = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); } catch {}
      if (!profile) return res.status(400).json({ error: 'Link hồ sơ Facebook không hợp lệ.' });
      if (!['facebook.com','www.facebook.com','m.facebook.com'].includes(profile.hostname.toLowerCase())) return res.status(400).json({ error: 'Link theo dõi phải là hồ sơ Facebook.' });
      const pathPart = profile.pathname.replace(/^\/+|\/+$/g, '');
      if (pathPart === 'profile.php' && /^\d+$/.test(profile.searchParams.get('id') || '')) url = `https://www.facebook.com/profile.php?id=${profile.searchParams.get('id')}`;
      else if (/^[A-Za-z0-9._-]{1,100}$/.test(pathPart)) url = `https://www.facebook.com/${pathPart}`;
      else return res.status(400).json({ error: 'Link hồ sơ Facebook không hợp lệ.' });
    } else if (/^(?:\d{5,}|[A-Za-z0-9._-]{1,100})$/.test(raw)) url = `https://www.facebook.com/${raw}`;
    else return res.status(400).json({ error: 'Nhập link hồ sơ Facebook, username hoặc ID hợp lệ.' });
  } else {
    try { const u = new URL(url); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); } catch { return res.status(400).json({ error: 'Hãy nhập URL bài viết hợp lệ.' }); }
  }
  if (action === 'comment' && (commentText.length < 1 || commentText.length > 500)) return res.status(400).json({ error: 'Mẫu bình luận cần có từ 1 đến 500 ký tự.' });
  if (!Number.isSafeInteger(reward) || reward < 1 || reward > 100000 || !Number.isSafeInteger(slots) || slots < 1 || slots > 100000 || !Number.isSafeInteger(durationHours) || durationHours < 1 || durationHours > 24 * 30) return res.status(400).json({ error: 'Xu mỗi lượt, số lượng và thời hạn không hợp lệ.' });
  if (action === 'follow') { if (!/^\d{5,}$/.test(String(req.user.fid || '').trim())) return res.status(400).json({ error: 'Tài khoản chưa có fid Facebook hợp lệ trong Account Sheet.' }); url = `https://www.facebook.com/${String(req.user.fid).trim()}`; }
  const budget = reward * slots; if (!Number.isSafeInteger(budget)) return res.status(400).json({ error: 'Ngân sách quá lớn.' });
  if (req.user.balance < budget) return res.status(400).json({ error: `Không đủ xu. Cần treo ${budget} xu.` });
  req.user.balance -= budget; req.user.locked += budget;
  const now = Date.now(), t = { id: nextNumericId(state.tasks), uid: req.user.uid, commentText: action === 'comment' ? commentText : '', url, action, reward, slots, durationHours, createdAt: now, expiresAt: now + durationHours * 3600000, status: 'open' };
  state.tasks.push(t); state.pendingTasks.push(t); state.pendingAccounts.push(req.user); ledger(req.user, 'escrow', budget, t.id); res.status(201).json({ task: publicTask(t), account: escPublic(req.user) });
});
app.post('/api/tasks/:id/claim', ready, auth, (req, res) => {
  sweepExpired(); const t = state.tasks.find(x => x.id === req.params.id);
  if (!t || t.status !== 'open' || Number(t.expiresAt) <= Date.now()) return res.status(404).json({ error: 'Nhiệm vụ không còn mở.' });
  if (req.user.banned) return res.status(403).json({ error: 'Tài khoản đang bị khóa khỏi hệ thống nhiệm vụ.' });
  if (t.uid === req.user.uid) return res.status(400).json({ error: 'Bạn không thể tự làm nhiệm vụ của mình.' });
  if (state.submissions.some(s => s.taskId === t.id && s.wid === req.user.uid)) return res.status(409).json({ error: 'Bạn đã gửi nhiệm vụ này rồi.' });
  if (taskRemaining(t) <= 0) return res.status(409).json({ error: 'Đã đủ người làm nhiệm vụ.' });
  const s = { id: nextNumericId(state.submissions), taskId: t.id, wid: req.user.uid, status: 'pending', evidence: '', note: '', createdAt: Date.now() }; state.submissions.push(s); state.pendingSubmissions.push(s); res.status(201).json({ submission: s });
});
app.post('/api/submissions/:id/complete', ready, auth, (req, res) => { const s = state.submissions.find(x => x.id === req.params.id), t = s && state.tasks.find(x => x.id === s.taskId); if (!s || s.wid !== req.user.uid) return res.status(404).json({ error: 'Không tìm thấy lượt làm.' }); if (s.status !== 'pending') return res.status(409).json({ error: 'Lượt làm đã được xử lý.' }); const evidence = String(req.body?.evidence || '').trim(), note = String(req.body?.note || '').trim(); if (evidence.length > 2000 || note.length > 500) return res.status(400).json({ error: 'Minh chứng hoặc ghi chú quá dài.' }); s.evidence = evidence; s.note = note; s.completedAt = Date.now(); s.status = 'submitted'; state.pendingSubmissions.push(s); res.json({ submission: s }); });
app.post('/api/submissions/:id/decision', ready, auth, (req, res) => { const s = state.submissions.find(x => x.id === req.params.id), t = s && state.tasks.find(x => x.id === s.taskId); if (!s || !t || t.uid !== req.user.uid) return res.status(404).json({ error: 'Không tìm thấy lượt làm.' }); if (s.status !== 'submitted') return res.status(409).json({ error: 'Lượt làm chưa chờ xác nhận.' }); const decision = String(req.body?.decision || ''); if (decision === 'approve') settleSubmission(t, s, true); else if (decision === 'dispute') { s.status = 'disputed'; s.disputeReason = String(req.body?.reason || '').trim().slice(0, 1000); s.disputedAt = Date.now(); state.pendingSubmissions.push(s); } else return res.status(400).json({ error: 'Quyết định không hợp lệ.' }); res.json({ submission: s, account: escPublic(req.user) }); });
app.get('/api/admin/disputes', ready, (req, res) => { const secret = String(req.headers['x-admin-secret'] || ''); if (!process.env.ADMIN_SECRET || !crypto.timingSafeEqual(Buffer.from(secret.padEnd(128).slice(0,128)), Buffer.from(String(process.env.ADMIN_SECRET).padEnd(128).slice(0,128)))) return res.status(403).json({ error: 'Không có quyền quản trị.' }); res.json({ disputes: state.submissions.filter(s => s.status === 'disputed').map(s => ({ ...s, task: publicTask(state.tasks.find(t => t.id === s.taskId) || {}), workerName: state.accounts.find(a => a.uid === s.wid)?.name })) }); });
app.post('/api/admin/disputes/:id/resolve', ready, (req, res) => { const secret = String(req.headers['x-admin-secret'] || ''); if (!process.env.ADMIN_SECRET || !crypto.timingSafeEqual(Buffer.from(secret.padEnd(128).slice(0,128)), Buffer.from(String(process.env.ADMIN_SECRET).padEnd(128).slice(0,128)))) return res.status(403).json({ error: 'Không có quyền quản trị.' }); const s = state.submissions.find(x => x.id === req.params.id), t = s && state.tasks.find(x => x.id === s.taskId); if (!s || !t || s.status !== 'disputed') return res.status(404).json({ error: 'Không tìm thấy tranh chấp đang mở.' }); const approve = req.body?.result === 'worker'; if (!approve && req.body?.result !== 'owner') return res.status(400).json({ error: 'result phải là worker hoặc owner.' }); settleSubmission(t, s, approve, String(req.body?.reason || '').trim(), approve); res.json({ submission: s }); });
app.get('/api/submissions/mine', ready, auth, (req, res) => { sweepExpired(); res.json({ submissions: state.submissions.filter(s => s.wid === req.user.uid).map(s => ({ ...s, task: publicTask(state.tasks.find(t => t.id === s.taskId) || {}) })) }); });
app.get('/api/submissions/received', ready, auth, (req, res) => { sweepExpired(); const ids = new Set(state.tasks.filter(t => t.uid === req.user.uid).map(t => t.id)); res.json({ submissions: state.submissions.filter(s => ids.has(s.taskId)).map(s => ({ ...s, task: publicTask(state.tasks.find(t => t.id === s.taskId) || {}), workerName: state.accounts.find(a => a.uid === s.wid)?.name || 'Tài khoản' })) }); });

async function start() { try { await loadSheet(); console.log(`Loaded ${state.accounts.length} accounts, ${state.tasks.length} tasks`); } catch (e) { state.syncError = e.message; console.error('Initial Google Sheets load failed:', e.message); } setInterval(flush, SYNC_INTERVAL_MS); setInterval(sweepExpired, 60000); app.listen(PORT, () => console.log(`Task marketplace listening on ${PORT}`)); }
start();
