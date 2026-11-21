'use strict';
// 凭据加密：AES-256-GCM
//   - 密钥从 ALTARE_ENC_KEY 环境变量派生（未设置则用内置默认值，仅防"顺手看文件"）
//   - 文件格式: {"v":1,"iv":"<hex>","tag":"<hex>","data":"<hex>"}
//   - 解密失败（换过密钥）返回 null，调用方应提示重新登录
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_KEY = 'altare-panel-default-enc-key-change-me';
const ALGO = 'aes-256-gcm';

function deriveKey() {
  const raw = String(process.env.ALTARE_ENC_KEY || DEFAULT_KEY);
  return crypto.createHash('sha256').update('altare-cred-v1:' + raw).digest();
}

const KEY = deriveKey();
const IS_DEFAULT_KEY = !process.env.ALTARE_ENC_KEY;

function encryptObject(obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, KEY, iv);
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  return {
    v: 1,
    iv: iv.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
    data: enc.toString('hex'),
  };
}

function decryptObject(box) {
  try {
    if (!box || box.v !== 1) return null;
    const iv = Buffer.from(box.iv, 'hex');
    const tag = Buffer.from(box.tag, 'hex');
    const data = Buffer.from(box.data, 'hex');
    const decipher = crypto.createDecipheriv(ALGO, KEY, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch {
    return null;
  }
}

function saveEncrypted(file, obj) {
  const box = encryptObject(obj);
  fs.writeFileSync(file, JSON.stringify(box, null, 2), { mode: 0o600 });
}

function loadEncrypted(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    // 兼容旧的明文格式（有 identifier 字段）
    if (raw && raw.identifier) return raw;
    return decryptObject(raw);
  } catch {
    return null;
  }
}

module.exports = {
  encryptObject,
  decryptObject,
  saveEncrypted,
  loadEncrypted,
  IS_DEFAULT_KEY,
};
