// Copies the web app into www/, which Capacitor bundles into the iOS app.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const out = path.join(root, 'www');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'img'), { recursive: true });
for (const f of ['index.html', 'manifest.webmanifest']) fs.copyFileSync(path.join(root, f), path.join(out, f));
for (const f of fs.readdirSync(path.join(root, 'img'))) fs.copyFileSync(path.join(root, 'img', f), path.join(out, 'img', f));
console.log('Built www/ with', fs.readdirSync(path.join(out, 'img')).length, 'images');
