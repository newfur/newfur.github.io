const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const rootDir = path.join(__dirname, '..');
const distDir = path.join(rootDir, 'www');

const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db', 'master_icon.png']);

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });

  for (const entry of entries) {
    if (SKIP_FILES.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

console.log('1. Compiling index.html & reader_offline.html...');
execFileSync(process.execPath, [path.join(rootDir, 'scratch/compile_offline.js')], { cwd: rootDir, stdio: 'inherit' });

console.log('2. Cleaning build target: www/');
if (fs.existsSync(distDir)) {
  fs.rmSync(distDir, { recursive: true, force: true });
}
fs.mkdirSync(distDir, { recursive: true });

console.log('3. Copying compiled index.html to www/index.html');
fs.copyFileSync(path.join(rootDir, 'index.html'), path.join(distDir, 'index.html'));

console.log('4. Copying lazy-loaded libs (mermaid, mind-elixir) to www/reader/libs/');
const destLibsDir = path.join(distDir, 'reader', 'libs');
fs.mkdirSync(destLibsDir, { recursive: true });
for (const libFile of ['mermaid.min.js', 'mind-elixir.js', 'mind-elixir.css']) {
  const srcLib = path.join(rootDir, 'reader/libs', libFile);
  if (fs.existsSync(srcLib)) {
    fs.copyFileSync(srcLib, path.join(destLibsDir, libFile));
  }
}

console.log('5. Copying cached LXGW WenKai font to www/reader/fonts/');
const fontSrc = path.join(rootDir, 'reader/fonts/lxgw-wenkai-screen-standard.woff2');
if (fs.existsSync(fontSrc)) {
  const destFontsDir = path.join(distDir, 'reader', 'fonts');
  fs.mkdirSync(destFontsDir, { recursive: true });
  fs.copyFileSync(fontSrc, path.join(destFontsDir, 'lxgw-wenkai-screen-standard.woff2'));
}

console.log('6. Copying application icons...');
copyDirSync(path.join(rootDir, 'icons'), path.join(distDir, 'icons'));

console.log('7. Copying manifest & PWA service worker assets...');
for (const rootAsset of ['manifest.json', 'manifest.webmanifest', 'sw.js']) {
  const srcAsset = path.join(rootDir, rootAsset);
  if (fs.existsSync(srcAsset)) {
    fs.copyFileSync(srcAsset, path.join(distDir, rootAsset));
  }
}

console.log('Distribution build completed successfully!');
