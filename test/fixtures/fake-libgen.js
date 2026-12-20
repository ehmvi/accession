#!/usr/bin/env node
'use strict';
// Stands in for libgen-mcp over stdio in the tests. The md5 picks the behaviour:
//   a…a  saves a small PDF          b…b  saves an HTML error page
//   c…c  answers with a tool error  d…d  takes 3 s, then saves a PDF
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const dir = process.env.LIBGEN_MCP_DOWNLOAD_DIR;
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const save = (name, body) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, { mode: 0o600 }); // like libgen-mcp
  return file;
};

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } });
  if (msg.method !== 'tools/call') return;
  const md5 = msg.params.arguments.md5 || '';
  const ok = (file) => send({ jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: { path: file, verified: true } } });
  if (md5.startsWith('a')) return ok(save('A Book (2020).pdf', '%PDF-1.7\nfake'));
  if (md5.startsWith('b')) return ok(save('Broken.pdf', '<!DOCTYPE html><html>blocked</html>'));
  if (md5.startsWith('c')) return send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'no mirror has it' }] } });
  if (md5.startsWith('d')) return setTimeout(() => ok(save('Slow Book.pdf', '%PDF-1.4\nslow')), 3000);
});
