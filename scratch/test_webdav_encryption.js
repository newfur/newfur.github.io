// scratch/test_webdav_encryption.js
// 端到端加密保管箱 (AES-256-GCM + PBKDF2-SHA256) 完整安全、零知识验证与迁移测试套件

const http = require('http');
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const stateCode = fs.readFileSync(path.join(__dirname, '../reader/state.js'), 'utf8')
  .replace(/\bexport\s+(class|function|async\s+function|const|let|var)\b/g, '$1');
const cryptoCode = fs.readFileSync(path.join(__dirname, '../reader/crypto.js'), 'utf8')
  .replace(/\bexport\s+(class|function|async\s+function|const|let|var)\b/g, '$1');
const webdavCode = fs.readFileSync(path.join(__dirname, '../reader/webdav.js'), 'utf8')
  .replace(/export\s+class\s+WebDAVClient/g, 'class WebDAVClient');
const syncCode = fs.readFileSync(path.join(__dirname, '../reader/sync.js'), 'utf8')
  .replace(/^import\s+[\s\S]*?\s+from\s+['"].+?['"];?/gm, '')
  .replace(/export\s+class\s+SyncManager/g, 'class SyncManager');

function createStorageMock() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear()
  };
}

function loadSyncModules(localStorageMock, sessionStorageMock) {
  const scope = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    Buffer,
    URL,
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    Blob,
    fetch: globalThis.fetch,
    AbortController: globalThis.AbortController,
    localStorage: localStorageMock,
    sessionStorage: sessionStorageMock,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary')
  };
  const fn = new Function(
    'scope',
    `with (scope) {
      ${stateCode}
      ${cryptoCode}
      ${webdavCode}
      ${syncCode}
      return {
        WebDAVVaultCrypto,
        VaultCryptoError,
        isEncryptedJsonEnvelope,
        isEncryptedBinaryBytes,
        isEncryptedBinaryBlob,
        WebDAVClient,
        SyncManager
      };
    }`
  );
  return fn(scope);
}

class MockLibrary {
  constructor() {
    this.books = new Map();
    this._deletedBookIds = new Set();
  }
  async getAllBooks({ includeFiles = true } = {}) {
    return Array.from(this.books.values()).map(b => {
      if (includeFiles) return { ...b };
      const { file, ...meta } = b;
      return { ...meta, hasLocalFile: Boolean(file) };
    });
  }
  async getBook(id) {
    const b = this.books.get(String(id));
    return b ? { ...b } : null;
  }
  async getBookMetadata(id) {
    const b = this.books.get(String(id));
    if (!b) return null;
    const { file, ...meta } = b;
    return { ...meta, hasLocalFile: Boolean(file) };
  }
  async importBook(bookData) {
    const id = String(bookData.id);
    const existing = this.books.get(id) || {};
    this.books.set(id, { ...existing, ...bookData, id });
    return this.books.get(id);
  }
  async replaceBookContent(id, payload) {
    return this.importBook({ ...payload, id });
  }
  async updateBookCover(id, coverBlob) {
    const b = this.books.get(String(id));
    if (b) b.cover = coverBlob;
  }
  async deleteBook(id) {
    this.books.delete(String(id));
    this._deletedBookIds.add(String(id));
  }
}

