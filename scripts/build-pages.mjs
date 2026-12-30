import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DOCS_DIR = path.join(ROOT, 'docs');

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(srcPath, destPath);
    else fs.copyFileSync(srcPath, destPath);
  }
}

// 1. Build subpath-safe docs/ directory for GitHub Pages (https://<user>.github.io/airbeam/)
fs.rmSync(DOCS_DIR, { recursive: true, force: true });
copyDirRecursive(PUBLIC_DIR, DOCS_DIR);
fs.writeFileSync(path.join(DOCS_DIR, '.nojekyll'), '', 'utf8');

// Convert root-absolute paths in docs/index.html, manifest.json, tokens.css, sw.js to relative ./
const docsHtmlPath = path.join(DOCS_DIR, 'index.html');
let docsHtml = fs.readFileSync(docsHtmlPath, 'utf8');
docsHtml = docsHtml
  .replace(/href="\/(manifest\.json|icons\/|css\/)/g, 'href="./$1')
  .replace(/src="\/(icons\/|js\/)/g, 'src="./$1');
fs.writeFileSync(docsHtmlPath, docsHtml, 'utf8');

const docsTokensPath = path.join(DOCS_DIR, 'css', 'tokens.css');
let docsTokens = fs.readFileSync(docsTokensPath, 'utf8');
docsTokens = docsTokens.replace(/url\('\/fonts\//g, "url('../fonts/");
fs.writeFileSync(docsTokensPath, docsTokens, 'utf8');

const docsManifestPath = path.join(DOCS_DIR, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(docsManifestPath, 'utf8'));
manifest.id = './';
manifest.start_url = './';
manifest.scope = './';
manifest.icons = manifest.icons.map((ic) => ({ ...ic, src: ic.src.replace(/^\//, './') }));
manifest.shortcuts = manifest.shortcuts.map((sc) => ({
  ...sc,
  url: sc.url.replace(/^\//, './'),
  icons: sc.icons.map((ic) => ({ ...ic, src: ic.src.replace(/^\//, './') })),
}));
delete manifest.share_target; // POST share_target requires SW + active HTTPS origin root route
fs.writeFileSync(docsManifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

const docsSwPath = path.join(DOCS_DIR, 'sw.js');
let docsSw = fs.readFileSync(docsSwPath, 'utf8');
docsSw = docsSw
  .replace(/const CACHE_NAME = 'airbeam-shell-v\d+';/, "const CACHE_NAME = 'airbeam-pages-v4';")
  .replace(/'\/((?:css|js|icons|fonts)\/[^']+|index\.html|manifest\.json)'/g, "'./$1'")
  .replace("  '/',", "  './',")
  .replace("'/js/utils.js',", "'./js/utils.js',\n  './js/directPair.js',")
  .replace("networkFirst(request, '/index.html')", "networkFirst(request, './index.html')")
  .replace("url.pathname.startsWith('/fonts/') || url.pathname.startsWith('/icons/')", "url.pathname.includes('/fonts/') || url.pathname.includes('/icons/')");
fs.writeFileSync(docsSwPath, docsSw, 'utf8');

// 2. Build self-contained single-file airbeam.html (inlines CSS + SVG icon + bundled JS modules)
const stripExports = (code) =>
  code
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];\s*$/gm, '')
    .replace(/\bexport\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/g, '');

const cssCombined = ['tokens.css', 'base.css', 'components.css']
  .map((f) => fs.readFileSync(path.join(PUBLIC_DIR, 'css', f), 'utf8'))
  .join('\n')
  .replace(/@font-face\s*\{[^}]*\}/g, ''); // System geometric font fallback inside single file

const jsModules = ['icons.js', 'utils.js', 'storage.js', 'signaling.js', 'transfer.js', 'directPair.js', 'qrVendor.js', 'qrPair.js', 'radar.js', 'ui.js', 'app.js']
  .map((f) => `/* === ${f} === */\n${stripExports(fs.readFileSync(path.join(PUBLIC_DIR, 'js', f), 'utf8'))}`)
  .join('\n\n');

const iconSvg = fs.readFileSync(path.join(PUBLIC_DIR, 'icons', 'icon.svg'), 'utf8');
const iconDataUri = `data:image/svg+xml;base64,${Buffer.from(iconSvg).toString('base64')}`;

const fullSingleJs = `(() => {\n'use strict';\n${jsModules.replace(/<\/script>/gi, '<\\/script>')}\n})();`;
// Syntax check the bundled single-file JavaScript
new Function(fullSingleJs);

let singleHtml = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
singleHtml = singleHtml
  .replace(/\s*<link rel="manifest"[^>]*>/g, '')
  .replace(/\s*<link rel="icon"[^>]*>/g, '')
  .replace(/\s*<link rel="apple-touch-icon"[^>]*>/g, '')
  .replace(/<link rel="stylesheet" href="\/css\/tokens\.css[^"]*">\s*<link rel="stylesheet" href="\/css\/base\.css[^"]*">\s*<link rel="stylesheet" href="\/css\/components\.css[^"]*">/, `<link rel="icon" type="image/svg+xml" href="${iconDataUri}">\n  <link rel="apple-touch-icon" href="${iconDataUri}">\n  <style>\n${cssCombined}\n  </style>`)
  .replace(/src="\/icons\/icon\.svg"/g, `src="${iconDataUri}"`)
  .replace(/<script type="module" src="\/js\/app\.js[^"]*"><\/script>/, `<script>\n${fullSingleJs}\n</script>`);

// Ensure single-file always boots in static Direct P2P mode
singleHtml = singleHtml.replace(
  /window\.location\.protocol === 'file:' \|\|/,
  "true || window.location.protocol === 'file:' ||"
);

fs.writeFileSync(path.join(ROOT, 'airbeam.html'), singleHtml, 'utf8');

console.log('Built docs/ (GitHub Pages PWA) and airbeam.html (standalone single-file HTML).');
