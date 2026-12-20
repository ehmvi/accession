'use strict';
// Accession: an MCP server with one tool, add_to_library. Given the md5, doi or isbn of a book
// or paper (from libgen-mcp's search), it runs libgen-mcp over stdio so the file is downloaded
// on this machine, with libgen-mcp's own mirrors, failover and md5 check. It then checks that
// the file really is a book and moves it into the folder a self-hosted library imports from.
//
// Transport: stateless streamable HTTP with JSON answers. No dependencies beyond Node.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const lib = require('./lib');

const VERSION = '0.1.0';
const PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];

function buildTool(config) {
  const where = `the user's ${config.libraryName} (its import folder)`;
  return {
    name: 'add_to_library',
    title: `Add to the ${config.libraryName}`,
    description:
      `Download a book or paper straight into ${where}, on the user's own server. Give the md5 of ` +
      'a book from a libgen search result, or the doi of an article; an isbn works for openly ' +
      "licensed books. Prefer this to libgen's download whenever the user wants to keep or read " +
      'the book. The file is checked: an error page or a wrong md5 is refused. A large file may ' +
      'still be downloading when this returns; it then appears in the library on its own.',
    inputSchema: {
      type: 'object',
      properties: {
        md5: { type: 'string', description: 'MD5 of a book, from a libgen search result (32 hex characters).' },
        doi: { type: 'string', description: 'DOI of an article, e.g. 10.1037/0003-066X.54.3.182.' },
        isbn: { type: 'string', description: 'ISBN-10 or ISBN-13, for openly licensed books.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  };
}

function log(...parts) {
  console.log(new Date().toISOString(), ...parts);
}

function createApp(config) {
  const TOOL = buildTool(config);
  const reviewAt = config.libraryUrl ? ` Review it at ${config.libraryUrl}.` : '';
  const instructions =
    `add_to_library puts a book or paper in the user's ${config.libraryName}. Find it first with ` +
    "libgen-mcp's search tool, then pass its md5 (books) or doi (articles). Use it whenever the user " +
    'wants to keep or read a book later.';
  let active = 0;

  // One download through a stdio libgen-mcp: initialize, then tools/call download. Resolves
  // with the JSON-RPC answer to the call.
  function libgenDownload(ids) {
    return new Promise((resolve, reject) => {
      const child = spawn(config.libgenBin, [], {
        env: { ...process.env, LIBGEN_MCP_DOWNLOAD_DIR: config.stagingDir, LIBGEN_MCP_REMOTE_DOWNLOADS: 'false' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let settled = false;
      let stderr = '';
      let buf = '';
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdin.end();
        child.kill('SIGTERM');
        if (err) reject(err);
        else resolve(value);
      };
      const timer = setTimeout(
        () => finish(new Error(`libgen-mcp took more than ${config.timeoutMs / 60_000} minutes`)),
        config.timeoutMs,
      );
      const write = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
      child.stdin.on('error', () => {});
      child.on('error', (err) => finish(new Error(`cannot run ${config.libgenBin}: ${err.message}`)));
      child.on('exit', (code) => {
        const last = stderr.trim().split('\n').pop();
        finish(new Error(`libgen-mcp stopped (exit ${code})${last ? `: ${last}` : ''}`));
      });
      child.stderr.on('data', (d) => {
        stderr = (stderr + d).slice(-4000);
      });
      child.stdout.on('data', (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.method && 'id' in msg) {
            // A request from libgen-mcp (elicitation, ping): this client offers none of it.
            write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } });
          } else if (msg.id === 0) {
            if (msg.error) return finish(new Error(`libgen-mcp: ${msg.error.message}`));
            write({ jsonrpc: '2.0', method: 'notifications/initialized' });
            write({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'download', arguments: ids } });
          } else if (msg.id === 1) {
            finish(null, msg);
          }
        }
      });
      write({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'accession', version: VERSION } },
      });
    });
  }

  // Puts the finished file in the inbox under its final name, never over another file:
  // "Title (2).pdf" then. A hard link when staging and inbox share a mount; otherwise a copy
  // to a hidden temporary name in the inbox, renamed once complete.
  function place(src, base, ext) {
    for (let i = 1; i <= 50; i++) {
      const dest = path.join(config.inboxDir, i === 1 ? `${base}.${ext}` : `${base} (${i}).${ext}`);
      try {
        fs.linkSync(src, dest);
      } catch (err) {
        if (err.code === 'EEXIST') continue;
        if (err.code !== 'EXDEV' && err.code !== 'EPERM') throw err;
        if (fs.existsSync(dest)) continue;
        const tmp = path.join(config.inboxDir, `.${crypto.randomUUID()}.part`);
        try {
          fs.copyFileSync(src, tmp);
          fs.renameSync(tmp, dest);
        } finally {
          fs.rmSync(tmp, { force: true });
        }
      }
      fs.rmSync(src, { force: true });
      // libgen-mcp saves files as 0600: the library app may run as another user.
      fs.chmodSync(dest, 0o644);
      return dest;
    }
    throw new Error('too many files with this name in the inbox');
  }

  async function downloadToInbox(ids) {
    const msg = await libgenDownload(ids);
    if (msg.error) throw new Error(`libgen-mcp: ${msg.error.message}`);
    const result = msg.result || {};
    if (result.isError) {
      const why = (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      throw new Error(why || 'libgen-mcp found no copy to download');
    }
    const info = result.structuredContent || {};
    const saved = typeof info.path === 'string' ? path.resolve(info.path) : '';
    if (!saved.startsWith(config.stagingDir + path.sep) || !fs.existsSync(saved)) {
      throw new Error('libgen-mcp did not save a file');
    }
    try {
      const head = Buffer.alloc(4096);
      const fd = fs.openSync(saved, 'r');
      const n = fs.readSync(fd, head, 0, head.length, 0);
      fs.closeSync(fd);
      const ext = lib.sniffExtension(head.subarray(0, n), lib.extensionHint(saved));
      if (!ext) {
        throw new Error(
          'the source did not send a book (pdf, epub, mobi, azw3, djvu, fb2, cbz or cbr): probably an ' +
            'error page. Try another search result.',
        );
      }
      const base = lib.safeName(path.basename(saved, path.extname(saved)));
      const dest = place(saved, base, ext);
      return { file: path.basename(dest), size: fs.statSync(dest).size, md5Verified: info.verified === true };
    } catch (err) {
      fs.rmSync(saved, { force: true });
      throw err;
    }
  }

  function toolResult(text, structured, isError = false) {
    const out = { content: [{ type: 'text', text }], structuredContent: structured };
    if (isError) out.isError = true;
    return out;
  }

  async function addToLibrary(args) {
    let ids;
    try {
      ids = lib.parseArgs(args);
    } catch (err) {
      return toolResult(err.message, { status: 'invalid' }, true);
    }
    if (active >= config.maxActive) {
      return toolResult(`${config.maxActive} downloads are already running: try again in a minute.`, { status: 'busy' }, true);
    }
    active++;
    const job = (async () => {
      try {
        return await downloadToInbox(ids);
      } finally {
        active--;
      }
    })();
    job.then(
      (r) => log('saved', JSON.stringify(r.file), r.size, 'bytes'),
      (err) => log('failed', JSON.stringify(ids), err.message),
    );
    let timer;
    const wait = new Promise((resolve) => {
      timer = setTimeout(resolve, config.waitMs, null);
    });
    let done;
    try {
      done = await Promise.race([job, wait]);
    } catch (err) {
      return toolResult(`Not added: ${err.message}`, { status: 'failed', error: err.message }, true);
    } finally {
      clearTimeout(timer);
    }
    if (!done) {
      return toolResult(
        `Still downloading. It will appear in the ${config.libraryName} on its own when done; there is ` +
          'nothing else to call.',
        { status: 'downloading' },
      );
    }
    return toolResult(
      `Added "${done.file}" (${lib.formatSize(done.size)}${done.md5Verified ? ', md5 verified' : ''}) to the ` +
        `${config.libraryName}'s import folder.${reviewAt}`,
      { status: 'saved', file: done.file, size_bytes: done.size, md5_verified: done.md5Verified },
    );
  }

  async function handleMessage(msg) {
    const hasId = msg && typeof msg === 'object' && 'id' in msg;
    const reply = (result) => (hasId ? { jsonrpc: '2.0', id: msg.id, result } : null);
    const fail = (code, message) => (hasId ? { jsonrpc: '2.0', id: msg.id, error: { code, message } } : null);
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
    }
    if (typeof msg.method !== 'string') return null; // a response from the client: nothing to answer
    const params = msg.params || {};
    switch (msg.method) {
      case 'initialize': {
        const asked = params.protocolVersion;
        return reply({
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[PROTOCOLS.length - 1],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'accession', title: 'Accession', version: VERSION },
          instructions,
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: [TOOL] });
      case 'tools/call':
        if (params.name !== TOOL.name) return fail(-32602, `unknown tool: ${params.name}`);
        return reply(await addToLibrary(params.arguments));
      default:
        if (msg.method.startsWith('notifications/')) return null;
        return fail(-32601, `method not found: ${msg.method}`);
    }
  }

  function send(res, status, body, headers = {}) {
    const data = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { ...(data ? { 'content-type': 'application/json' } : {}), ...headers });
    res.end(data);
  }

  function authorized(req) {
    if (!config.token) return true;
    const given = Buffer.from(String(req.headers.authorization || ''));
    const want = Buffer.from(`Bearer ${config.token}`);
    return given.length === want.length && crypto.timingSafeEqual(given, want);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, undefined, { allow: 'GET' });
      return send(res, 200, { status: 'ok', version: VERSION, active });
    }
    if (url.pathname !== '/') return send(res, 404, { error: 'not found' });
    // Browsers send an Origin; MCP clients do not. No web page has any business here.
    if (req.headers.origin) return send(res, 403, { error: 'cross-origin requests are refused' });
    if (!authorized(req)) return send(res, 401, { error: 'missing or wrong bearer token' }, { 'www-authenticate': 'Bearer' });
    if (req.method !== 'POST') return send(res, 405, undefined, { allow: 'POST' });

    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) req.destroy();
      else chunks.push(c);
    });
    req.on('end', async () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      }
      try {
        const batch = Array.isArray(body);
        const answers = (await Promise.all((batch ? body : [body]).map(handleMessage))).filter(Boolean);
        if (!answers.length) return send(res, 202);
        return send(res, 200, batch ? answers : answers[0]);
      } catch (err) {
        log('error', err.stack || err.message);
        return send(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'internal error' } });
      }
    });
  });

  // Leftovers of a download cut short by a restart: nothing runs yet, so all of it goes.
  function prepare() {
    fs.mkdirSync(config.inboxDir, { recursive: true });
    fs.accessSync(config.inboxDir, fs.constants.W_OK);
    fs.rmSync(config.stagingDir, { recursive: true, force: true });
    fs.mkdirSync(config.stagingDir, { recursive: true });
  }

  return { server, handleMessage, prepare, TOOL };
}

if (require.main === module) {
  let config;
  try {
    config = lib.loadConfig(process.env);
  } catch (err) {
    console.error(`accession: ${err.message}`);
    process.exit(2);
  }
  const app = createApp(config);
  app.prepare();
  app.server.listen(config.port, config.host, () => {
    const { address, port } = app.server.address();
    log(`accession ${VERSION} listening on ${address}:${port}, inbox ${config.inboxDir}${config.token ? ', token required' : ''}`);
  });
  const stop = () => app.server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

module.exports = { createApp, buildTool, VERSION };
