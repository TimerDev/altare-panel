#!/usr/bin/env node
/**
 * Altare 自动签到 + AFK 挂机面板（Docker 版）
 *
 * 特性：
 *  - 网页登录（首次访问填账号密码，凭据存本地，不硬编码）
 *  - 每日自动签到（按服务端 UTC 日切）
 *  - AFK 挂机：30 秒心跳，与网页行为一致
 *  - 达到日上限自动停止，次日服务端归零后自动重启
 *  - 429 限流不中断会话，指数退避恢复
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { PanelAuth, sha256 } = require('./panelauth');
const { LOGIN_HTML } = require('./loginpage');
const credstore = require('./credstore');

// ---------------- 配置 ----------------
const CONFIG = {
  port: parseInt(process.env.PORT || '8899', 10),
  host: process.env.HOST || '0.0.0.0',
  baseUrl: process.env.ALTARE_BASE_URL || 'https://console.altare.gg',
  dataDir: process.env.DATA_DIR || path.join(__dirname, 'data'),
  afkHeartbeatMs: 30000,
  claimCheckMs: 10 * 60 * 1000,
  sessionTtlMs: 7 * 24 * 3600 * 1000,   // 网页会话 7 天
};

if (!fs.existsSync(CONFIG.dataDir)) {
  fs.mkdirSync(CONFIG.dataDir, { recursive: true });
}

const CRED_FILE = path.join(CONFIG.dataDir, 'credentials.json');
const STATE_FILE = path.join(CONFIG.dataDir, 'state.json');
const SETTINGS_FILE = path.join(CONFIG.dataDir, 'settings.json');

// 用户可配置项
const DEFAULT_SETTINGS = {
  claimHour: 8,          // 每天几点尝试签到（本地时间 0-23）
  claimMinute: 0,        // 几分
  claimJitterMinutes: 20, // 随机波动范围（±N 分钟），0 = 不波动
  autoClaim: true,       // 是否启用定时签到
  autoAfk: true,         // 是否自动 AFK
};

function loadSettings() {
  const s = loadJson(SETTINGS_FILE, {});
  return { ...DEFAULT_SETTINGS, ...s };
}

function saveSettings(s) {
  saveJson(SETTINGS_FILE, s);
}

let settings = loadSettings();

// 每天生成一个随机的签到时刻（基准时间 ± jitter 分钟）
// 用日期做种子，保证同一天内多次计算得到同一时刻
function getTodayClaimTime(dayKey) {
  const baseMinutes = settings.claimHour * 60 + settings.claimMinute;
  const jitter = Math.max(0, settings.claimJitterMinutes || 0);

  if (jitter === 0) {
    return { totalMinutes: baseMinutes, base: baseMinutes, delta: 0 };
  }

  // 用日期字符串生成稳定随机数（同一天固定）
  let seed = 0;
  for (let i = 0; i < dayKey.length; i++) {
    seed = (seed * 31 + dayKey.charCodeAt(i)) >>> 0;
  }
  // xorshift 打散
  seed ^= seed << 13; seed >>>= 0;
  seed ^= seed >> 17; seed >>>= 0;
  seed ^= seed << 5; seed >>>= 0;

  const span = jitter * 2 + 1;
  const offset = (seed % span) - jitter;   // -jitter .. +jitter

  let total = baseMinutes + offset;
  // 限制在 0..1439
  total = Math.max(0, Math.min(1439, total));

  return { totalMinutes: total, base: baseMinutes, delta: total - baseMinutes };
}

function describeClaimTime(dayKey) {
  const { totalMinutes, base, delta } = getTodayClaimTime(dayKey || new Date().toISOString().slice(0, 10));
  const hh = String(Math.floor(totalMinutes / 60)).padStart(2, '0');
  const mm = String(totalMinutes % 60).padStart(2, '0');
  const sign = delta > 0 ? '+' : '';
  return {
    today: `${hh}:${mm}`,
    base: `${String(settings.claimHour).padStart(2, '0')}:${String(settings.claimMinute).padStart(2, '0')}`,
    delta,
    deltaText: delta === 0 ? '无波动' : `${sign}${delta} 分钟`,
  };
}

// ---------------- 持久化 ----------------
function loadJson(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { }
  return fallback;
}

function saveJson(file, obj) {
  try {
    fs.writeFileSync(file, JSON.stringify(obj, null, 2), { mode: 0o600 });
  } catch (e) {
    console.error('保存失败', file, e.message);
  }
}

// ---------------- 运行状态 ----------------
const state = {
  token: null,
  tenantId: null,
  user: null,
  rewards: null,
  rewardsAt: null,
  wallet: null,
  walletAt: null,
  afkRunning: false,
  afkStoppedByCap: false,
  afkCapReachedAt: null,
  afkConsecutiveErrors: 0,
  afkRestartTimer: null,
  afkRestartAttempts: 0,
  afkTimer: null,
  claimTimer: null,
  heartbeatCount: 0,
  lastHeartbeat: null,
  lastLoginAt: null,
  // 登录态维护（token 会过期，过期后自动重新登录，见 relogin）
  tokenIssuedAt: null,
  tokenExpiresAt: null,
  authIdentifier: null,
  reloginPromise: null,
  reloginFailures: 0,
  reloginLastAttemptAt: 0,
  lastAutoClaimDay: null,
  loggingIn: false,
  pendingChallenge: null,
  pendingIdentifier: null,
  logs: [],
  startedAt: new Date().toISOString(),
};

function log(level, msg) {
  const line = `[${new Date().toISOString()}] [${level}] ${msg}`;
  console.log(line);
  state.logs.unshift({ t: new Date().toISOString(), level, msg });
  if (state.logs.length > 300) state.logs.length = 300;
}

// ---------------- 面板登录（保护面板本身，与 Altare 账号无关）----------------
const panelAuth = new PanelAuth(settings, {
  info: (m) => log('info', m),
  warn: (m) => log('warn', m),
  error: (m) => log('error', m),
});

function reloadPanelAuth() {
  Object.assign(panelAuth, new PanelAuth(settings, {
    info: (m) => log('info', m),
    warn: (m) => log('warn', m),
    error: (m) => log('error', m),
  }));
}

// ---------------- HTTP 客户端 ----------------
// 登录/注册/验证码这类认证接口：不携带旧 token，也不触发 401 自动重登（避免递归）
const AUTH_FLOW_RE = /^\/api\/auth\/(login|register|logout|oauth|passkeys|discord|google|github)/;
const isAuthFlowPath = (p) => AUTH_FLOW_RE.test(String(p || ''));

function requestRaw(method, urlPath, body, opts = {}) {
  return new Promise((resolve) => {
    const url = new URL(CONFIG.baseUrl + urlPath);
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
      'Origin': CONFIG.baseUrl,
      'Accept': 'application/json',
      ...(opts.headers || {}),
    };
    if (state.token && !isAuthFlowPath(urlPath)) headers['Authorization'] = `Bearer ${state.token}`;
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }

    const req = https.request({
      hostname: url.hostname,
      port: 443,
      path: url.pathname + url.search,
      method,
      headers,
      timeout: opts.timeout || 25000,
    }, (res) => {
      let raw = '';
      res.on('data', (c) => (raw += c));
      res.on('end', () => {
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { }
        resolve({ status: res.statusCode, body: json, raw });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (e) => resolve({ status: 0, body: null, raw: e.message }));
    if (data) req.write(data);
    req.end();
  });
}

// 所有业务请求统一入口：
//   - 返回 401（token 过期/会话失效）→ 用保存的加密凭据自动重新登录 → 用新 token 重放一次原请求
//   - 并发请求同时 401 时共享同一个 relogin（单飞），不会并发登录刷限流
async function request(method, urlPath, body, opts = {}) {
  const usedToken = state.token;
  const res = await requestRaw(method, urlPath, body, opts);
  if (res.status === 401 && !opts.noAuthRetry && !opts._authRetried && !isAuthFlowPath(urlPath)) {
    // 若并发的另一个请求已经刷新过 token，直接用新 token 重试，不必再登录一次
    const alreadyRefreshed = !!(state.token && state.token !== usedToken);
    const ok = alreadyRefreshed || await relogin(`${method} ${urlPath} 返回 401`);
    if (ok) return request(method, urlPath, body, { ...opts, _authRetried: true });
  }
  return res;
}

// ---------------- 登录态维护（过期自动重登） ----------------
// Altare token 约 7 天过期。旧逻辑只在容器启动时登录一次，过期后心跳/签到/读写全部 401，
// 且心跳只会“重建会话”却继续用旧 token，所以跑几天就不跑了。
// 现在：① 依据 token 有效期提前续期；② 任何接口 401 时用加密保存的凭据自动重登并重放请求。

function tokenExpiryFromJwt(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    if (payload && Number.isFinite(payload.exp)) return payload.exp * 1000;
  } catch { }
  return null;
}

function setAuthToken(token) {
  state.token = token;
  state.lastLoginAt = new Date().toISOString();
  state.tokenIssuedAt = Date.now();
  // 优先读 JWT 的 exp；不透明 token 用网页会话 7 天兜底
  state.tokenExpiresAt = tokenExpiryFromJwt(token) || (state.tokenIssuedAt + CONFIG.sessionTtlMs);
  saveRuntimeState();
}

function tokenNeedsRefresh() {
  if (!state.token) return true;
  if (!state.tokenExpiresAt) return false;
  const ttl = Math.max(0, state.tokenExpiresAt - (state.tokenIssuedAt || state.tokenExpiresAt));
  const lead = Math.min(12 * 3600 * 1000, Math.max(60 * 1000, ttl * 0.1)); // 提前 10%，最多 12 小时
  return Date.now() >= state.tokenExpiresAt - lead;
}

function saveRuntimeState() {
  saveJson(STATE_FILE, {
    identifier: state.authIdentifier || state.pendingIdentifier || state.user?.username || null,
    userTag: state.user?.tag,
    tenantId: state.tenantId,
    lastLoginAt: state.lastLoginAt,
    tokenExpiresAt: state.tokenExpiresAt ? new Date(state.tokenExpiresAt).toISOString() : null,
  });
}

function getSavedCreds() {
  try {
    const cred = credstore.loadEncrypted(CRED_FILE);
    if (cred?.identifier && cred?.password) return cred;
  } catch { }
  return null;
}

async function relogin(reason = '401') {
  if (state.reloginPromise) return state.reloginPromise;
  const cred = getSavedCreds();
  if (!cred) {
    log('warn', `需要重新登录（${reason}），但没有保存的 Altare 凭据，请在面板手动登录`);
    return false;
  }
  // 有未处理的验证码 challenge 时不重复发邮件；超过 30 分钟才允许重新发起
  if (state.pendingChallenge) {
    const age = Date.now() - new Date(state.pendingChallenge.createdAt).getTime();
    if (age < 30 * 60 * 1000) return false;
  }
  const now = Date.now();
  // 只有连续失败才退避；成功后不限制（并发 401 已由 reloginPromise 单飞合并）
  const minGap = state.reloginFailures > 0
    ? Math.min(15 * 60 * 1000, 15000 * Math.pow(2, state.reloginFailures - 1))
    : 0;
  if (minGap && now - state.reloginLastAttemptAt < minGap) return false;
  state.reloginLastAttemptAt = now;

  state.reloginPromise = (async () => {
    state.pendingIdentifier = cred.identifier;
    state.authIdentifier = cred.identifier;
    log('info', `登录态需要刷新（${reason}），用已保存凭据自动重新登录…`);
    let r = null;
    for (let i = 0; i < 4; i++) {
      r = await loginAttempt(cred.identifier, cred.password);
      if (r.status === 200 && (r.body?.token || isChallenge(r))) break;
      if (r.status === 429 || r.body?.code === 'TRAFFIC_BUSY') {
        log('warn', `自动重新登录被限流(429)，2s 后重试 (${i + 1}/4)`);
        await new Promise((res) => setTimeout(res, 2000));
        continue;
      }
      break;
    }

    if (r?.status === 200 && r.body?.token) {
      setAuthToken(r.body.token);
      state.pendingChallenge = null;
      state.reloginFailures = 0;
      log('success', '自动重新登录成功，登录态已刷新');
      // 正常情况下 user/tenant 都已存在；缺失时补拉一次（这些请求禁止再触发 relogin，避免重入）
      if (!state.user) {
        const me = await request('GET', '/api/auth/me', undefined, { noAuthRetry: true });
        if (me.status === 200 && me.body?.user) state.user = me.body.user;
      }
      if (!state.tenantId) {
        const ts = await request('GET', '/api/tenants', undefined, { noAuthRetry: true });
        const t = ts.body?.items?.[0];
        if (t) {
          state.tenantId = t.id;
          saveRuntimeState();
          await startServices();
        }
      }
      return true;
    }

    if (r?.status === 200 && isChallenge(r)) {
      setPendingChallenge(r);
      state.reloginFailures = 0;
      log('warn', '自动重新登录需要邮箱验证码：请打开面板输入验证码完成登录');
      return false;
    }

    state.reloginFailures++;
    const msg = r?.body?.error || r?.raw?.slice(0, 100) || `HTTP ${r?.status || 0}`;
    log('warn', `自动重新登录失败: ${msg}（第 ${state.reloginFailures} 次，稍后自动重试）`);
    return false;
  })();

  try {
    return await state.reloginPromise;
  } finally {
    state.reloginPromise = null;
  }
}

// ---------------- 登录 ----------------
// 登录结果可能是：
//   200 + {token}                     → 成功
//   200 + {status:'challenge', ...}   → 需要两步验证码
//   4xx                               → 失败
function isChallenge(r) { const b = r && r.body; return !!(b && (b.status === 'challenge' || b.challenge)); }

async function loginAttempt(identifier, password) {
  const r = await request('POST', '/api/auth/login', {
    identifier,
    password,
    rememberMe: true,
  }, { headers: { 'Content-Type': 'application/json' } });
  return r;
}

// 处理 challenge：把待验证状态挂到 state，由网页端提交 code
function setPendingChallenge(r) {
  const ch = r.body?.challenge;
  state.pendingChallenge = {
    challengeId: ch?.challengeId || ch?.id || ch?.challenge || null,
    raw: ch,
    identifier: state.pendingIdentifier,
    createdAt: new Date().toISOString(),
    resendAvailableAt: Date.now() + 30000,
  };
  log('warn', `登录需要验证码，challengeId=${JSON.stringify(state.pendingChallenge.challengeId)}`);
  log('info', '请查看邮箱/按页面提示，在面板输入验证码完成登录');
}

async function submitChallenge(code) {
  if (!state.pendingChallenge) throw new Error('没有待验证的登录');
  const { challengeId } = state.pendingChallenge;
  log('info', `提交验证码 ${code} ...`);

  const r = await request('POST', '/api/auth/login/challenge', {
    challengeId,
    code,
  }, { headers: { 'Content-Type': 'application/json' } });

  if (r.status === 200 && r.body?.token) {
    setAuthToken(r.body.token);
    state.pendingChallenge = null;
    log('success', '验证码校验通过，登录成功');
    await afterLogin();
    return true;
  }
  if (r.status === 200 && isChallenge(r)) {
    setPendingChallenge(r);
    throw new Error('还需要进一步验证');
  }
  const msg = r.body?.error || r.raw?.slice(0, 120) || `HTTP ${r.status}`;
  log('error', `验证码校验失败: ${msg}`);
  throw new Error(msg);
}

async function resendChallenge() {
  if (!state.pendingChallenge) throw new Error('没有待验证的登录');
  if (Date.now() < (state.pendingChallenge.resendAvailableAt || 0)) {
    throw new Error('重发过于频繁，请稍后再试');
  }
  const r = await request('POST', '/api/auth/login/challenge/resend', {
    challengeId: state.pendingChallenge.challengeId,
  }, { headers: { 'Content-Type': 'application/json' } });

  if (r.status === 200) {
    state.pendingChallenge.resendAvailableAt = Date.now() + 60000;
    log('success', '验证码已重新发送');
    return true;
  }
  const msg = r.body?.error || `HTTP ${r.status}`;
  log('warn', `重发失败: ${msg}`);
  throw new Error(msg);
}

async function login(identifier, password) {
  log('info', `登录 ${identifier} ...`);
  state.pendingIdentifier = identifier;
  state.authIdentifier = identifier;

  let r = null;
  for (let i = 0; i < 6; i++) {
    r = await loginAttempt(identifier, password);

    // 成功
    if (r.status === 200 && r.body?.token) break;

    // 需要验证码
    if (r.status === 200 && isChallenge(r)) {
      setPendingChallenge(r);
      return { needChallenge: true };
    }

    // 限流重试：固定 2 秒，最多 6 次（共 10s，比指数退避快得多）
    if (r.status === 429 || r.body?.code === 'TRAFFIC_BUSY') {
      if (i < 5) {
        log('warn', `服务繁忙(429)，2s 后重试 (${i + 1}/6)`);
        await new Promise((res) => setTimeout(res, 2000));
        continue;
      }
    }
    break;
  }

  if (r.status === 200 && isChallenge(r)) {
    setPendingChallenge(r);
    return { needChallenge: true };
  }

  if (r.status !== 200 || !r.body?.token) {
    const msg = r.body?.error || r.raw?.slice(0, 120) || `HTTP ${r.status}`;
    throw new Error(`登录失败: ${msg}`);
  }

  setAuthToken(r.body.token);
  state.pendingChallenge = null;
  log('info', '登录成功');

  // 后台异步获取用户信息（不阻塞启动）
  afterLogin()
    .catch((e) => log('warn', `获取账号信息失败: ${e.message}`))
    .finally(() => { state.loggingIn = false; });
  return { ok: true };
}

// 登录成功后的公共收尾
async function afterLogin() {
  // 用户信息只用于「展示」，失败不影响连接状态判定
  // 连接状态由 token + tenantId 决定（见 /api/status 的 connected 字段）
  for (let i = 0; i < 3; i++) {
    const me = await request('GET', '/api/auth/me');
    if (me.status === 200 && me.body?.user) {
      state.user = me.body.user;
      log('info', `账号: ${state.user.username || state.user.tag} · 邮箱验证=${state.user.emailVerified}`);
      break;
    }
    if (i < 2) {
      log('warn', `获取账号信息失败(${me.status})，2s 后重试 ${i + 1}/3`);
      await new Promise((r) => setTimeout(r, 2000));
    } else {
      // 不伪造 user！保持 null，前端会显示"账号信息暂不可用"
      log('warn', '账号信息获取失败（不影响连接状态，稍后自动重试）');
    }
  }

  let t = null;
  for (let i = 0; i < 5; i++) {
    const tenants = await request('GET', '/api/tenants');
    t = tenants.body?.items?.[0];
    if (t) break;
    if (i < 4) {
      log('warn', `取 tenant 失败(${tenants.status})，2s 后重试 ${i + 1}/5`);
      await new Promise((r2) => setTimeout(r2, 2000));
    }
  }
  if (!t) throw new Error('找不到 tenant（可能被限流）');
  state.tenantId = t.id;
  log('info', `tenant: ${t.name} (${t.packageId})`);

  saveRuntimeState();

  // tenant 就绪后立刻启动服务（签到 + 挂机 + 调度器）
  await startServices();
  state.loggingIn = false;
}

// ---------------- 签到 ----------------
async function refreshRewards() {
  if (!state.tenantId) return null;
  const r = await request('GET', `/api/tenants/${state.tenantId}/rewards`);
  if (r.status === 200 && r.body) {
    state.rewards = r.body;
    state.rewardsAt = Date.now();
    return r.body;
  }
  // 失败时返回缓存（429 限流很常见，不该让界面数据消失）
  return state.rewards || null;
}

async function tryClaim(force = false) {
  const rw = await refreshRewards();
  if (!rw) { log('warn', '读取奖励状态失败'); return { ok: false, reason: '读取状态失败' }; }

  if (!rw.daily?.canClaim) {
    if (force) {
      const last = rw.daily?.lastClaimISO;
      log('info', `今日已签到（上次 ${last}），连签 ${rw.daily?.currentStreak} 天`);
      return { ok: false, reason: '今日已签到', streak: rw.daily?.currentStreak, lastClaimISO: last };
    }
    return { ok: false, reason: 'already', streak: rw.daily?.currentStreak };
  }

  log('info', '执行签到...');
  const r = await request('POST', `/api/tenants/${state.tenantId}/rewards/claim`, {});

  if (r.status === 200) {
    const cents = r.body?.totalRewardCents ?? 0;
    const base = r.body?.baseRewardCents ?? 0;
    const bonus = r.body?.streakBonusCents ?? 0;
    log('success', `签到成功 +${(cents / 100).toFixed(2)} 美元（基础 ${(base / 100).toFixed(2)} + 连签 ${(bonus / 100).toFixed(2)}）`);
    await refreshRewards();
    return { ok: true, cents, base, bonus };
  }

  const msg = r.body?.error || '';
  if (/already claimed/i.test(msg)) {
    log('info', '今日已签到（服务端返回）');
    await refreshRewards();
    return { ok: false, reason: '今日已签到' };
  }

  log('warn', `签到返回 ${r.status}: ${msg.slice(0, 80)}`);
  return { ok: false, reason: msg || `HTTP ${r.status}` };
}

// ---------------- AFK ----------------
async function startAfk() {
  if (state.afkRunning) return true;
  if (!state.tenantId) return false;

  log('info', '启动 AFK 会话...');
  const r = await request('POST', `/api/tenants/${state.tenantId}/rewards/afk/start`, {});

  if (r.status === 200) {
    state.afkRunning = true;
    state.afkStoppedByCap = false;
    state.afkConsecutiveErrors = 0;
    log('success', 'AFK 已启动');
    startHeartbeatLoop();
    await refreshRewards();
    return true;
  }

  const err = r.body?.error || r.raw?.slice(0, 150) || `HTTP ${r.status}`;

  // 409 = 服务端已有会话，接管
  if (r.status === 409 || /already have an AFK connection/i.test(String(err))) {
    log('info', '服务端已有 AFK 会话，接管');
    state.afkRunning = true;
    state.afkStoppedByCap = false;
    state.afkConsecutiveErrors = 0;
    startHeartbeatLoop();
    await refreshRewards();
    return true;
  }

  // 429 = 限流，稍后重试
  if (r.status === 429) {
    log('warn', 'AFK 启动被限流，稍后重试');
    return false;
  }

  log('error', `AFK 启动失败: ${err}`);
  if (/cap|token|verify|challenge/i.test(String(err))) {
    log('warn', '需要人机验证：请在浏览器打开 Altare 的 AFK 页面手动通过一次');
  }
  return false;
}

function startHeartbeatLoop() {
  if (state.afkTimer) { clearInterval(state.afkTimer); state.afkTimer = null; }

  state.afkTimer = setInterval(async () => {
    try {
      const hb = await request('POST', `/api/tenants/${state.tenantId}/rewards/afk/heartbeat`, {});

      if (hb.status === 429) {
        state.afkConsecutiveErrors++;
        log('warn', `心跳限流(429)，会话保持 (连续${state.afkConsecutiveErrors}次)`);
        return;
      }

      if (hb.status === 401) {
        // request() 已经尝试过自动重新登录但没成功（例如等待邮箱验证码 / 网络故障）。
        // 不清空 AFK 状态、不进入重建循环，等重登恢复后下一个心跳自然续上。
        state.afkConsecutiveErrors++;
        if (state.afkConsecutiveErrors <= 3) {
          log('warn', '心跳返回 401（登录态失效），等待自动重新登录恢复');
        }
        return;
      }

      if (hb.status === 400 || hb.status === 404) {
        // 会话已失效
        state.afkConsecutiveErrors++;
        if (state.afkConsecutiveErrors >= 3) {
          log('warn', `会话已失效(${hb.status})，重建`);
          stopAfk();
          scheduleAfkRestart(15000);
        }
        return;
      }

      if (hb.status !== 200) {
        state.afkConsecutiveErrors++;
        if (state.afkConsecutiveErrors <= 10) {
          log('warn', `心跳异常 ${hb.status}（连续${state.afkConsecutiveErrors}次，会话保持）`);
          return;
        }
        log('warn', `心跳连续失败 ${state.afkConsecutiveErrors} 次，重建会话`);
        stopAfk();
        scheduleAfkRestart(15000);
        return;
      }

      // 成功
      state.heartbeatCount++;
      state.afkConsecutiveErrors = 0;
      state.lastHeartbeat = new Date().toISOString();

      // 每 20 次心跳检查日上限
      if (state.heartbeatCount % 20 === 0) {
        await refreshRewards();
        const afk = state.rewards?.afk;
        if (afk && afk.dailyCapCents > 0) {
          const earned = afk.earnedTodayCents ?? 0;
          const cap = afk.dailyCapCents;
          if (earned >= cap) {
            log('success', `已达日上限 ${(cap / 100).toFixed(2)} 美元，停止挂机等次日`);
            stopAfk();
            state.afkStoppedByCap = true;
            state.afkCapReachedAt = new Date().toISOString();
            return;
          }
          log('info', `收益 ${(earned / 100).toFixed(2)} / ${(cap / 100).toFixed(2)} 美元`);
        }
      }
    } catch (e) {
      state.afkConsecutiveErrors++;
      log('warn', `心跳异常: ${e.message}`);
    }
  }, CONFIG.afkHeartbeatMs);
}

function scheduleAfkRestart(delayMs = 10000) {
  if (state.afkRestartTimer) clearTimeout(state.afkRestartTimer);
  state.afkRestartAttempts = (state.afkRestartAttempts || 0) + 1;
  const delay = Math.min(delayMs * Math.pow(1.6, state.afkRestartAttempts - 1), 300000);
  log('info', `${Math.round(delay / 1000)}s 后重启 AFK（第 ${state.afkRestartAttempts} 次）`);

  state.afkRestartTimer = setTimeout(async () => {
    const ok = await startAfk();
    if (ok) {
      state.afkRestartAttempts = 0;
      log('success', 'AFK 重启成功');
      state.afkRestartTimer = null;
    } else {
      scheduleAfkRestart(10000);
    }
  }, delay);
}

function stopAfk() {
  if (state.afkTimer) { clearInterval(state.afkTimer); state.afkTimer = null; }
  if (!state.afkRunning) return;
  state.afkRunning = false;
  request('POST', `/api/tenants/${state.tenantId}/rewards/afk/stop`, {}).catch(() => { });
  log('info', 'AFK 已停止');
}

// ---------------- 主流程 ----------------
// 返回 { needChallenge:true } 表示需要用户输入验证码
async function bootstrap(identifier, password) {
  const res = await login(identifier, password);
  if (res?.needChallenge) return { needChallenge: true };
  // startServices 由 afterLogin（异步）触发，不阻塞登录响应
  return { ok: true };
}

// 登录成功后启动签到与挂机
async function startServices() {
  // 只拉一次奖励状态，tryClaim 复用（避免启动时多次请求撞限流）
  const rw = await refreshRewards();

  if (rw?.daily?.canClaim) {
    await tryClaim();
  } else if (rw) {
    log('info', `今日已签到（连签 ${rw.daily?.currentStreak} 天）`);
  }

  const ok = await startAfk();
  if (!ok) {
    log('warn', '首次 AFK 启动失败，60s 后重试');
    scheduleAfkRestart(60000);
  }

  startScheduler();
}

// 调度器：每分钟检查一次，到点签到 + AFK 维护
function startScheduler() {
  if (state.claimTimer) clearInterval(state.claimTimer);

  state.claimTimer = setInterval(async () => {
    try {
      // ⓪ 登录态维护：token 临近过期时主动重新登录（401 兜底在 request() 里）
      if (state.token && !state.pendingChallenge && tokenNeedsRefresh()) {
        await relogin('token 即将过期');
      }

      // ① 定时签到：到达当天随机时刻且今天还没签
      if (settings.autoClaim) {
        const now = new Date();
        const todayKey = now.toISOString().slice(0, 10);
        const nowMinutes = now.getHours() * 60 + now.getMinutes();
        const target = getTodayClaimTime(todayKey);

        if (nowMinutes >= target.totalMinutes && state.lastAutoClaimDay !== todayKey) {
          const rw = await refreshRewards();
          if (rw?.daily?.canClaim) {
            const hourStr = String(Math.floor(target.totalMinutes / 60)).padStart(2, '0');
            const minStr = String(target.totalMinutes % 60).padStart(2, '0');
            log('info', `到达今日签到时刻 ${hourStr}:${minStr}（基准 ${String(settings.claimHour).padStart(2,'0')}:${String(settings.claimMinute).padStart(2,'0')}，波动 ${target.delta >= 0 ? '+' : ''}${target.delta} 分）`);
            const res = await tryClaim();
            if (res?.ok) state.lastAutoClaimDay = todayKey;
          } else if (rw) {
            state.lastAutoClaimDay = todayKey;
            log('info', `今日已签到（连签 ${rw.daily?.currentStreak} 天）`);
          }
        }
      }

      // ② user 信息缺失时补拉（不影响 connected 状态，只影响展示）
      if (state.token && state.tenantId && !state.user) {
        const me = await request('GET', '/api/auth/me');
        if (me.status === 200 && me.body?.user) {
          state.user = me.body.user;
          log('info', `账号信息已补全: ${state.user.username || state.user.tag}`);
        }
      }

      // ③ AFK 维护
      if (!state.afkRunning && state.afkStoppedByCap) {
        const rw = await refreshRewards();
        const afk = rw?.afk;
        if (afk) {
          const earned = afk.earnedTodayCents ?? 0;
          const cap = afk.dailyCapCents ?? 0;
          const utcDate = new Date().toISOString().slice(0, 10);
          if (earned < cap) {
            log('success', `服务端已重置(UTC ${utcDate})，重启 AFK`);
            state.afkStoppedByCap = false;
            state.afkCapReachedAt = null;
            state.lastAutoClaimDay = null;
            if (settings.autoAfk) await startAfk();
          } else {
            log('info', `仍在同一 UTC 日(${utcDate})，继续等待`);
          }
        }
      } else if (!state.afkRunning && !state.afkStoppedByCap && state.tenantId && !state.afkRestartTimer) {
        if (settings.autoAfk) {
          log('info', 'AFK 未运行，安排恢复');
          scheduleAfkRestart(15000);
        }
      }
    } catch (e) {
      log('error', `调度异常: ${e.message}`);
    }
  }, 60 * 1000);   // 每分钟检查一次
}

// ---------------- 页面 ----------------

const DASH_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Altare 面板</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0f1117;color:#e4e6eb;padding:18px;line-height:1.5}
.wrap{max-width:1000px;margin:0 auto}
.head{display:flex;justify-content:space-between;align-items:center;margin-bottom:18px;flex-wrap:wrap;gap:10px}
h1{font-size:19px;font-weight:600}
.meta{font-size:12px;color:#6b7280;font-family:ui-monospace,monospace}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:13px;margin-bottom:18px}
.card{background:#1a1d26;border:1px solid #252932;border-radius:10px;padding:16px}
.card h3{font-size:11px;color:#8b8f9a;text-transform:uppercase;letter-spacing:.5px;margin-bottom:9px;font-weight:600}
.big{font-size:26px;font-weight:700;font-family:ui-monospace,monospace}
.green{color:#4ade80}.blue{color:#60a5fa}.amber{color:#fbbf24}.red{color:#f87171}
.sm{font-size:11px;color:#6b7280;margin-top:5px;font-family:ui-monospace,monospace}
.badge{display:inline-block;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600}
.b-ok{background:#14351f;color:#4ade80}
.b-bad{background:#351416;color:#f87171}
.b-warn{background:#352e14;color:#fbbf24}
.row{display:flex;gap:9px;flex-wrap:wrap;margin-bottom:16px}
button{background:#2563eb;color:#fff;border:0;padding:8px 15px;border-radius:6px;cursor:pointer;font-size:13px}
button.sec{background:#374151}
.logbox{background:#0a0c10;border:1px solid #252932;border-radius:8px;padding:12px;max-height:340px;overflow-y:auto;
font-family:ui-monospace,monospace;font-size:11.5px}
.logline{padding:2px 0}
.lt{color:#5a6070}
.li{color:#60a5fa}.ls{color:#4ade80}.lw{color:#fbbf24}.le{color:#f87171}
.bar{height:4px;background:#1e2430;border-radius:2px;margin-top:8px;overflow:hidden}
.bar>i{display:block;height:100%;background:#22c55e;border-radius:2px;transition:width .4s}
input.field{width:100%;background:#0e1117;border:1px solid #2a2f3a;border-radius:6px;padding:9px 11px;
color:#e4e6eb;font-size:13px;margin-bottom:10px;outline:none}
input.field:focus{border-color:#2563eb}
</style></head>
<body><div class="wrap">
<div class="head">
  <div><h1>Altare 自动挂机</h1><div class="meta" id="meta">加载中...</div></div>
  <button class="sec" onclick="logout()" style="padding:6px 12px;font-size:12px">退出</button>
</div>

<!-- Altare 账号登录 -->
<div class="card" id="altareBox" style="margin-bottom:16px">
  <h3>Altare 账号</h3>

  <!-- 未登录：显示表单 -->
  <div id="altareForm">
    <div style="font-size:13px;color:#fbbf24;margin-bottom:12px" id="altareHint">未连接 Altare 账号</div>
    <label style="display:block;font-size:12px;color:#8b8f9a;margin-bottom:6px">账号 / 邮箱</label>
    <input class="field" id="aid" autocomplete="username" placeholder="Altare 用户名或邮箱">
    <label style="display:block;font-size:12px;color:#8b8f9a;margin-bottom:6px">密码</label>
    <input class="field" id="apw" type="password" autocomplete="current-password" placeholder="Altare 密码">
    <button onclick="altareLogin()" id="abtn">连接并启动挂机</button>
    <div id="aerr" style="color:#f87171;font-size:13px;margin-top:10px;min-height:18px"></div>

    <!-- 验证码（按需显示） -->
    <div id="chBox" style="display:none;margin-top:14px;padding-top:14px;border-top:1px solid #252932">
      <label style="display:block;font-size:12px;color:#fbbf24;margin-bottom:6px">需要验证码</label>
      <input class="field" id="acode" inputmode="numeric" autocomplete="one-time-code" placeholder="请输入验证码">
      <button onclick="submitCode()" id="cbtn">提交验证码</button>
      <button class="sec" onclick="resendCode()" style="margin-top:8px">重新发送</button>
    </div>
  </div>

  <!-- 已登录：显示状态 -->
  <div id="altareInfo" style="display:none">
    <div style="font-size:14px;color:#4ade80;margin-bottom:8px" id="altareUser">已连接</div>
    <div class="sm" id="altareDetail"></div>
    <button class="sec" onclick="altareRelogin()" style="margin-top:12px;font-size:12px;padding:6px 12px">重新登录</button>
  </div>
</div>

<div class="grid">
  <div class="card"><h3>钱包余额</h3><div class="big green" id="bal">-</div><div class="sm" id="balSub">-</div></div>
  <div class="card"><h3>今日 AFK 收益</h3><div class="big blue" id="earn">-</div>
    <div class="sm" id="capSub">-</div><div class="bar"><i id="barIn" style="width:0%"></i></div></div>
  <div class="card"><h3>AFK 状态</h3><div class="big amber" id="afk">-</div><div class="sm" id="afkSub">-</div></div>
  <div class="card"><h3>连续签到</h3><div class="big blue" id="streak">-</div><div class="sm" id="streakSub">-</div></div>
</div>

<div class="row">
  <button onclick="act('claim')">立即签到</button>
  <button onclick="act('afk/start')" class="sec">启动 AFK</button>
  <button onclick="act('afk/stop')" class="sec">停止 AFK</button>
  <button onclick="act('refresh')" class="sec">刷新</button>
</div>
<div id="msg" style="font-size:13px;color:#8b8f9a;margin-bottom:14px;min-height:18px"></div>

<div class="card" style="margin-bottom:16px">
  <h3>自动签到设置</h3>
  <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:flex-end">
    <div>
      <label style="display:block;font-size:12px;color:#8b8f9a;margin-bottom:6px">每天签到时间</label>
      <div style="display:flex;gap:6px;align-items:center">
        <input id="ch" type="number" min="0" max="23" style="width:70px;background:#0e1117;border:1px solid #2a2f3a;
          border-radius:6px;padding:8px;color:#e4e6eb;font-size:14px;text-align:center">
        <span style="color:#6b7280">:</span>
        <input id="cm" type="number" min="0" max="59" style="width:70px;background:#0e1117;border:1px solid #2a2f3a;
          border-radius:6px;padding:8px;color:#e4e6eb;font-size:14px;text-align:center">
      </div>
    </div>
    <div>
      <label style="display:block;font-size:12px;color:#8b8f9a;margin-bottom:6px">随机波动</label>
      <div style="display:flex;gap:6px;align-items:center">
        <span style="color:#6b7280">±</span>
        <input id="cj" type="number" min="0" max="180" style="width:70px;background:#0e1117;border:1px solid #2a2f3a;
          border-radius:6px;padding:8px;color:#e4e6eb;font-size:14px;text-align:center">
        <span style="color:#6b7280;font-size:12px">分钟</span>
      </div>
    </div>
    <div>
      <label style="display:block;font-size:12px;color:#8b8f9a;margin-bottom:6px">
        <input type="checkbox" id="ac" style="vertical-align:middle"> 自动签到
      </label>
      <label style="display:block;font-size:12px;color:#8b8f9a">
        <input type="checkbox" id="aa" style="vertical-align:middle"> 自动 AFK
      </label>
    </div>
    <button onclick="saveSettings()">保存设置</button>
  </div>
  <div class="sm" id="setInfo" style="margin-top:10px"></div>
  <div class="sm" id="todayInfo" style="margin-top:4px;color:#4ade80"></div>
</div>

<div class="card"><h3>运行日志</h3><div class="logbox" id="logs"></div></div>
</div>
<script>
const m = (c)=>(c==null?'-':'$'+(c/100).toFixed(2));
const cls = {'info':'li','success':'ls','warn':'lw','error':'le'};
let settingsLoaded = false;

async function loadSettings(){
  try{
    const r = await fetch('/api/settings');
    if(r.status===401) return;
    const s = await r.json();
    document.getElementById('ch').value = s.claimHour;
    document.getElementById('cm').value = s.claimMinute;
    document.getElementById('cj').value = s.claimJitterMinutes;
    document.getElementById('ac').checked = s.autoClaim;
    document.getElementById('aa').checked = s.autoAfk;
    document.getElementById('setInfo').textContent =
      '基准 ' + s.today.base + ' · 波动 ±' + s.claimJitterMinutes + ' 分' +
      (s.autoClaim?'':' · 自动签到已关闭') + (s.autoAfk?'':' · 自动AFK已关闭');
    document.getElementById('todayInfo').textContent =
      '今日实际签到时刻：' + s.today.today + '（' + s.today.deltaText + '）';
    settingsLoaded = true;
  }catch(e){}
}

async function saveSettings(){
  try{
    const r = await fetch('/api/settings',{
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({
        claimHour: parseInt(document.getElementById('ch').value,10),
        claimMinute: parseInt(document.getElementById('cm').value,10),
        claimJitterMinutes: parseInt(document.getElementById('cj').value,10),
        autoClaim: document.getElementById('ac').checked,
        autoAfk: document.getElementById('aa').checked
      })
    });
    const d = await r.json();
    document.getElementById('msg').textContent = d.ok ? '设置已保存' : ('保存失败: '+(d.error||''));
    loadSettings();
  }catch(e){ document.getElementById('msg').textContent = '保存失败: '+e.message; }
}

async function load(){
  try{
    const r = await fetch('/api/status');
    if(r.status===401){ location.href='/login'; return; }
    const d = await r.json();
    const rw = d.rewards || {};
    document.getElementById('meta').textContent =
      (d.user?d.user.tag:'') + ' · ' + (d.tenantId||'').slice(0,8) + ' · 运行 ' + d.uptime +
      (d.heartbeatCount?(' · 心跳'+d.heartbeatCount):'');

    // ---- Altare 账号区域切换 ----
    // 连接状态由后端判定（token + tenantId），不依赖 user 是否存在
    const connected = !!d.connected;
    document.getElementById('altareForm').style.display = connected ? 'none' : 'block';
    document.getElementById('altareInfo').style.display = connected ? 'block' : 'none';

    if(connected){
      const u = d.user;
      // user 缺失时明确告知，而不是伪造或留空
      const uname = u ? (u.username || u.tag || '(未知)') : '(账号信息暂不可用)';
      document.getElementById('altareUser').textContent = '已连接：' + uname;

      const parts = [];
      if(u){
        if(u.email) parts.push(u.email);
        if(u.emailVerified !== null && u.emailVerified !== undefined) {
          parts.push('邮箱验证=' + (u.emailVerified ? '是' : '否'));
        }
        if(u.tag && u.tag !== u.username) parts.push('标签 ' + u.tag);
      } else {
        parts.push('账号详情稍后自动刷新');
      }
      parts.push('tenant ' + (d.tenantId||'').slice(0,8));
      document.getElementById('altareDetail').textContent = parts.join(' · ');
    } else if(d.pendingChallenge){
      document.getElementById('altareHint').textContent = '等待验证码';
    } else if(!d.loggingIn){
      // 只有确认没在登录中，才显示"未连接"，避免过渡期误报
      const hint = document.getElementById('altareHint');
      if(!hint.innerHTML.includes('正在')) hint.textContent = '未连接 Altare 账号';
    }

    // 需要邮箱验证码（含自动重新登录触发）时，确保验证码输入框可见
    if(d.pendingChallenge){
      document.getElementById('altareForm').style.display = 'block';
      document.getElementById('chBox').style.display = 'block';
      document.getElementById('altareHint').textContent = '等待验证码（自动重新登录需要）';
    }

    if(d.wallet!=null){
      document.getElementById('bal').textContent = m(d.wallet.balanceCents);
      const age = d.walletAge;
      const ageText = age == null ? ''
        : age < 10 ? ' · 刚刚'
        : age < 60 ? (' · ' + age + '秒前')
        : (' · ' + Math.floor(age/60) + '分钟前');
      document.getElementById('balSub').textContent =
        d.wallet.balanceCents+' 分 ('+(d.wallet.balanceCents/250).toFixed(0)+' bolts)'+ageText;
    }
    if(rw.afk){
      const e = rw.afk.earnedTodayCents||0, c = rw.afk.dailyCapCents||1;
      document.getElementById('earn').textContent = m(e);
      document.getElementById('capSub').textContent = '上限 '+m(c)+' · 剩余 '+m(c-e)+' · '+rw.afk.estimatedPerMinuteCents+'分/分';
      document.getElementById('barIn').style.width = Math.min(100,(e/c*100))+'%';
    }
    document.getElementById('afk').innerHTML = d.afkRunning
      ? '<span class="badge b-ok">运行中</span>'
      : (d.afkStoppedByCap ? '<span class="badge b-warn">已达上限</span>' : '<span class="badge b-bad">已停止</span>');

    // 副标题必须与主状态一致：运行中就只说心跳情况，不能出现"未运行"
    let afkSub;
    if (d.afkRunning) {
      afkSub = d.lastHeartbeat
        ? ('最后心跳 ' + new Date(d.lastHeartbeat).toLocaleTimeString('zh-CN')
           + (d.heartbeatCount ? ('（共 ' + d.heartbeatCount + ' 次）') : ''))
        : '等待首次心跳…';
    } else if (d.afkStoppedByCap) {
      afkSub = '等待次日服务端归零';
    } else if (d.loggingIn) {
      afkSub = '正在连接…';
    } else {
      afkSub = '未运行';
    }
    document.getElementById('afkSub').textContent = afkSub;

    if(rw.daily){
      document.getElementById('streak').textContent = rw.daily.currentStreak + ' 天';
      document.getElementById('streakSub').innerHTML = rw.daily.canClaim
        ? '<span class="badge b-ok">可签到</span> +'+m(rw.daily.totalRewardCents)
        : '<span class="badge b-warn">已签到</span> 明日 +'+m(rw.daily.totalRewardCents);
    }

    let lh='';
    for(const l of (d.logs||[]).slice(0,70)){
      lh += '<div class="logline"><span class="lt">'+l.t.slice(11,19)+'</span> <span class="'+(cls[l.level]||'')+'">['+l.level+']</span> '+l.msg+'</div>';
    }
    document.getElementById('logs').innerHTML = lh;

    if(!settingsLoaded) loadSettings();
  }catch(e){ document.getElementById('meta').textContent='连接失败: '+e.message; }
}
async function act(a){
  const el=document.getElementById('msg'); el.textContent='执行中...';
  try{
    const r=await fetch('/api/action/'+a,{method:'POST'});
    const d=await r.json();
    el.textContent=d.message||'完成'; load();
  }catch(e){ el.textContent='失败: '+e.message; }
}
async function logout(){
  await fetch('/api/logout',{method:'POST'});
  location.href='/login';
}

// ---------- Altare 账号登录 ----------
async function altareLogin(){
  const btn=document.getElementById('abtn'), err=document.getElementById('aerr');
  const id=document.getElementById('aid').value.trim();
  const pw=document.getElementById('apw').value;
  if(!id||!pw){ err.textContent='请填写账号和密码'; return; }
  btn.disabled=true; btn.textContent='连接中...'; err.textContent='';

  // 进入"连接中"过渡态：隐藏表单错误，显示进度提示
  document.getElementById('altareHint').innerHTML =
    '<span style="color:#60a5fa">正在连接 Altare，请稍候…</span>';

  try{
    const r=await fetch('/api/login',{
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({identifier:id, password:pw})
    });
    const d=await r.json();

    if(d.ok){
      document.getElementById('apw').value='';
      // 轮询等待数据就绪（最多 30 秒），期间不显示任何红字
      await waitForConnected(30);
      load();
      return;
    }

    if(d.needChallenge){
      document.getElementById('chBox').style.display='block';
      document.getElementById('acode').focus();
      err.textContent='该账号需要验证码，请查收邮箱/短信';
      document.getElementById('altareHint').textContent='等待验证码';
      btn.textContent='等待验证码'; btn.style.opacity='0.5';
      return;
    }

    err.textContent=d.error||'登录失败';
    document.getElementById('altareHint').textContent='未连接 Altare 账号';
  }catch(e){
    err.textContent='请求失败: '+e.message;
    document.getElementById('altareHint').textContent='未连接 Altare 账号';
  }
  btn.disabled=false; btn.textContent='连接并启动挂机'; btn.style.opacity='1';
}

// 轮询 status 直到真正连上（后端 connected = token + tenantId 都就绪）
async function waitForConnected(maxSeconds){
  for(let i=0;i<maxSeconds;i++){
    try{
      const r=await fetch('/api/status');
      if(r.ok){
        const d=await r.json();
        if(d.connected){
          document.getElementById('altareHint').textContent='';
          return true;
        }
        const left=maxSeconds-i;
        document.getElementById('altareHint').innerHTML =
          '<span style="color:#60a5fa">正在同步账号数据… ('+left+'s)</span>';
      }
    }catch(_){}
    await new Promise(res=>setTimeout(res,1000));
  }
  return false;
}

async function submitCode(){
  const btn=document.getElementById('cbtn'), err=document.getElementById('aerr');
  const code=document.getElementById('acode').value.trim();
  if(!code){ err.textContent='请输入验证码'; return; }
  btn.disabled=true; btn.textContent='校验中...'; err.textContent='';
  try{
    const r=await fetch('/api/login/challenge',{
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({code})
    });
    const d=await r.json();
    if(d.ok){
      document.getElementById('chBox').style.display='none';
      document.getElementById('acode').value='';
      setTimeout(load, 1500);
      return;
    }
    err.textContent=d.error||'验证码错误';
  }catch(e){ err.textContent='请求失败: '+e.message; }
  btn.disabled=false; btn.textContent='提交验证码';
}

async function resendCode(){
  const err=document.getElementById('aerr');
  err.textContent='发送中...';
  try{
    const r=await fetch('/api/login/challenge/resend',{method:'POST'});
    const d=await r.json();
    err.textContent=d.ok?'验证码已重新发送':(d.error||'发送失败');
  }catch(e){ err.textContent='失败: '+e.message; }
}

async function altareRelogin(){
  // 清掉本地凭据，回到未登录状态
  if(!confirm('清除已保存的 Altare 账号，重新输入？')) return;
  try{
    await fetch('/api/action/forget-cred',{method:'POST'});
    location.reload();
  }catch(e){ alert('失败: '+e.message); }
}

load(); setInterval(load,5000);
</script></body></html>`;

// ---------------- HTTP 服务 ----------------
function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];

  // ---------- 面板登录 ----------
  if (url === '/login') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(LOGIN_HTML);
  }

  if (url === '/api/panel/login' && req.method === 'POST') {
    const body = await readBody(req);
    const r = panelAuth.verifyLogin(body.user, body.password);
    if (!r.ok) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: r.error }));
    }
    log('info', `面板登录成功: ${body.user}`);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'cache-control': 'no-store',
      'Set-Cookie': panelAuth.issueCookie(req),
    });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (url === '/api/panel/logout' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': panelAuth.clearCookie(req) });
    return res.end(JSON.stringify({ ok: true }));
  }

  // ---------- 门禁：以下所有路由都需通过面板登录 ----------
  if (!panelAuth.check(req, res)) return;

  // 登录接口
  if (url === '/api/login' && req.method === 'POST') {
    const body = await readBody(req);
    state.loggingIn = true;
    try {
      const res1 = await bootstrap(body.identifier, body.password);

      if (res1?.needChallenge) {
        // 需要验证码：先保存账号密码（加密），等用户提交 code
        credstore.saveEncrypted(CRED_FILE, {
          identifier: body.identifier,
          password: body.password,
          savedAt: new Date().toISOString(),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: false,
          needChallenge: true,
          challengeId: state.pendingChallenge?.challengeId ?? null,
          error: '需要验证码，请输入验证码完成登录',
        }));
      }

      credstore.saveEncrypted(CRED_FILE, {
        identifier: body.identifier,
        password: body.password,
        savedAt: new Date().toISOString(),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  // 提交验证码
  if (url === '/api/login/challenge' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      await submitChallenge(String(body.code || '').trim());
      await startServices();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  // 重发验证码
  if (url === '/api/login/challenge/resend' && req.method === 'POST') {
    try {
      await resendChallenge();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  // 清除已保存的 Altare 凭据
  if (url === '/api/action/forget-cred' && req.method === 'POST') {
    try { fs.unlinkSync(CRED_FILE); } catch { }
    stopAfk();
    state.token = null;
    state.user = null;
    state.tenantId = null;
    state.rewards = null;
    state.pendingChallenge = null;
    state.lastAutoClaimDay = null;
    state.tokenIssuedAt = null;
    state.tokenExpiresAt = null;
    state.authIdentifier = null;
    state.reloginFailures = 0;
    state.reloginLastAttemptAt = 0;
    log('info', '已清除 Altare 凭据，请重新登录');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  // 设置读写
  if (url === '/api/settings') {
    if (req.method === 'POST') {
      const body = await readBody(req);
      settings = {
        ...settings,
        claimHour: Math.max(0, Math.min(23, parseInt(body.claimHour ?? settings.claimHour, 10) || 0)),
        claimMinute: Math.max(0, Math.min(59, parseInt(body.claimMinute ?? settings.claimMinute, 10) || 0)),
        claimJitterMinutes: Math.max(0, Math.min(180, parseInt(body.claimJitterMinutes ?? settings.claimJitterMinutes, 10) || 0)),
        autoClaim: !!body.autoClaim,
        autoAfk: !!body.autoAfk,
      };
      saveSettings(settings);
      const d = describeClaimTime();
      log('info', `设置已保存：基准 ${d.base}（波动 ±${settings.claimJitterMinutes} 分）→ 今日 ${d.today}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, settings, today: d }));
    }
    const d = describeClaimTime();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ...settings, today: d }));
  }

  // 修改面板密码
  if (url === '/api/panel/password' && req.method === 'POST') {
    const body = await readBody(req);
    const cur = panelAuth.verifyLogin(panelAuth.user, String(body.current || ''));
    if (!cur.ok) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: '当前密码不正确' }));
    }
    const np = String(body.newPassword || '');
    if (np.length < 10) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: '新密码至少 10 位' }));
    }
    const { hashPassword } = require('./panelauth');
    settings.panel = settings.panel || {};
    settings.panel.pass_hash = hashPassword(np);
    saveSettings(settings);
    reloadPanelAuth();
    log('info', '面板密码已更新，所有旧会话失效');
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': panelAuth.issueCookie(req) });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (url === '/api/logout' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': panelAuth.clearCookie(req) });
    return res.end(JSON.stringify({ ok: true }));
  }

  // 面板页面（门禁已在前面统一处理）
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(DASH_HTML);
  }

  if (url === '/api/status') {
    // 钱包：成功则缓存；失败（429 等）复用上次缓存，避免前端余额忽隐忽现
    try {
      const w = await request('GET', `/api/tenants/${state.tenantId}/wallet`);
      if (w.status === 200 && w.body) {
        state.wallet = w.body;
        state.walletAt = Date.now();
      }
    } catch { }

    const up = Date.now() - new Date(state.startedAt).getTime();
    const h = Math.floor(up / 3600000), mn = Math.floor((up % 3600000) / 60000);
    const walletAge = state.walletAt ? Math.round((Date.now() - state.walletAt) / 1000) : null;

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      // connected = 真实信号：有 token 且拿到 tenantId
      // user 只用于展示，缺失不代表未连接
      connected: !!(state.token && state.tenantId),
      user: state.user,           // 可能为 null（账号信息拉取失败）
      userMissing: !state.user,   // 明确告诉前端「信息暂缺」
      tenantId: state.tenantId,
      rewards: state.rewards,
      wallet: state.wallet || null,
      walletAge,
      afkRunning: state.afkRunning,
      afkStoppedByCap: state.afkStoppedByCap,
      heartbeatCount: state.heartbeatCount,
      lastHeartbeat: state.lastHeartbeat,
      uptime: `${h}h${mn}m`,
      panelAuthEnabled: panelAuth.enabled,
      pendingChallenge: !!state.pendingChallenge,
      tokenExpiresAt: state.tokenExpiresAt || null,
      reloginFailures: state.reloginFailures,
      loggingIn: !!state.loggingIn,
      logs: state.logs.slice(0, 80),
    }));
  }

  if (url.startsWith('/api/action/')) {
    const action = url.replace('/api/action/', '');
    let message = '';
    try {
      if (action === 'claim') { await tryClaim(); message = '签到检查完成'; }
      else if (action === 'afk/start') {
        stopAfk();
        await new Promise((r) => setTimeout(r, 800));
        const ok = await startAfk();
        message = ok ? 'AFK 已启动' : '启动失败（可能被限流），见日志';
      }
      else if (action === 'afk/stop') { stopAfk(); message = 'AFK 已停止'; }
      else if (action === 'refresh') {
        await refreshRewards();
        message = '已刷新';
      }
      else message = '未知操作';
    } catch (e) { message = '错误: ' + e.message; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ message }));
  }

  res.writeHead(404);
  res.end('Not Found');
});

// ---------------- 启动 ----------------
(async () => {
  server.listen(CONFIG.port, CONFIG.host, () => {
    log('success', `面板已启动 http://${CONFIG.host}:${CONFIG.port}`);
  });

  // 有已保存凭据则自动登录（免手动）
  const cred = credstore.loadEncrypted(CRED_FILE);
  if (cred?.identifier && cred?.password) {
    log('info', '发现已保存凭据，自动登录');
    try {
      await bootstrap(cred.identifier, cred.password);
      log('success', '自动登录完成，挂机已启动');
    } catch (e) {
      log('error', `自动登录失败: ${e.message}（请打开网页手动登录）`);
    }
  } else {
    log('info', '未找到凭据，请打开网页登录');
  }
})();

process.on('SIGTERM', () => { stopAfk(); process.exit(0); });
process.on('SIGINT', () => { stopAfk(); process.exit(0); });
