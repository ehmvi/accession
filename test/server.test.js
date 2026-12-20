'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../src/server');
const lib = require('../src/lib');

const FAKE = path.join(__dirname, 'fixtures', 'fake-libgen.js');

async function start(extra = {}) {
  const inbox = fs.mkdtempSync(path.join(os.tmpdir(), 'accession-'));
  const config = {
    ...lib.loadConfig({ ACCESSION_INBOX: inbox, ACCESSION_PORT: '0', ACCESSION_LIBRARY_NAME: 'Test Library', ...extra }),
    libgenBin: FAKE,
  };
  const app = createApp(config);
  app.prepare();
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const rpc = async (body, headers = {}) => {
    const res = await fetch(`${base}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: res.status === 202 ? null : await res.json() };
  };
  const call = async (args) => (await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'add_to_library', arguments: args } })).body.result;
  const files = () => fs.readdirSync(inbox).filter((f) => !f.startsWith('.'));
  const stop = () => new Promise((r) => app.server.close(r));
  return { base, rpc, call, files, inbox, stop };
}

const md5 = (c) => c.repeat(32);

test('handshake, tool list and notifications', async () => {
  const s = await start();
  try {
    const init = await s.rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    assert.strictEqual(init.body.result.protocolVersion, '2025-06-18');
    assert.strictEqual(init.body.result.serverInfo.name, 'accession');
    const future = await s.rpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
    assert.strictEqual(future.body.result.protocolVersion, '2025-11-25');
    assert.strictEqual((await s.rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    const list = await s.rpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.deepStrictEqual(list.body.result.tools.map((t) => t.name), ['add_to_library']);
    assert.match(list.body.result.tools[0].description, /Test Library/);
    const batch = await s.rpc([{ jsonrpc: '2.0', id: 4, method: 'ping' }, { jsonrpc: '2.0', id: 5, method: 'nope' }]);
    assert.strictEqual(batch.body.length, 2);
    assert.strictEqual(batch.body[1].error.code, -32601);
  } finally {
    await s.stop();
  }
});

test('a book lands in the inbox, under its name, never over another file', async () => {
  const s = await start();
  try {
    const r = await s.call({ md5: md5('a') });
    assert.ok(!r.isError, r.content[0].text);
    assert.strictEqual(r.structuredContent.file, 'A Book (2020).pdf');
    assert.strictEqual(r.structuredContent.md5_verified, true);
    const again = await s.call({ md5: md5('a') });
    assert.strictEqual(again.structuredContent.file, 'A Book (2020) (2).pdf');
    assert.deepStrictEqual(s.files().sort(), ['A Book (2020) (2).pdf', 'A Book (2020).pdf']);
    assert.strictEqual(fs.statSync(path.join(s.inbox, 'A Book (2020).pdf')).mode & 0o777, 0o644);
    assert.deepStrictEqual(fs.readdirSync(path.join(s.inbox, '.accession')), []);
  } finally {
    await s.stop();
  }
});

test('an error page or a libgen failure is refused, and nothing is left behind', async () => {
  const s = await start();
  try {
    const page = await s.call({ md5: md5('b') });
    assert.strictEqual(page.isError, true);
    assert.match(page.content[0].text, /did not send a book/);
    const missing = await s.call({ md5: md5('c') });
    assert.strictEqual(missing.isError, true);
    assert.match(missing.content[0].text, /no mirror has it/);
    const invalid = await s.call({ md5: 'nope' });
    assert.strictEqual(invalid.isError, true);
    assert.deepStrictEqual(s.files(), []);
    assert.deepStrictEqual(fs.readdirSync(path.join(s.inbox, '.accession')), []);
  } finally {
    await s.stop();
  }
});

test('a slow download answers "still downloading", then finishes on its own', async () => {
  const s = await start({ ACCESSION_WAIT_SECONDS: '0.5' });
  try {
    const r = await s.call({ md5: md5('d') });
    assert.strictEqual(r.structuredContent.status, 'downloading');
    for (let i = 0; i < 50 && !s.files().length; i++) await new Promise((ok) => setTimeout(ok, 100));
    assert.deepStrictEqual(s.files(), ['Slow Book.pdf']);
  } finally {
    await s.stop();
  }
});

test('the HTTP layer: token, origin, methods, health', async () => {
  const s = await start({ ACCESSION_TOKEN: 'correct-horse-battery-staple' });
  try {
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    assert.strictEqual((await s.rpc(ping)).status, 401);
    assert.strictEqual((await s.rpc(ping, { authorization: 'Bearer wrong-token-of-some-length' })).status, 401);
    assert.strictEqual((await s.rpc(ping, { authorization: 'Bearer correct-horse-battery-staple' })).status, 200);
    assert.strictEqual((await s.rpc(ping, { authorization: 'Bearer correct-horse-battery-staple', origin: 'https://evil.example' })).status, 403);
    assert.strictEqual((await fetch(`${s.base}/`, { headers: { authorization: 'Bearer correct-horse-battery-staple' } })).status, 405);
    const health = await fetch(`${s.base}/health`);
    assert.strictEqual(health.status, 200);
    assert.strictEqual((await health.json()).status, 'ok');
    assert.strictEqual((await fetch(`${s.base}/other`)).status, 404);
  } finally {
    await s.stop();
  }
});
