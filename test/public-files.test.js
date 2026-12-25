const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../src/http/app');

test('browsers keep files of this release, and never keep a file under another version', async () => {
  const system = createApp({ config: { dbPath: ':memory:', nodeEnv: 'demo', logLevel: 'silent' } });
  try {
    const page = await request(system.app).get('/').set('Accept', 'text/html');
    const files = [...page.text.matchAll(/(?:href|src|srcset)="(\/[^"]+\?v=[0-9a-f]{12})"/g)].map((match) => match[1]);
    assert.ok(files.length >= 7, files.join());
    for (const file of [...files, '/fonts/chivo-latin-700.woff2']) {
      const response = await request(system.app).get(file);
      assert.equal(response.status, 200, file);
      assert.equal(response.headers['cache-control'], 'public, max-age=31536000, immutable', file);
    }
    for (const file of ['/app.css', '/app.css?v=000000000000', '/app.css?v=']) {
      assert.equal((await request(system.app).get(file)).headers['cache-control'], 'public, max-age=0', file);
    }
    assert.doesNotMatch(page.headers['cache-control'] || '', /immutable/, 'the page itself is always asked for again');
  } finally { system.close(); }
});
