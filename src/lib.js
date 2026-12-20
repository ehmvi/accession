'use strict';
const path = require('path');
// Pure helpers for server.js, kept apart so they can be tested without a network or a disk.

const MD5_RE = /^[a-f0-9]{32}$/;
const DOI_RE = /^10\.\d{4,9}\/\S+$/;
const ISBN_RE = /^(?:\d{9}[\dX]|97[89]\d{10})$/;

// The tool's arguments: at least one of md5, doi and isbn, nothing else. Throws a message
// meant for the model when they do not fit.
function parseArgs(args) {
  if (args === undefined || args === null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
  const ids = {};
  for (const [key, value] of Object.entries(args)) {
    if (!['md5', 'doi', 'isbn'].includes(key)) throw new Error(`unknown argument "${key}": give md5, doi or isbn`);
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} must be a non-empty string`);
    ids[key] = value.trim();
  }
  if (ids.md5 !== undefined) {
    ids.md5 = ids.md5.toLowerCase();
    if (!MD5_RE.test(ids.md5)) throw new Error('md5 must be 32 hexadecimal characters, from a libgen search result');
  }
  if (ids.doi !== undefined) {
    ids.doi = ids.doi.replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:)/i, '');
    if (!DOI_RE.test(ids.doi)) throw new Error('doi must look like 10.1234/abc');
  }
  if (ids.isbn !== undefined) {
    ids.isbn = ids.isbn.replace(/[\s-]/g, '').toUpperCase();
    if (!ISBN_RE.test(ids.isbn)) throw new Error('isbn must be an ISBN-10 or ISBN-13');
  }
  if (!ids.md5 && !ids.doi && !ids.isbn) throw new Error('give the md5 of a book, the doi of an article, or an isbn');
  return ids;
}

// The format, read from the file's first bytes rather than trusted from a name: a source that
// answers with an error page must not land in the library as a "book". `hint` (an extension
// from the file name, if any) only settles the cases the bytes leave open. null: not a book.
function sniffExtension(head, hint) {
  const ascii = (start, end) => head.toString('latin1', start, end);
  if (ascii(0, 5) === '%PDF-') return 'pdf';
  if (ascii(0, 8) === 'AT&TFORM') return 'djvu';
  if (ascii(0, 6) === 'Rar!\x1a\x07') return 'cbr';
  if (ascii(60, 68) === 'BOOKMOBI') return hint === 'azw3' || hint === 'azw' ? hint : 'mobi';
  if (ascii(0, 4) === 'PK\x03\x04') {
    if (ascii(30, 58) === 'mimetypeapplication/epub+zip') return 'epub';
    return hint === 'cbz' || hint === 'epub' ? hint : null;
  }
  if (/<FictionBook[\s>]/.test(ascii(0, 1024))) return 'fb2';
  return null;
}

// An extension suggested by the resolved file name or a Content-Disposition header.
function extensionHint(...names) {
  for (const name of names) {
    const m = typeof name === 'string' && /\.([a-z0-9]{2,5})(?:["';\s]|$)/i.exec(name);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

// A file name safe on any disk, without its extension: no separators, control or reserved
// characters, no leading dot (hidden), at most 180 bytes.
function safeName(name, fallback = 'book') {
  let s = String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, ' ')
    .replace(/\.(pdf|epub|mobi|azw3?|djvu|fb2|cbz|cbr)$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '');
  while (Buffer.byteLength(s) > 180) s = s.slice(0, -1);
  s = s.trim();
  return s || fallback;
}

// Settings from the environment, checked once at start. Throws on a value that cannot work.
function loadConfig(env) {
  const num = (name, fallback, min) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min) throw new Error(`${name} must be a number >= ${min}, got "${raw}"`);
    return n;
  };
  const inbox = env.ACCESSION_INBOX;
  if (!inbox) throw new Error('ACCESSION_INBOX is not set: give the folder your library imports from');
  const inboxDir = path.resolve(inbox);
  const token = env.ACCESSION_TOKEN || '';
  if (token && token.length < 16) throw new Error('ACCESSION_TOKEN must be at least 16 characters');
  return {
    host: env.ACCESSION_HOST || '127.0.0.1',
    port: num('ACCESSION_PORT', 8080, 0),
    inboxDir,
    stagingDir: path.resolve(env.ACCESSION_STAGING || path.join(inboxDir, '.accession')),
    token,
    libraryName: env.ACCESSION_LIBRARY_NAME || 'library',
    libraryUrl: env.ACCESSION_LIBRARY_URL || '',
    waitMs: num('ACCESSION_WAIT_SECONDS', 40, 0) * 1000,
    timeoutMs: num('ACCESSION_TIMEOUT_MINUTES', 20, 1) * 60_000,
    maxActive: num('ACCESSION_MAX_CONCURRENT', 2, 1),
    libgenBin: env.LIBGEN_MCP_BIN || 'libgen-mcp',
  };
}

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

module.exports = { parseArgs, sniffExtension, extensionHint, safeName, loadConfig, formatSize };
