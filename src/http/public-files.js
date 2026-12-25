// Styles, scripts, pictures and the font. Their addresses carry a version made from their content,
// so browsers can keep them for a long time and still get every update at once.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const FOLDER = path.join(__dirname, '..', 'public');
const YEAR_S = 365 * 24 * 60 * 60;

const hash = crypto.createHash('sha256');
for (const file of fs.readdirSync(FOLDER, { recursive: true }).sort()) {
  const full = path.join(FOLDER, file);
  if (fs.statSync(full).isFile()) hash.update(file).update(fs.readFileSync(full));
}
const VERSION = hash.digest('hex').slice(0, 12);

const fileUrl = (address) => `${address}?v=${VERSION}`;

function servePublicFiles({ keep }) {
  return express.static(FOLDER, {
    setHeaders(res) {
      // An address with another version belongs to an older or newer release, so it is not kept.
      const lasting = res.req.query.v === VERSION || res.req.path.startsWith('/fonts/');
      res.setHeader('Cache-Control', keep && lasting ? `public, max-age=${YEAR_S}, immutable` : 'public, max-age=0');
    },
  });
}

module.exports = { fileUrl, servePublicFiles, VERSION };
