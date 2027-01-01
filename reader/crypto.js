// reader/crypto.js
// WebDAV 端到端加密保管箱核心引擎 (PBKDF2-HMAC-SHA256 + AES-256-GCM 分块认证加密)
// 零第三方依赖，纯原生 Web Crypto API，支持跨平台 (Chrome/Edge/Safari/Firefox/Capacitor iOS & Android/Node 18+)

const VAULT_HEADER_VERSION = 1;
const VAULT_KDF_ALGO = 'PBKDF2-SHA256';
const VAULT_DEFAULT_ITERATIONS = 210000;
const VAULT_VERIFIER_AAD = 'vault:verifier';
const VAULT_VERIFIER_PLAINTEXT = 'EdgeReaderVaultV1';

// 二进制密文魔数："EREV1" (Edge Reader Encrypted Vault v1)
const EREV_MAGIC = new Uint8Array([0x45, 0x52, 0x45, 0x56, 0x31]);
const EREV_FLAG_CHUNKED_GCM = 0x01;
const EREV_HEADER_SIZE = 26; // 5B magic + 1B flags + 4B chunkSize + 4B chunkCount + 12B baseIV
const EREV_DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MiB 分块，兼顾大书低内存与极速吞吐

export class VaultCryptoError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'VaultCryptoError';
    this.code = code;
  }
}

function getSubtleCrypto() {
  const c = (typeof globalThis !== 'undefined' && globalThis.crypto)
    ? globalThis.crypto
    : (typeof crypto !== 'undefined' ? crypto : null);
  if (!c || !c.subtle || typeof c.getRandomValues !== 'function') {
    throw new VaultCryptoError(
      'CRYPTO_UNAVAILABLE',
      '当前运行环境不支持 Web Crypto API (crypto.subtle)。请在 HTTPS、localhost、桌面扩展或原生 App 环境下使用加密保管箱。'
    );
  }
  return c;
}

