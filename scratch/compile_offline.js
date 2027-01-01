const fs = require('fs');
const path = require('path');

const rootDir = path.join(__dirname, '..');

function escapeInlineScript(code) {
  // 防止任何字串字面量或翻譯中包含 </script 導致 HTML 提前截斷與注入漏洞
  return code.replace(/<\/script/gi, '<\\/script');
}

// Automatically sync version from manifest.json to package.json
try {
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
  const packageJsonPath = path.join(rootDir, 'package.json');
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  if (manifest.version && packageJson.version !== manifest.version) {
    packageJson.version = manifest.version;
    fs.writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2) + '\n', 'utf8');
    console.log(`[Version Sync] Automatically updated package.json version to ${manifest.version}`);
  }
} catch (e) {
  console.warn('[Version Sync] Failed to sync version to package.json:', e);
}

console.log('Starting offline compilation...');

// 1. Read locales messages.json (compact JSON saves ~25KB+)
const locales = {
  en: JSON.parse(fs.readFileSync(path.join(rootDir, '_locales/en/messages.json'), 'utf8')),
  zh_TW: JSON.parse(fs.readFileSync(path.join(rootDir, '_locales/zh_TW/messages.json'), 'utf8')),
  zh_CN: JSON.parse(fs.readFileSync(path.join(rootDir, '_locales/zh_CN/messages.json'), 'utf8'))
};

// 2. JS Modules in order
const modules = [
  'reader/i18n.js',
  'reader/state.js',
  'reader/crypto.js',
  'reader/webdav.js',
  'reader/sync.js',
  'reader/library.js',
  'reader/parsers/epub-parser.js',
  'reader/parsers/azw3-parser.js',
  'reader/parsers/text-parser.js',
  'reader/parsers/comic-parser.js',
  'reader/tts.js',
  'reader/ai.js',
  'reader/vector-engine.js',
  'reader/search-engine.js',
  'reader/reader.js'
];

let manifestVersion = 'unknown';
try { manifestVersion = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8')).version; } catch (e) {}
let combinedJs = `window.__APP_VERSION__ = ${JSON.stringify(manifestVersion)};\nconst _offlineLocales = ${JSON.stringify(locales)};\n\n`;

for (const modPath of modules) {
  const fullPath = path.join(rootDir, modPath);
  let content = fs.readFileSync(fullPath, 'utf8');

  // Strip import statements
  content = content.replace(/^import\s+[\s\S]*?\s+from\s+['"].+?['"];?/gm, '');

  // Strip export prefixes and bare export { ... } re-export blocks
  content = content.replace(/\bexport\s+(class|function|async\s+function|const|let|var)\b/g, '$1');
  content = content.replace(/^export\s*\{[\s\S]*?\};?/gm, '');

  combinedJs += `// ==========================================\n// Module: ${modPath}\n// ==========================================\n`;
  combinedJs += content + '\n\n';
}

// Fix relative lazy-loader paths for root-hosted index.html / reader_offline.html
combinedJs = combinedJs
  .replace(/script\.src\s*=\s*'libs\//g, "script.src = 'reader/libs/")
  .replace(/link\.href\s*=\s*'libs\//g, "link.href = 'reader/libs/")
  .replace(/'libs\/mind-elixir\.(css|js)'/g, "'reader/libs/mind-elixir.$1'");

// 3. Read theme-init.js & jszip.min.js (Mermaid 3.2MB & Mind-Elixir 113KB are lazy-loaded on demand!)
const themeInitJs = escapeInlineScript(fs.readFileSync(path.join(rootDir, 'reader/theme-init.js'), 'utf8'));
const jszipJs = escapeInlineScript(fs.readFileSync(path.join(rootDir, 'reader/libs/jszip.min.js'), 'utf8'));
const safeCombinedJs = escapeInlineScript(combinedJs);

// 4. Read reader.css:
//    - index.html (Web / PWA / Capacitor iOS & Android): reference external cached woff2 -> 6.2x smaller (~1.1MB vs 6.84MB!), instant CSS parse!
//    - reader_offline.html (Standalone single-file): inline Base64 woff2 so double-clicking offline has full LXGW WenKai font!
const baseReaderCss = fs.readFileSync(path.join(rootDir, 'reader/reader.css'), 'utf8');
const webReaderCss = baseReaderCss.replaceAll(
  "url('./fonts/lxgw-wenkai-screen-standard.woff2')",
  "url('./reader/fonts/lxgw-wenkai-screen-standard.woff2')"
);

let offlineReaderCss = baseReaderCss;
const fontWoff2Path = path.join(rootDir, 'reader/fonts/lxgw-wenkai-screen-standard.woff2');
if (fs.existsSync(fontWoff2Path)) {
  const fontBase64 = fs.readFileSync(fontWoff2Path).toString('base64');
  const fontDataUri = `data:font/woff2;base64,${fontBase64}`;
  offlineReaderCss = baseReaderCss.replaceAll(
    "url('./fonts/lxgw-wenkai-screen-standard.woff2')",
    `url('${fontDataUri}')`
  );
  console.log('[Offline Build] Embedded LXGW WenKai WOFF2 into standalone reader_offline.html; using cached external WOFF2 in index.html.');
}

// 5. Build HTML helper
const rawHtml = fs.readFileSync(path.join(rootDir, 'reader/reader.html'), 'utf8');

function buildHtml(cssContent) {
  let html = rawHtml;
  // Defensive guard: ensure any external font stylesheet link is non-blocking
  html = html.replace(
    /<link\s+href="(https:\/\/(?:fonts\.googleapis\.com|cdn\.jsdelivr\.net)[^"]+)"\s+rel="stylesheet"\s*\/?>/gi,
    '<link href="$1" rel="stylesheet" media="print" onload="this.media=\'all\'">'
  );
  html = html.replace('<link rel="stylesheet" href="reader.css">', () => `<style>${cssContent}</style>`);
  html = html.replace(/<script src="theme-init\.js"><\/script>/i, () => `<script>${themeInitJs}</script>`);
  html = html.replace(/<script src="libs\/jszip\.min\.js"(?:\s+defer)?><\/script>/i, () => `<script>${jszipJs}</script>`);
  html = html.replace(/<script type="module" src="reader\.js"><\/script>/i, () => `<script>${safeCombinedJs}</script>`);
  return html;
}

const webIndexHtml = buildHtml(webReaderCss);
const offlineHtml = buildHtml(offlineReaderCss);

fs.writeFileSync(path.join(rootDir, 'index.html'), webIndexHtml, 'utf8');
fs.writeFileSync(path.join(rootDir, 'reader_offline.html'), offlineHtml, 'utf8');
console.log(`Successfully compiled index.html (${(webIndexHtml.length / 1048576).toFixed(2)} MB) and reader_offline.html (${(offlineHtml.length / 1048576).toFixed(2)} MB)!`);
