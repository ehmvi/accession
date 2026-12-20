'use strict';
const test = require('node:test');
const assert = require('node:assert');
const lib = require('../src/lib');

test('parseArgs keeps md5, doi and isbn, normalized', () => {
  assert.deepStrictEqual(lib.parseArgs({ md5: ' 7332EB288EA65C155E1405D25020EBE6 ' }), { md5: '7332eb288ea65c155e1405d25020ebe6' });
  assert.deepStrictEqual(lib.parseArgs({ doi: 'https://doi.org/10.1037/0003-066X.54.3.182' }), { doi: '10.1037/0003-066X.54.3.182' });
  assert.deepStrictEqual(lib.parseArgs({ isbn: '978-0-618-21919-4' }), { isbn: '9780618219194' });
});

test('parseArgs refuses what it cannot use', () => {
  assert.throws(() => lib.parseArgs({}), /give the md5/);
  assert.throws(() => lib.parseArgs({ md5: 'abc' }), /32 hexadecimal/);
  assert.throws(() => lib.parseArgs({ doi: 'nope' }), /doi must/);
  assert.throws(() => lib.parseArgs({ url: 'http://169.254.169.254/' }), /unknown argument/);
  assert.throws(() => lib.parseArgs({ md5: 5 }), /non-empty string/);
});

test('sniffExtension reads the format from the bytes', () => {
  const pad = (s, at = 0) => Buffer.concat([Buffer.alloc(at), Buffer.from(s, 'latin1'), Buffer.alloc(200)]);
  assert.strictEqual(lib.sniffExtension(pad('%PDF-1.7')), 'pdf');
  const epub = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(26), Buffer.from('mimetypeapplication/epub+zip', 'latin1'), Buffer.alloc(100)]);
  assert.strictEqual(lib.sniffExtension(epub), 'epub');
  assert.strictEqual(lib.sniffExtension(pad('BOOKMOBI', 60)), 'mobi');
  assert.strictEqual(lib.sniffExtension(pad('BOOKMOBI', 60), 'azw3'), 'azw3');
  assert.strictEqual(lib.sniffExtension(pad('AT&TFORM')), 'djvu');
  assert.strictEqual(lib.sniffExtension(pad('Rar!\x1a\x07\x00')), 'cbr');
  assert.strictEqual(lib.sniffExtension(pad('<?xml version="1.0"?><FictionBook xmlns="x">')), 'fb2');
  assert.strictEqual(lib.sniffExtension(pad('PK\x03\x04')), null);
  assert.strictEqual(lib.sniffExtension(pad('PK\x03\x04'), 'cbz'), 'cbz');
  assert.strictEqual(lib.sniffExtension(pad('<!DOCTYPE html><html>error</html>')), null);
});

test('extensionHint and safeName', () => {
  assert.strictEqual(lib.extensionHint(null, 'attachment; filename="Book.AZW3"'), 'azw3');
  assert.strictEqual(lib.extensionHint('Schacter - Seven Sins (2021)'), null);
  assert.strictEqual(lib.safeName('../a/b: c?.pdf'), 'a b c');
  assert.strictEqual(lib.safeName('...'), 'book');
  assert.ok(Buffer.byteLength(lib.safeName('é'.repeat(300))) <= 180);
});

test('loadConfig needs an inbox and checks numbers and the token', () => {
  assert.throws(() => lib.loadConfig({}), /ACCESSION_INBOX/);
  assert.throws(() => lib.loadConfig({ ACCESSION_INBOX: '/i', ACCESSION_PORT: 'x' }), /ACCESSION_PORT/);
  assert.throws(() => lib.loadConfig({ ACCESSION_INBOX: '/i', ACCESSION_TOKEN: 'short' }), /16 characters/);
  const c = lib.loadConfig({ ACCESSION_INBOX: '/i', ACCESSION_WAIT_SECONDS: '5' });
  assert.strictEqual(c.stagingDir, '/i/.accession');
  assert.strictEqual(c.waitMs, 5000);
});
