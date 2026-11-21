'use strict';
// 面板登录：会话 Cookie + Basic 双通道
//   - 页面/浏览器：登录页 POST /api/panel/login → 签名 Cookie（HttpOnly, SameSite=Strict, 7 天）
//   - API/脚本：Authorization: Basic（照旧支持）
// 启用方式（任选其一）：
//   1) env ALTARE_PANEL_USER（默认 admin）+ ALTARE_PANEL_PASSWORD
//   2) env ALTARE_PANEL_PASSWORD_HASH —— scrypt 格式 "salt:hash" 或 sha256 hex（兼容）
//   3) data/settings.json -> { "panel": { "pass_hash": "<同上>" } }
// 三者都未配置 = 不启用（仅建议内网使用）
const crypto = require('crypto');

const COOKIE_NAME = 'altare_panel';
const COOKIE_TTL_MS = 7 * 24 * 3600 * 1000; // 7 天
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LIMIT = 8;

// scrypt 参数（N=16384 约 50ms/次，平衡安全与体验）
const SCRYPT_N = 16384;
const SCRYPT_r = 8;
const SCRYPT_p = 1;
const SCRYPT_KEYLEN = 64;

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function hmacHex(key, msg) { return crypto.createHmac('sha256', key).update(msg).digest('hex'); }
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------- 密码哈希：scrypt ----------
// 格式: scrypt$N$r$p$<salt_hex>$<hash_hex>
function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16);
  const h = crypto.scryptSync(String(password), s, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_r, p: SCRYPT_p, maxmem: 64 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_r}$${SCRYPT_p}$${s.toString('hex')}$${h.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored).split('$');
  if (parts[0] !== 'scrypt' || parts.length !== 6) return null; // 不是 scrypt 格式
  const [, N, r, p, saltHex, hashHex] = parts;
  try {
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length, {
      N: Number(N), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024,
    });
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

class PanelAuth {
  constructor(config, log) {
    this.log = log || { info() { }, warn() { }, error() { } };
    this.user = String(process.env.ALTARE_PANEL_USER || 'admin').trim() || 'admin';

    let stored = String(process.env.ALTARE_PANEL_PASSWORD_HASH || '').trim().toLowerCase();
    const pass = String(process.env.ALTARE_PANEL_PASSWORD || '');

    // 优先级：显式 hash > 明文密码（现场生成 scrypt）> settings
    if (!stored && pass) {
      stored = hashPassword(pass);
      this.log.info('面板密码已用 scrypt 加密（来自 ALTARE_PANEL_PASSWORD）');
    }
    if (!stored && config && config.panel && config.panel.pass_hash) {
      stored = String(config.panel.pass_hash).trim().toLowerCase();
    }

    // 支持两种格式：scrypt$... 或 兼容旧的 sha256 hex
    if (stored.startsWith('scrypt$')) {
      this.algo = 'scrypt';
      this.stored = stored;
      this.enabled = true;
    } else if (/^[0-9a-f]{64}$/.test(stored)) {
      this.algo = 'sha256';   // 旧格式兼容
      this.stored = stored;
      this.enabled = true;
      this.log.warn('面板正在使用旧版 sha256 哈希，建议改用 scrypt');
    } else {
      this.algo = null;
      this.stored = '';
      this.enabled = false;
    }

    this.hash = this.stored;
    // Cookie 密钥派生自 stored（密码变则所有会话失效）
    this._cookieKey = crypto.createHash('sha256')
      .update('altare-panel-cookie-v2:' + (this.stored || 'none')).digest();
    this._fails = [];
  }

  // ---------- 凭证校验（登录表单用，带节流） ----------
  verifyLogin(user, password) {
    if (!this.enabled) return { ok: true };
    const now = Date.now();
    this._fails = this._fails.filter((t) => now - t < FAIL_WINDOW_MS);
    if (this._fails.length >= FAIL_LIMIT) {
      const wait = Math.ceil((FAIL_WINDOW_MS - (now - this._fails[0])) / 60000);
      return { ok: false, error: `尝试次数过多，约 ${Math.max(wait, 1)} 分钟后再试` };
    }

    let ok = false;
    if (this.algo === 'scrypt') {
      // scrypt 哈希是 "user 无关" 的，先校验用户名，再校验密码
      if (safeEq(String(user || '').trim(), this.user)) {
        ok = verifyPassword(password, this.stored) === true;
      } else {
        // 用户名错也走一次 scrypt，避免时序泄露
        verifyPassword(password, this.stored);
        ok = false;
      }
    } else {
      // 兼容旧的 sha256(user:password)
      const pair = String(user || '') + ':' + String(password || '');
      if (pair.length <= 256) ok = safeEq(sha256(pair), this.stored);
    }

    if (ok) { this._fails = []; return { ok: true }; }
    this._fails.push(now);
    return { ok: false, error: '用户名或密码不对' };
  }

  // ---------- Cookie ----------
  issueCookie(req) {
    return this._cookie(req, Date.now() + COOKIE_TTL_MS, Math.floor(COOKIE_TTL_MS / 1000));
  }

  clearCookie(req) {
    return this._cookie(req, 0, 0);
  }

  _cookie(req, exp, maxAge) {
    const parts = [
      `${COOKIE_NAME}=${exp}.${hmacHex(this._cookieKey, String(exp))}`,
      'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAge}`,
    ];
    const fwd = String((req.headers && req.headers['x-forwarded-proto']) || '').toLowerCase();
    if (fwd === 'https' || (req.socket && req.socket.encrypted)) parts.push('Secure');
    return parts.join('; ');
  }

  _verifyCookie(req) {
    const raw = String(req.headers.cookie || '');
    const m = new RegExp(COOKIE_NAME + '=([0-9]+)\\.([0-9a-f]{64})').exec(raw);
    if (!m) return false;
    const exp = m[1];
    if (Date.now() > Number(exp)) return false;
    return safeEq(m[2], hmacHex(this._cookieKey, exp));
  }

  // ---------- 请求门禁 ----------
  check(req, res) {
    if (!this.enabled) return true;
    if (this._verify(req) || this._verifyCookie(req)) return true;

    const accept = String(req.headers.accept || '');
    const wantsHtml = /text\/html/.test(accept) || /application\/xhtml/.test(accept);
    const isPage = (req.method === 'GET' || req.method === 'HEAD')
      && !/^\/api\//.test(req.url) && wantsHtml;

    if (isPage) {
      res.writeHead(302, { 'cache-control': 'no-store', location: '/login' });
      res.end();
    } else {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    }
    return false;
  }

  _verify(req) {
    const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(String(req.headers.authorization || ''));
    if (!m) return false;
    let pair = '';
    try { pair = Buffer.from(m[1], 'base64').toString('utf8'); } catch { return false; }
    if (!pair || pair.length > 512) return false;

    const idx = pair.indexOf(':');
    if (idx < 0) return false;
    const u = pair.slice(0, idx), p = pair.slice(idx + 1);

    if (this.algo === 'scrypt') {
      if (!safeEq(u, this.user)) { verifyPassword(p, this.stored); return false; }
      return verifyPassword(p, this.stored) === true;
    }
    return safeEq(sha256(pair), this.stored);
  }
}

module.exports = { PanelAuth, sha256, hashPassword, verifyPassword };