function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined' && typeof btoa !== 'function') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let bin = '';
  const CHUNK = 32768;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  if (typeof Buffer !== 'undefined' && typeof atob !== 'function') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function normalizeAadPath(relativePath) {
  return String(relativePath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
}

function deriveChunkIv(baseIv, chunkIndex) {
  const iv = new Uint8Array(12);
  iv.set(baseIv);
  // 将大端 32 位 chunkIndex 异或到 12 字节 IV 末尾 4 字节，确保单文件内每块 IV 绝对唯一
  iv[8] ^= (chunkIndex >>> 24) & 0xff;
  iv[9] ^= (chunkIndex >>> 16) & 0xff;
  iv[10] ^= (chunkIndex >>> 8) & 0xff;
  iv[11] ^= chunkIndex & 0xff;
  return iv;
}

export function isEncryptedJsonEnvelope(data) {
  return Boolean(
    data &&
    typeof data === 'object' &&
    data.__erev === VAULT_HEADER_VERSION &&
    typeof data.iv === 'string' &&
    typeof data.ct === 'string'
  );
}

export function isEncryptedBinaryBytes(bytes) {
  if (!bytes || bytes.byteLength < EREV_HEADER_SIZE) return false;
  const view = bytes instanceof Uint8Array
    ? bytes
    : new Uint8Array(bytes.buffer || bytes, bytes.byteOffset || 0, Math.min(EREV_MAGIC.length, bytes.byteLength));
  for (let i = 0; i < EREV_MAGIC.length; i++) {
    if (view[i] !== EREV_MAGIC[i]) return false;
  }
  return true;
}

export async function isEncryptedBinaryBlob(blobOrBytes) {
  if (!blobOrBytes) return false;
  if (blobOrBytes instanceof Uint8Array || ArrayBuffer.isView(blobOrBytes) || blobOrBytes instanceof ArrayBuffer) {
    return isEncryptedBinaryBytes(blobOrBytes);
  }
  if (typeof blobOrBytes.size === 'number' && blobOrBytes.size < EREV_HEADER_SIZE) {
    return false;
  }
  if (typeof blobOrBytes.slice === 'function') {
    const headBlob = blobOrBytes.slice(0, EREV_MAGIC.length);
    const headBuf = await headBlob.arrayBuffer();
    return headBuf.byteLength >= EREV_MAGIC.length && (() => {
      const u8 = new Uint8Array(headBuf);
      for (let i = 0; i < EREV_MAGIC.length; i++) {
        if (u8[i] !== EREV_MAGIC[i]) return false;
      }
      return true;
    })();
  }
  return false;
}

export class WebDAVVaultCrypto {
  constructor(cryptoKey, saltBytes, iterations = VAULT_DEFAULT_ITERATIONS, chunkSize = EREV_DEFAULT_CHUNK_SIZE) {
    this._key = cryptoKey;
    this._salt = saltBytes;
    this._iterations = iterations;
    this._chunkSize = chunkSize;
    this._encoder = new TextEncoder();
    this._decoder = new TextDecoder('utf-8');
  }

  static async _deriveKey(password, saltBytes, iterations) {
    if (!password || typeof password !== 'string' || password.length < 4) {
      throw new VaultCryptoError('PASSWORD_REQUIRED', '加密口令至少需要 4 个字符');
    }
    const c = getSubtleCrypto();
    const enc = new TextEncoder();
    const keyMaterial = await c.subtle.importKey(
      'raw',
      enc.encode(password),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );
    return c.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations,
        hash: 'SHA-256'
      },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  // 初始化全新云端加密保管箱：生成随机盐并派生 AES-256-GCM 密钥与密文校验器
  static async createVault(password, options = {}) {
    const c = getSubtleCrypto();
    const iterations = options.iterations || VAULT_DEFAULT_ITERATIONS;
    const chunkSize = options.chunkSize || EREV_DEFAULT_CHUNK_SIZE;
    const salt = new Uint8Array(16);
    c.getRandomValues(salt);

    const key = await WebDAVVaultCrypto._deriveKey(password, salt, iterations);
    const vault = new WebDAVVaultCrypto(key, salt, iterations, chunkSize);
    const verifier = await vault.encryptJson(
      { magic: VAULT_VERIFIER_PLAINTEXT, createdAt: Date.now() },
      VAULT_VERIFIER_AAD
    );

    const vaultHeader = {
      version: VAULT_HEADER_VERSION,
      kdf: VAULT_KDF_ALGO,
      iterations,
      salt: bytesToBase64(salt),
      verifier
    };

    return { vault, vaultHeader };
  }

  // 使用用户口令解锁远端已存在的 vault.json（口令错误会立即抛出 WRONG_PASSWORD）
  static async unlockVault(password, vaultHeader, options = {}) {
    if (!password || typeof password !== 'string') {
      throw new VaultCryptoError('PASSWORD_REQUIRED', '请输入加密保管箱口令');
    }
    if (!vaultHeader || vaultHeader.version !== VAULT_HEADER_VERSION || !vaultHeader.salt || !vaultHeader.verifier) {
      throw new VaultCryptoError('CORRUPT_DATA', '云端加密保管箱元文件 (vault.json) 格式无效或已损坏');
    }

    const saltBytes = base64ToBytes(vaultHeader.salt);
    const iterations = Number(vaultHeader.iterations) || VAULT_DEFAULT_ITERATIONS;
    const chunkSize = options.chunkSize || EREV_DEFAULT_CHUNK_SIZE;

    const key = await WebDAVVaultCrypto._deriveKey(password, saltBytes, iterations);
    const vault = new WebDAVVaultCrypto(key, saltBytes, iterations, chunkSize);

    try {
      const check = await vault.decryptJson(vaultHeader.verifier, VAULT_VERIFIER_AAD);
      if (!check || check.magic !== VAULT_VERIFIER_PLAINTEXT) {
        throw new VaultCryptoError('WRONG_PASSWORD', '加密口令错误，无法解锁云端加密保管箱');
      }
    } catch (err) {
      if (err instanceof VaultCryptoError && err.code === 'WRONG_PASSWORD') throw err;
      throw new VaultCryptoError('WRONG_PASSWORD', '加密口令错误，无法解锁云端加密保管箱，请检查口令后重试');
    }

    return vault;
  }

  // 加密 JSON 对象为标准 __erev 认证密文信封
  async encryptJson(obj, relativePath = '') {
    const c = getSubtleCrypto();
    const iv = new Uint8Array(12);
    c.getRandomValues(iv);
    const plaintextBytes = this._encoder.encode(JSON.stringify(obj));
    const aadBytes = this._encoder.encode(normalizeAadPath(relativePath));

    const cipherBuf = await c.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aadBytes },
      this._key,
      plaintextBytes
    );

    return {
      __erev: VAULT_HEADER_VERSION,
      alg: 'AES-256-GCM',
      iv: bytesToBase64(iv),
      ct: bytesToBase64(new Uint8Array(cipherBuf))
    };
  }

  // 解密 __erev 密文信封并校验 AAD 完整性
  async decryptJson(envelope, relativePath = '') {
    if (!isEncryptedJsonEnvelope(envelope)) {
      throw new VaultCryptoError('CORRUPT_DATA', '无效的加密 JSON 信封格式');
    }
    const c = getSubtleCrypto();
    const iv = base64ToBytes(envelope.iv);
    const ct = base64ToBytes(envelope.ct);
    const aadBytes = this._encoder.encode(normalizeAadPath(relativePath));

    let plainBuf;
    try {
      plainBuf = await c.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aadBytes },
        this._key,
        ct
      );
    } catch (_) {
      throw new VaultCryptoError(
        'WRONG_PASSWORD',
        `解密 ${relativePath || '云端数据'} 失败：加密口令不匹配或云端文件被篡改`
      );
    }

    try {
      return JSON.parse(this._decoder.decode(plainBuf));
    } catch (_) {
      throw new VaultCryptoError('CORRUPT_DATA', `解密后的 JSON 内容损坏: ${relativePath}`);
    }
  }

  // 分块 AES-256-GCM 加密二进制 Blob/Uint8Array（隐藏原始 MIME 类型，支持大文件低峰值内存）
  async encryptBlob(blobOrBytes, relativePath = '') {
    const c = getSubtleCrypto();
    const normPath = normalizeAadPath(relativePath);

    let mime = 'application/octet-stream';
    let plainBytes;
    if (blobOrBytes instanceof Uint8Array) {
      plainBytes = blobOrBytes;
    } else if (ArrayBuffer.isView(blobOrBytes)) {
      plainBytes = new Uint8Array(blobOrBytes.buffer, blobOrBytes.byteOffset, blobOrBytes.byteLength);
    } else if (blobOrBytes instanceof ArrayBuffer) {
      plainBytes = new Uint8Array(blobOrBytes);
    } else if (blobOrBytes && typeof blobOrBytes.arrayBuffer === 'function') {
      mime = blobOrBytes.type || 'application/octet-stream';
      plainBytes = new Uint8Array(await blobOrBytes.arrayBuffer());
    } else {
      throw new VaultCryptoError('CORRUPT_DATA', '不支持的二进制加密输入类型');
    }

    // 在明文头部嵌入 [2B mimeLen][mimeBytes]，彻底向 WebDAV 服务端隐藏文件真实 MIME 类型
    const mimeBytes = this._encoder.encode(mime.slice(0, 255));
    const framedPlain = new Uint8Array(2 + mimeBytes.length + plainBytes.length);
    framedPlain[0] = (mimeBytes.length >>> 8) & 0xff;
    framedPlain[1] = mimeBytes.length & 0xff;
    framedPlain.set(mimeBytes, 2);
    framedPlain.set(plainBytes, 2 + mimeBytes.length);

    const chunkSize = Math.max(1024, this._chunkSize);
    const chunkCount = Math.max(1, Math.ceil(framedPlain.length / chunkSize));
    const baseIv = new Uint8Array(12);
    c.getRandomValues(baseIv);

    // 构造 26 字节头部
    const header = new Uint8Array(EREV_HEADER_SIZE);
    header.set(EREV_MAGIC, 0);
    header[5] = EREV_FLAG_CHUNKED_GCM;
    const headerView = new DataView(header.buffer);
    headerView.setUint32(6, chunkSize, false);
    headerView.setUint32(10, chunkCount, false);
    header.set(baseIv, 14);

    const outputParts = [header];
    for (let i = 0; i < chunkCount; i++) {
      const start = i * chunkSize;
      const end = Math.min(framedPlain.length, start + chunkSize);
      const slice = framedPlain.subarray(start, end);
      const iv = deriveChunkIv(baseIv, i);
      const aad = this._encoder.encode(`${normPath}:${i}/${chunkCount}`);
      const cipherBuf = await c.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad },
        this._key,
        slice
      );
      const lenPrefix = new Uint8Array(4);
      new DataView(lenPrefix.buffer).setUint32(0, cipherBuf.byteLength, false);
      outputParts.push(lenPrefix, new Uint8Array(cipherBuf));
    }

    if (typeof Blob !== 'undefined') {
      return new Blob(outputParts, { type: 'application/octet-stream' });
    }
    let totalLen = 0;
    for (const part of outputParts) totalLen += part.byteLength;
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of outputParts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    return merged;
  }

  // 分块解密 EREV1 二进制密文，校验每块 AAD 与 GCM 认证标签，并恢复原始 MIME 类型的 Blob
  async decryptBlob(blobOrBytes, relativePath = '') {
    const c = getSubtleCrypto();
    const normPath = normalizeAadPath(relativePath);

    let encBytes;
    if (blobOrBytes instanceof Uint8Array) {
      encBytes = blobOrBytes;
    } else if (ArrayBuffer.isView(blobOrBytes)) {
      encBytes = new Uint8Array(blobOrBytes.buffer, blobOrBytes.byteOffset, blobOrBytes.byteLength);
    } else if (blobOrBytes instanceof ArrayBuffer) {
      encBytes = new Uint8Array(blobOrBytes);
    } else if (blobOrBytes && typeof blobOrBytes.arrayBuffer === 'function') {
      encBytes = new Uint8Array(await blobOrBytes.arrayBuffer());
    } else {
      throw new VaultCryptoError('CORRUPT_DATA', '不支持的二进制解密输入类型');
    }

    if (!isEncryptedBinaryBytes(encBytes)) {
      throw new VaultCryptoError('CORRUPT_DATA', `文件缺少 EREV1 加密头部: ${relativePath}`);
    }

    const flags = encBytes[5];
    if (flags !== EREV_FLAG_CHUNKED_GCM) {
      throw new VaultCryptoError('CORRUPT_DATA', `不支持的加密文件版本标记: ${flags}`);
    }

    const headerView = new DataView(encBytes.buffer, encBytes.byteOffset, EREV_HEADER_SIZE);
    const chunkCount = headerView.getUint32(10, false);
    const baseIv = encBytes.subarray(14, 26);

    if (chunkCount === 0) {
      throw new VaultCryptoError('CORRUPT_DATA', `加密分块数异常: ${relativePath}`);
    }

    const plainChunks = [];
    let offset = EREV_HEADER_SIZE;
    let totalPlainBytes = 0;

    for (let i = 0; i < chunkCount; i++) {
      if (offset + 4 > encBytes.byteLength) {
        throw new VaultCryptoError('CORRUPT_DATA', `加密文件已截断: ${relativePath}`);
      }
      const chunkCipherLen = new DataView(encBytes.buffer, encBytes.byteOffset + offset, 4).getUint32(0, false);
      offset += 4;
      if (chunkCipherLen < 16 || offset + chunkCipherLen > encBytes.byteLength) {
        throw new VaultCryptoError('CORRUPT_DATA', `加密分块长度异常: ${relativePath}`);
      }
      const cipherSlice = encBytes.subarray(offset, offset + chunkCipherLen);
      offset += chunkCipherLen;

      const iv = deriveChunkIv(baseIv, i);
      const aad = this._encoder.encode(`${normPath}:${i}/${chunkCount}`);
      let plainBuf;
      try {
        plainBuf = await c.subtle.decrypt(
          { name: 'AES-GCM', iv, additionalData: aad },
          this._key,
          cipherSlice
        );
      } catch (_) {
        throw new VaultCryptoError(
          'WRONG_PASSWORD',
          `解密二进制文件 ${relativePath || ''} 失败：加密口令错误或文件已被篡改`
        );
      }
      const u8 = new Uint8Array(plainBuf);
      plainChunks.push(u8);
      totalPlainBytes += u8.byteLength;
    }

    if (offset !== encBytes.byteLength) {
      throw new VaultCryptoError('CORRUPT_DATA', `加密文件尾部存在异常多余字节: ${relativePath}`);
    }

    if (totalPlainBytes < 2) {
      throw new VaultCryptoError('CORRUPT_DATA', `解密后的元数据头不完整: ${relativePath}`);
    }

    // 从首块提取隐藏的原始 MIME 类型
    const firstChunk = plainChunks[0];
    let mime = 'application/octet-stream';
    if (firstChunk.byteLength >= 2) {
      const mimeLen = (firstChunk[0] << 8) | firstChunk[1];
      if (2 + mimeLen <= firstChunk.byteLength) {
        mime = this._decoder.decode(firstChunk.subarray(2, 2 + mimeLen)) || 'application/octet-stream';
        plainChunks[0] = firstChunk.subarray(2 + mimeLen);
      } else {
        // 极端小块场景：合并后切片
        const mergedAll = new Uint8Array(totalPlainBytes);
        let pos = 0;
        for (const ch of plainChunks) {
          mergedAll.set(ch, pos);
          pos += ch.byteLength;
        }
        const mLen = (mergedAll[0] << 8) | mergedAll[1];
        mime = this._decoder.decode(mergedAll.subarray(2, 2 + mLen)) || 'application/octet-stream';
        const bodyOnly = mergedAll.subarray(2 + mLen);
        return typeof Blob !== 'undefined' ? new Blob([bodyOnly], { type: mime }) : bodyOnly;
      }
    }

    if (typeof Blob !== 'undefined') {
      return new Blob(plainChunks, { type: mime });
    }
    let bodyTotal = 0;
    for (const ch of plainChunks) bodyTotal += ch.byteLength;
    const mergedBody = new Uint8Array(bodyTotal);
    let pos = 0;
    for (const ch of plainChunks) {
      mergedBody.set(ch, pos);
      pos += ch.byteLength;
    }
    return mergedBody;
  }
}