function createMockWebDAVServer() {
  const fileStore = new Map();
  fileStore.set('/', { isDir: true, content: Buffer.alloc(0), mtime: Date.now(), etag: 'root' });
  let etagCounter = 1;

  const server = http.createServer((req, res) => {
    let reqPath = decodeURIComponent(req.url.split('?')[0]);
    if (reqPath.length > 1 && reqPath.endsWith('/')) reqPath = reqPath.slice(0, -1);

    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      if (req.method === 'MKCOL') {
        if (fileStore.has(reqPath)) {
          res.writeHead(405);
          res.end();
        } else {
          fileStore.set(reqPath, { isDir: true, content: Buffer.alloc(0), mtime: Date.now(), etag: `e${etagCounter++}` });
          res.writeHead(201);
          res.end();
        }
        return;
      }
      if (req.method === 'PROPFIND') {
        const entry = fileStore.get(reqPath);
        if (!entry) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const depth = req.headers['depth'] || '0';
        const items = [[reqPath, entry]];
        if (depth === '1' && entry.isDir) {
          const prefix = reqPath === '/' ? '/' : reqPath + '/';
          for (const [k, v] of fileStore.entries()) {
            if (k !== reqPath && k.startsWith(prefix)) {
              const rest = k.slice(prefix.length);
              if (!rest.includes('/')) items.push([k, v]);
            }
          }
        }
        const xmlResponses = items.map(([p, item]) => {
          const href = p.split('/').map(encodeURIComponent).join('/') + (item.isDir && p !== '/' ? '/' : '');
          const name = p === '/' ? '' : p.slice(p.lastIndexOf('/') + 1);
          return `<d:response>
            <d:href>${href || '/'}</d:href>
            <d:propstat><d:prop>
              <d:displayname>${name}</d:displayname>
              <d:resourcetype>${item.isDir ? '<d:collection/>' : ''}</d:resourcetype>
              <d:getcontentlength>${item.content.length}</d:getcontentlength>
              <d:getlastmodified>${new Date(item.mtime).toUTCString()}</d:getlastmodified>
              <d:getetag>"${item.etag}"</d:getetag>
            </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
          </d:response>`;
        }).join('\n');
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${xmlResponses}</d:multistatus>`);
        return;
      }
      if (req.method === 'PUT') {
        fileStore.set(reqPath, { isDir: false, content: bodyBuf, mtime: Date.now(), etag: `e${etagCounter++}` });
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === 'GET') {
        const entry = fileStore.get(reqPath);
        if (!entry || entry.isDir) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'ETag': `"${entry.etag}"` });
        res.end(entry.content);
        return;
      }
      if (req.method === 'DELETE') {
        fileStore.delete(reqPath);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
  });

  return { server, fileStore };
}

(async () => {
  console.log('=== WebDAV End-to-End Encryption Vault Test Suite ===\n');

  // 1. Pure Crypto Unit Tests
  console.log('1. Testing WebDAVVaultCrypto (PBKDF2-SHA256 + AES-256-GCM JSON & multi-chunk binary + tamper detection)...');
  const modA = loadSyncModules(createStorageMock(), createStorageMock());
  const { WebDAVVaultCrypto, VaultCryptoError, isEncryptedJsonEnvelope, isEncryptedBinaryBlob } = modA;

  // Use small chunk size (4KB) to test multi-chunk encryption/decryption thoroughly
  const { vault, vaultHeader } = await WebDAVVaultCrypto.createVault('TopSecret#2027', { iterations: 10000, chunkSize: 4096 });
  assert.strictEqual(vaultHeader.version, 1);
  assert.strictEqual(vaultHeader.kdf, 'PBKDF2-SHA256');
  assert.ok(isEncryptedJsonEnvelope(vaultHeader.verifier));

  // Unlock with right password vs wrong password
  const unlocked = await WebDAVVaultCrypto.unlockVault('TopSecret#2027', vaultHeader, { chunkSize: 4096 });
  await assert.rejects(
    () => WebDAVVaultCrypto.unlockVault('WrongPassword!', vaultHeader),
    (err) => err instanceof VaultCryptoError && err.code === 'WRONG_PASSWORD'
  );

  // JSON encrypt/decrypt + AAD path swap detection
  const secretObj = { title: '三体·黑暗森林', note: '不要回答！', chapter: 42 };
  const encJson = await vault.encryptJson(secretObj, 'records/book_1.json');
  assert.ok(isEncryptedJsonEnvelope(encJson));
  assert.ok(!JSON.stringify(encJson).includes('三体'), 'Encrypted JSON must not contain plaintext title');
  assert.ok(!JSON.stringify(encJson).includes('不要回答'), 'Encrypted JSON must not contain plaintext note');

  const decJson = await unlocked.decryptJson(encJson, 'records/book_1.json');
  assert.deepStrictEqual(decJson, secretObj);

  // Swapping path AAD must fail GCM tag verification
  await assert.rejects(
    () => unlocked.decryptJson(encJson, 'records/book_2.json'),
    (err) => err.code === 'WRONG_PASSWORD'
  );

  // Multi-chunk binary encryption/decryption (15 KB across 4 chunks) + MIME restoration + bit-flip detection
  const rawBin = new Uint8Array(15000);
  for (let i = 0; i < rawBin.length; i++) rawBin[i] = (i * 31 + 7) & 0xff;
  const origBlob = new Blob([rawBin], { type: 'application/epub+zip' });
  const encBlob = await vault.encryptBlob(origBlob, 'books/b1.bin');
  assert.strictEqual(encBlob.type, 'application/octet-stream', 'Uploaded blob MIME must be generic octet-stream');
  assert.strictEqual(await isEncryptedBinaryBlob(encBlob), true);

  const decBlob = await unlocked.decryptBlob(encBlob, 'books/b1.bin');
  assert.strictEqual(decBlob.type, 'application/epub+zip', 'Original MIME type must be restored after decryption');
  const decBytes = new Uint8Array(await decBlob.arrayBuffer());
  assert.strictEqual(Buffer.compare(Buffer.from(decBytes), Buffer.from(rawBin)), 0, 'Decrypted binary must match byte-for-byte');

  // Bit-flip tamper detection
  const tamperedBuf = new Uint8Array(await encBlob.arrayBuffer());
  tamperedBuf[tamperedBuf.length - 10] ^= 0xff;
  await assert.rejects(
    () => unlocked.decryptBlob(new Blob([tamperedBuf]), 'books/b1.bin'),
    (err) => err.code === 'WRONG_PASSWORD'
  );
  // Path swap tamper detection on binary
  await assert.rejects(
    () => unlocked.decryptBlob(encBlob, 'books/b2.bin'),
    (err) => err.code === 'WRONG_PASSWORD'
  );
  console.log('✅ Crypto primitives, multi-chunk binary, MIME privacy & GCM AAD tamper checks passed!');

  // 2. End-to-End Zero-Knowledge WebDAV Sync
  const { server, fileStore } = createMockWebDAVServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const endpoint = `http://127.0.0.1:${port}`;

  try {
    console.log('\n2. Testing Zero-Knowledge Encrypted WebDAV Sync (Device A -> Public WebDAV -> Device B)...');
    const lsA = createStorageMock();
    lsA.setItem('edgereader_custom_folders', JSON.stringify(['机密资料夹']));
    lsA.setItem('edgereader_settings_updated_at', String(Date.now()));
    const { SyncManager: SyncManagerA } = loadSyncModules(lsA, createStorageMock());
    const libA = new MockLibrary();
    const secretBookBytes = Buffer.from('PK\x03\x04CONFIDENTIAL_EPUB_CONTENT_XYZ_987654321');
    const secretCoverBytes = Buffer.from('\x89PNG\r\n\x1a\nSECRET_COVER_IMAGE_DATA');

    await libA.importBook({
      id: 'book_secret_1',
      title: '绝密商业计划书',
      author: '内部作者',
      format: 'epub',
      size: secretBookBytes.length,
      addedAt: 1700000000000,
      lastReadAt: 1700000100000,
      folder: '机密资料夹',
      progress: { chapterIndex: 3, percent: 55 },
      notes: [{ id: 'n1', text: '绝密批注内容', noteText: '千万不能泄露' }],
      bookmarks: [{ id: 'bm1', title: '第3章' }],
      cover: new Blob([secretCoverBytes], { type: 'image/png' }),
      file: new Blob([secretBookBytes], { type: 'application/epub+zip' })
    });

    const syncA = new SyncManagerA(libA);
    await syncA.saveConfig({
      storageMode: 'webdav',
      endpoint,
      remotePath: '/VaultTest',
      syncMode: 'all',
      encryptionEnabled: true,
      encryptionPassword: 'MyStrongVaultPassword!'
    });

    // Test connection before first sync reports pending_init
    const preTestRes = await syncA.testConnection();
    assert.strictEqual(preTestRes.vaultStatus, 'pending_init');

    const resA = await syncA.syncAll();
    assert.strictEqual(resA.success, true);

    // Inspect EVERY raw file stored on the public WebDAV server — ZERO plaintext allowed!
    assert.ok(fileStore.has('/VaultTest/vault.json'), 'vault.json must exist on remote');
    const sensitiveStrings = [
      '绝密商业计划书',
      '内部作者',
      '绝密批注内容',
      '千万不能泄露',
      '机密资料夹',
      'CONFIDENTIAL_EPUB_CONTENT',
      'SECRET_COVER_IMAGE_DATA',
      'MyStrongVaultPassword!'
    ];
    for (const [remotePath, entry] of fileStore.entries()) {
      if (entry.isDir) continue;
      const rawText = entry.content.toString('utf8');
      for (const secret of sensitiveStrings) {
        assert.ok(
          !rawText.includes(secret),
          `PRIVACY LEAK! Found plaintext "${secret}" inside remote file ${remotePath}`
        );
      }
      if (remotePath.endsWith('.json') && !remotePath.endsWith('/vault.json')) {
        const parsed = JSON.parse(rawText);
        assert.strictEqual(parsed.__erev, 1, `Remote JSON ${remotePath} must be __erev encrypted`);
      }
      if (remotePath.endsWith('.bin')) {
        assert.strictEqual(entry.content.subarray(0, 5).toString('ascii'), 'EREV1', `Remote binary ${remotePath} must have EREV1 header`);
      }
    }
    console.log('✅ Zero-knowledge server audit passed: 0 plaintext leaks across all remote JSON/cover/book files!');

    // Test connection after vault init with right password
    const postTestRes = await syncA.testConnection();
    assert.strictEqual(postTestRes.vaultStatus, 'unlocked');

    // Device B with SAME passphrase restores everything accurately
    const lsB = createStorageMock();
    const { SyncManager: SyncManagerB } = loadSyncModules(lsB, createStorageMock());
    const libB = new MockLibrary();
    const syncB = new SyncManagerB(libB);
    await syncB.saveConfig({
      storageMode: 'webdav',
      endpoint,
      remotePath: '/VaultTest',
      syncMode: 'all',
      encryptionEnabled: true,
      encryptionPassword: 'MyStrongVaultPassword!'
    });

    await syncB.syncAll();
    const restoredBook = await libB.getBook('book_secret_1');
    assert.ok(restoredBook, 'Device B must restore encrypted book');
    assert.strictEqual(restoredBook.title, '绝密商业计划书');
    assert.strictEqual(restoredBook.author, '内部作者');
    assert.strictEqual(restoredBook.folder, '机密资料夹');
    assert.strictEqual(restoredBook.notes[0].noteText, '千万不能泄露');
    assert.strictEqual(restoredBook.file.type, 'application/epub+zip');
    assert.strictEqual(restoredBook.cover.type, 'image/png');
    assert.strictEqual(Buffer.compare(Buffer.from(await restoredBook.file.arrayBuffer()), secretBookBytes), 0);
    assert.strictEqual(Buffer.compare(Buffer.from(await restoredBook.cover.arrayBuffer()), secretCoverBytes), 0);
    assert.deepStrictEqual(JSON.parse(lsB.getItem('edgereader_custom_folders')), ['机密资料夹']);
    console.log('✅ Multi-device decryption & restore (book, cover, notes, folders) passed!');

    // 3. Security Guards: Wrong Password & Unencrypted Client Blocked
    console.log('\n3. Testing security guards (wrong password & unencrypted access blocked cleanly)...');
    const { SyncManager: SyncManagerC } = loadSyncModules(createStorageMock(), createStorageMock());
    const syncC = new SyncManagerC(new MockLibrary());
    await syncC.saveConfig({
      storageMode: 'webdav',
      endpoint,
      remotePath: '/VaultTest',
      encryptionEnabled: true,
      encryptionPassword: 'WrongPassphrase999'
    });
    await assert.rejects(
      () => syncC.testConnection(),
      (err) => err.code === 'WRONG_PASSWORD'
    );
    await assert.rejects(
      () => syncC.syncAll(),
      (err) => err.code === 'WRONG_PASSWORD'
    );

    const { SyncManager: SyncManagerD } = loadSyncModules(createStorageMock(), createStorageMock());
    const syncD = new SyncManagerD(new MockLibrary());
    await syncD.saveConfig({
      storageMode: 'webdav',
      endpoint,
      remotePath: '/VaultTest',
      encryptionEnabled: false,
      encryptionPassword: ''
    });
    await assert.rejects(
      () => syncD.testConnection(),
      (err) => err.code === 'VAULT_LOCKED'
    );
    await assert.rejects(
      () => syncD.syncAll(),
      (err) => err.code === 'VAULT_LOCKED'
    );
    console.log('✅ Wrong-password and unencrypted-client guardrails passed!');

    // 4. Seamless Legacy Plaintext -> Encrypted Vault Auto-Migration
    console.log('\n4. Testing seamless legacy plaintext WebDAV -> encrypted vault auto-migration...');
    const lsMig = createStorageMock();
    const { SyncManager: SyncManagerMig } = loadSyncModules(lsMig, createStorageMock());
    const libMig = new MockLibrary();
    const legacyBytes = Buffer.from('LEGACY_PLAINTEXT_BOOK_DATA_12345');
    const legacyCover = Buffer.from('LEGACY_COVER_JPEG_BYTES');

    await libMig.importBook({
      id: 'legacy_1',
      title: '历史明文书籍',
      author: '老用户',
      format: 'txt',
      size: legacyBytes.length,
      addedAt: 1700000000000,
      lastReadAt: 1700000050000,
      notes: [{ id: 'ln1', text: '旧笔记' }],
      cover: new Blob([legacyCover], { type: 'image/jpeg' }),
      file: new Blob([legacyBytes], { type: 'text/plain' })
    });

    const syncMig = new SyncManagerMig(libMig);
    // First sync WITHOUT encryption (legacy plaintext backup)
    await syncMig.saveConfig({
      storageMode: 'webdav',
      endpoint,
      remotePath: '/LegacyToVault',
      syncMode: 'all',
      encryptionEnabled: false
    });
    await syncMig.syncAll();

    // Confirm legacy files were plaintext before migration
    assert.ok(fileStore.get('/LegacyToVault/library.json').content.toString('utf8').includes('历史明文书籍'));
    assert.ok(fileStore.get('/LegacyToVault/books/legacy_1.bin').content.toString('utf8').includes('LEGACY_PLAINTEXT_BOOK_DATA'));

    // Now user enables encryption and syncs -> ALL legacy remote files must be upgraded to ciphertext!
    await syncMig.saveConfig({
      encryptionEnabled: true,
      encryptionPassword: 'UpgradeVaultPass2027'
    });
    await syncMig.syncAll();

    assert.ok(fileStore.has('/LegacyToVault/vault.json'), 'Migration must create vault.json');
    for (const [remotePath, entry] of fileStore.entries()) {
      if (!remotePath.startsWith('/LegacyToVault/') || entry.isDir) continue;
      const txt = entry.content.toString('utf8');
      assert.ok(!txt.includes('历史明文书籍'), `Plaintext title remained after migration in ${remotePath}`);
      assert.ok(!txt.includes('旧笔记'), `Plaintext note remained after migration in ${remotePath}`);
      assert.ok(!txt.includes('LEGACY_PLAINTEXT_BOOK_DATA'), `Plaintext book remained after migration in ${remotePath}`);
      assert.ok(!txt.includes('LEGACY_COVER_JPEG_BYTES'), `Plaintext cover remained after migration in ${remotePath}`);
      if (remotePath.endsWith('.json') && !remotePath.endsWith('/vault.json')) {
        assert.strictEqual(JSON.parse(txt).__erev, 1, `${remotePath} must be re-encrypted`);
      }
      if (remotePath.endsWith('.bin')) {
        assert.strictEqual(entry.content.subarray(0, 5).toString('ascii'), 'EREV1', `${remotePath} must be re-encrypted`);
      }
    }

    // Verify a fresh device can decrypt the migrated vault cleanly
    const { SyncManager: SyncManagerMigB } = loadSyncModules(createStorageMock(), createStorageMock());
    const libMigB = new MockLibrary();
    const syncMigB = new SyncManagerMigB(libMigB);
    await syncMigB.saveConfig({
      storageMode: 'webdav',
      endpoint,
      remotePath: '/LegacyToVault',
      syncMode: 'all',
      encryptionEnabled: true,
      encryptionPassword: 'UpgradeVaultPass2027'
    });
    await syncMigB.syncAll();
    const migRestored = await libMigB.getBook('legacy_1');
    assert.strictEqual(migRestored.title, '历史明文书籍');
    assert.strictEqual(migRestored.notes[0].text, '旧笔记');
    assert.strictEqual(Buffer.compare(Buffer.from(await migRestored.file.arrayBuffer()), legacyBytes), 0);
    assert.strictEqual(Buffer.compare(Buffer.from(await migRestored.cover.arrayBuffer()), legacyCover), 0);
    // Confirm migrationComplete flag was stamped on vault.json after clean full migration
    const migVaultHeader = JSON.parse(fileStore.get('/LegacyToVault/vault.json').content.toString('utf8'));
    assert.strictEqual(migVaultHeader.migrationComplete, true, 'vault.json must mark migrationComplete=true after full migration');
    console.log('✅ Legacy plaintext -> encrypted vault seamless auto-migration passed!');

    // 5. Real-time Progress Events, Concurrent Lock Relay & Partial Failure Reporting
    console.log('\n5. Testing live per-book progress events, lock relay (no 0ms fake finish), and resumable vault migration...');
    const progressEvents = [];
    syncMig.addListener((info) => {
      if (info.state === 'syncing' && info.progress) {
        progressEvents.push(info.progress);
      }
    });
    // Simulate a legacy vault.json created without migrationComplete=true (e.g. interrupted migration)
    const unmigratedHeader = { ...migVaultHeader };
    delete unmigratedHeader.migrationComplete;
    fileStore.get('/LegacyToVault/vault.json').content = Buffer.from(JSON.stringify(unmigratedHeader));
    // Start a silent recordsOnly sync and immediately trigger manual full sync concurrently
    const pBg = syncMig.syncAll({ silent: true, recordsOnly: true });
    const pManual = syncMig.syncAll();
    const [, manualRes] = await Promise.all([pBg, pManual]);
    assert.ok(manualRes && manualRes.success === true, 'Manual full sync must return real result instead of undefined');
    assert.ok(manualRes.summary && manualRes.summary.includes('共 1 本书'), 'Result must include detailed summary string');
    assert.ok(progressEvents.some(p => p.phase === 'dirs'), 'Must emit dirs progress phase');
    assert.ok(progressEvents.some(p => p.phase === 'vault'), 'Must emit vault progress phase');
    assert.ok(progressEvents.some(p => p.phase === 'finalize'), 'Must emit finalize progress phase');
    assert.ok(progressEvents.some(p => p.bookTitle === '历史明文书籍'), 'Must emit per-book progress with exact book title');
    const finalVaultHeader = JSON.parse(fileStore.get('/LegacyToVault/vault.json').content.toString('utf8'));
    assert.strictEqual(finalVaultHeader.migrationComplete, true, 'Interrupted vault migration must resume and stamp migrationComplete=true');
    console.log('✅ Live per-book progress events, lock relay, and resumable migration passed!');

    console.log('\n🎉 ALL WEBDAV END-TO-END ENCRYPTION TESTS PASSED 100%!');
  } finally {
    server.close();
  }
})().catch(err => {
  console.error('❌ WEBDAV ENCRYPTION TEST FAILED:', err);
  process.exit(1);
});
