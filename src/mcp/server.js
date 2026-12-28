'use strict';
// MCP over HTTP, for this computer only. Speaks the current protocol (2026-07-28, every request
// stands alone) and the older ones that begin with "initialize".
const http = require('node:http');
const crypto = require('node:crypto');
const { INSTRUCTIONS } = require('./tools');

const MODERN = '2026-07-28';
const OLD = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const META = 'io.modelcontextprotocol/';
const MAX_BODY = 1024 * 1024;
const sha = (s) => crypto.createHash('sha256').update(s).digest();

class McpServer {
  constructor(tools, { version, key }) {
    this.tools = tools;
    this.info = { name: 'serverdeck', title: 'ServerDeck', version };
    this.key = key;
    this.server = http.createServer((q, r) => this.request(q, r));
    this.server.on('clientError', (_e, s) => s.destroy());
  }

  listen(port) {
    return new Promise((ok, no) => {
      this.server.once('error', no).listen(port, '127.0.0.1', () => { this.port = this.server.address().port; ok(this.port); });
    });
  }

  close() { return new Promise((r) => { this.server.close(r); this.server.closeAllConnections(); }); }

  request(req, res) {
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...(body ? { 'content-type': 'application/json' } : {}), ...headers });
      res.end(body ? JSON.stringify(body) : undefined);
    };
    const deny = (status, message, headers) => send(status, { jsonrpc: '2.0', id: null, error: { code: -32000, message } }, headers);
    // AI apps are programs: a request with an Origin comes from a web page, and no web page may do this.
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host || '') || req.headers.origin !== undefined) return deny(403, 'Not allowed.');
    if (req.url.split('?')[0] !== '/mcp') return deny(404, 'Not found.');
    const given = (req.headers.authorization || '').replace(/^Bearer /i, '');
    if (!crypto.timingSafeEqual(sha(given), sha(this.key))) return deny(401, 'The key is missing or wrong. Connect this app again in ServerDeck.');
    if (req.method !== 'POST') return deny(405, 'Only POST.', { allow: 'POST' });

    const parts = [];
    let size = 0;
    req.on('data', (d) => { size += d.length; if (size > MAX_BODY) { deny(413, 'Too large.'); req.destroy(); } else parts.push(d); });
    req.on('end', async () => {
      if (res.writableEnded) return;
      let m;
      try { m = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Not valid JSON.' } }); return; }
      if (Array.isArray(m)) { // allowed in 2025-03-26 only
        const all = (await Promise.all(m.slice(0, 50).map((x) => this.answer(x, {})))).filter((x) => x.body).map((x) => x.body);
        if (all.length) send(200, all); else send(202);
        return;
      }
      const { status, body } = await this.answer(m, req.headers);
      send(status, body);
    });
    req.on('error', () => {});
  }

  /** One message in, { status, body } out. */
  async answer(m, headers) {
    if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Not a valid request.' } } };
    if (m.id === undefined || m.id === null) return { status: 202 };
    const fail = (status, code, message, data) => ({ status, body: { jsonrpc: '2.0', id: m.id, error: { code, message, ...(data ? { data } : {}) } } });
    const p = m.params && typeof m.params === 'object' ? m.params : {};
    const head = headers['mcp-protocol-version'];
    const inBody = p._meta?.[`${META}protocolVersion`];
    const modern = m.method !== 'initialize' && (inBody !== undefined || head === MODERN);
    const supported = [MODERN, ...OLD];

    if (modern) {
      if (head !== undefined && inBody !== undefined && head !== inBody) return fail(400, -32020, 'Header mismatch: MCP-Protocol-Version is not the version in the body.');
      if ((inBody || head) !== MODERN) return fail(400, -32022, 'Unsupported protocol version', { supported, requested: inBody || head });
      const bad = [['mcp-protocol-version', inBody], ['mcp-method', m.method], ...(m.method === 'tools/call' ? [['mcp-name', p.name]] : [])].find(([h, v]) => v === undefined || decode(headers[h]) !== v);
      if (bad) return fail(400, -32020, `Header mismatch: ${bad[0]} is missing or is not the value in the body.`);
    } else if (head !== undefined && !OLD.includes(head)) return fail(400, -32022, 'Unsupported protocol version', { supported, requested: head });

    const ok = (result) => ({
      status: 200,
      body: { jsonrpc: '2.0', id: m.id, result: modern ? { resultType: 'complete', ...result, _meta: { [`${META}serverInfo`]: this.info } } : result },
    });
    const cache = modern ? { ttlMs: 3600000, cacheScope: 'private' } : {};
    switch (m.method) {
      case 'initialize':
        return ok({ protocolVersion: OLD.includes(p.protocolVersion) ? p.protocolVersion : OLD[0], capabilities: { tools: {} }, serverInfo: this.info, instructions: INSTRUCTIONS });
      case 'server/discover':
        return ok({ supportedVersions: supported, capabilities: { tools: {} }, instructions: INSTRUCTIONS, ...cache });
      case 'ping':
        if (!modern) return ok({});
        break;
      case 'tools/list':
        return ok({ tools: this.tools.list, ...cache });
      case 'tools/call':
        if (!this.tools.has(p.name)) return fail(modern ? 400 : 200, -32602, `Unknown tool: ${p.name}`);
        return ok(await this.tools.call(p.name, p.arguments ?? {}));
      default:
    }
    return fail(modern ? 404 : 200, -32601, `Method not found: ${m.method}`);
  }
}

function decode(v) {
  const m = /^=\?base64\?(.*)\?=$/.exec(v || '');
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : v;
}

module.exports = { McpServer, MODERN, OLD };
