// Copies the web app into www/, which the server serves and Capacitor bundles into the iOS app.
// Set ANIMAL_API to the server's address (e.g. https://animal-network.example.com) when building the iOS app,
// so the app knows where to find coworkers. Leave it unset when the server itself serves www/.
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const out = path.join(root, 'www');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'img'), { recursive: true });
let html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const api = (process.env.ANIMAL_API || '').trim();
if (api) {
  if (!/^https?:\/\//.test(api)) throw new Error('ANIMAL_API must start with http:// or https://');
  html = html.replace('<title>', `<script>window.AN_API_BASE = ${JSON.stringify(api.replace(/\/?$/, '/'))};</script>\n<title>`);
}
fs.writeFileSync(path.join(out, 'index.html'), html);
fs.copyFileSync(path.join(root, 'manifest.webmanifest'), path.join(out, 'manifest.webmanifest'));
for (const f of fs.readdirSync(path.join(root, 'img'))) fs.copyFileSync(path.join(root, 'img', f), path.join(out, 'img', f));
console.log(`Built www/${api ? ' (server: ' + api + ')' : ''}`);
