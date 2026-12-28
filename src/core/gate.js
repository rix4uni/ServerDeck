'use strict';
// The locked door between other devices and a dev server. Nothing reaches the server
// until the visitor has typed the code. The projects themselves are not touched.
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ'; // without I, L, O and the digits 0, 1: they look alike
const DIGITS = '23456789';
const COOKIE = '__Host-serverdeck';
const OURS = /^\s*(__Host-)?serverdeck(-\d+)?=/;
const UNLOCK = '/__serverdeck/unlock';
const TRIES = 5; // wrong codes per visitor ...
const LOCK_MS = 15 * 60 * 1000; // ... before this pause
const TRIES_ALL = 40; // wrong codes per minute from everybody together
const MAX_REWRITE = 10 * 1024 * 1024;

/** 8 random letters and digits, always some of both. */
function newCode() {
  const all = LETTERS + DIGITS;
  for (;;) {
    const c = Array.from({ length: 8 }, () => all[crypto.randomInt(all.length)]).join('');
    if (/\d/.test(c) && /[A-Z]/.test(c)) return c;
  }
}
const sha = (s) => crypto.createHash('sha256').update(s).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

// Files that a plain web server would hand out although nobody means to publish them.
const PRIVATE = /(^|\/)(\.git|\.svn|\.hg|\.ssh|\.aws|\.claude|\.vscode|\.idea|\.htpasswd|\.npmrc|\.env[^/]*)(\/|$)/i;
function isPrivate(url) {
  let p = url.split(/[?#]/)[0];
  try { for (let i = 0; i < 3 && p.includes('%'); i++) p = decodeURIComponent(p); } catch { return true; }
  // Windows also opens "name." , "name " and "name::$DATA" as "name"
  return PRIVATE.test(p.replace(/\\/g, '/').split('/').map((s) => s.replace(/:.*$/, '').replace(/[. ]+$/, '')).join('/'));
}

const HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection'];
const NO_CACHE = { 'cache-control': 'private, no-cache', 'cdn-cache-control': 'no-store', 'cloudflare-cdn-cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' };
const esc = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

class Gate extends EventEmitter {
  /** @param target function returning the port of the running server, or null while it does not run */
  constructor(target) {
    super();
    this.target = target;
    this.host = null; // name.trycloudflare.com, known once the tunnel is up
    this.address = '127.0.0.1';
    this.secure = true; // https outside
    this.cookie = COOKIE;
    this.sessions = new Set();
    this.sockets = new Set();
    this.wrong = new Map(); // visitor -> { n, until }
    this.recent = [];
    this.code = newCode();
    this.server = http.createServer({ headersTimeout: 15000, requestTimeout: 0 }, (q, r) => this.request(q, r));
    this.server.on('upgrade', (q, s, h) => this.upgrade(q, s, h));
    this.server.on('clientError', (_e, s) => s.destroy());
    this.server.on('connection', (s) => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); });
  }

  listen() {
    return new Promise((ok, no) => {
      this.server.once('close', ok); // closed before it was open
      this.server.once('error', no).listen(0, this.address, () => { this.port = this.server.address().port; ok(this.port); });
    });
  }

  close() { this.sessions.clear(); this.server.close(); for (const s of this.sockets) s.destroy(); }

  /** New code. Everybody who is in has to type it again. */
  renew() {
    this.code = newCode();
    this.sessions.clear();
    for (const s of this.sockets) s.destroy();
    this.wrong.clear();
    return this.code;
  }

  get visitors() { return this.sessions.size; }

  get origin() { return `http${this.secure ? 's' : ''}://${this.host}`; }

  isOurs(req) { return !!this.host && String(req.headers.host).toLowerCase() === this.host; }

  isIn(req) {
    const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${this.cookie}=([\\w-]{43})(?:;|$)`));
    return !!m && this.sessions.has(m[1]);
  }

  /** Cloudflare sets this header itself; a visitor cannot choose it. One IPv6 customer has a whole /64. */
  visitor(req) {
    const ip = String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '?').slice(0, 64);
    if (!net.isIPv6(ip) || ip.startsWith('::ffff:')) return ip;
    const [head, tail] = ip.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const full = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
    return full.slice(0, 4).map((x) => parseInt(x, 16) || 0).join(':');
  }

  locked(who) {
    const now = Date.now();
    this.recent = this.recent.filter((t) => now - t < 60000);
    if (this.recent.length >= TRIES_ALL) return true;
    const w = this.wrong.get(who);
    if (w && w.until && w.until <= now) { this.wrong.delete(who); return false; }
    return !!w && w.n >= TRIES;
  }

  // ---- requests ----
  request(req, res) {
    if (!this.isOurs(req)) { res.writeHead(404, NO_CACHE).end(); return; }
    if (this.secure && req.headers['x-forwarded-proto'] === 'http') { // the code must never travel unencrypted
      res.writeHead(308, { ...NO_CACHE, location: `https://${this.host}/` }).end();
      return;
    }
    if (req.url.split('?')[0] === UNLOCK) { this.unlock(req, res); return; }
    if (!this.isIn(req)) { this.page(res, 401, { next: req.method === 'GET' ? req.url : '/' }); return; }
    if (isPrivate(req.url)) { this.note(res, 403, 'This file is private', 'ServerDeck does not share hidden project files.'); return; }
    this.forward(req, res);
  }

  unlock(req, res) {
    if (req.method !== 'POST') { res.writeHead(303, { ...NO_CACHE, location: '/' }).end(); return; }
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 6000) req.destroy(); });
    req.on('end', () => {
      const form = new URLSearchParams(body);
      let next = form.get('next') || '/';
      if (!/^\/(?![\\/])[^\\\r\n\t]*$/.test(next) || next.startsWith('/__serverdeck')) next = '/';
      const who = this.visitor(req);
      if (this.locked(who)) { this.page(res, 429, { next, error: 'Too many wrong codes. Please wait 15 minutes, then try again.' }); return; }
      const typed = (form.get('code') || '').toUpperCase().replace(/[\s-]/g, '');
      if (!same(typed, this.code)) {
        const n = (this.wrong.get(who)?.n || 0) + 1;
        if (this.wrong.size > 5000) this.wrong.delete(this.wrong.keys().next().value);
        this.wrong.set(who, { n, until: Date.now() + LOCK_MS });
        this.recent.push(Date.now());
        this.emit('wrong', who, n >= TRIES);
        const left = TRIES - n;
        if (left <= 0) this.page(res, 429, { next, error: 'Too many wrong codes. Please wait 15 minutes, then try again.' });
        else this.page(res, 401, { next, error: `Wrong code. ${left} ${left === 1 ? 'try' : 'tries'} left.` });
        return;
      }
      this.wrong.delete(who);
      const token = crypto.randomBytes(32).toString('base64url');
      this.sessions.add(token);
      this.emit('entered', who);
      res.writeHead(303, { ...NO_CACHE, location: encodeURI(decodeURISafe(next)), 'set-cookie': `${this.cookie}=${token}; Path=/; ${this.secure ? 'Secure; ' : ''}HttpOnly; SameSite=Lax` }).end();
    });
  }

  /** The dev server sees a normal visit from this computer: many refuse unknown host names. */
  headers(req, port) {
    const h = { ...req.headers };
    for (const k of [...HOP, ...String(h.connection || '').toLowerCase().split(',').map((x) => x.trim())]) delete h[k];
    for (const k of Object.keys(h)) if (/^(cf-|cdn-|x-forwarded-|x-real-ip|forwarded$|true-client-ip)/.test(k)) delete h[k];
    const local = `localhost:${port}`;
    h.host = local;
    for (const k of ['origin', 'referer']) if (h[k]) h[k] = h[k].replace(this.origin, `http://${local}`);
    if (h.cookie) {
      h.cookie = h.cookie.split(/;\s*/).filter((c) => !OURS.test(c)).join('; ');
      if (!h.cookie) delete h.cookie;
    }
    return h;
  }

  forward(req, res) {
    const port = this.target();
    if (!port) { this.note(res, 502, 'The site is not running', 'Please try again in a moment.'); return; }
    const headers = { ...this.headers(req, port), 'accept-encoding': 'identity', connection: 'close' };
    if (req.headers['transfer-encoding']) headers['transfer-encoding'] = 'chunked';
    const up = http.request({ host: 'localhost', port, method: req.method, path: req.url, headers, agent: false }, (r) => {
      const h = { ...r.headers };
      for (const k of HOP) delete h[k];
      if (h.location) h.location = this.publicText(h.location, port);
      if (h['set-cookie']) h['set-cookie'] = h['set-cookie'].filter((c) => !OURS.test(c)).map((c) => c.replace(/;\s*domain=[^;]*/i, ''));
      Object.assign(h, NO_CACHE); // Cloudflare must never keep a copy that it could give to others
      const rewrite = r.statusCode !== 206 && req.method !== 'HEAD' && !h['content-encoding'] && /^(text\/(html|css|javascript)|application\/(javascript|json|xhtml))/i.test(h['content-type'] || '');
      if (!rewrite) { res.writeHead(r.statusCode, h); r.pipe(res); } else this.rewrite(r, res, h, port);
      r.on('error', () => res.destroy());
    });
    up.on('error', () => { if (res.headersSent) res.destroy(); else this.note(res, 502, 'The site does not answer', 'Please try again in a moment.'); });
    res.on('close', () => up.destroy());
    req.pipe(up);
  }

  /** Pages often contain http://localhost:3000/..., which means nothing on another device. */
  rewrite(r, res, h, port) {
    const parts = [];
    let size = 0;
    let through = false;
    r.on('data', (d) => {
      if (through) { if (!res.write(d)) { r.pause(); res.once('drain', () => r.resume()); } return; }
      parts.push(d);
      size += d.length;
      if (size > MAX_REWRITE) { through = true; res.writeHead(r.statusCode, h); res.write(Buffer.concat(parts)); }
    });
    r.on('end', () => {
      if (through) { res.end(); return; }
      let body = Buffer.concat(parts);
      const text = body.toString('latin1'); // keeps every byte, whatever the page's encoding is
      const changed = this.publicText(text, port);
      if (changed !== text) body = Buffer.from(changed, 'latin1');
      if (![204, 304].includes(r.statusCode)) h['content-length'] = body.length;
      res.writeHead(r.statusCode, h);
      res.end(body);
    });
  }

  publicText(text, port) {
    return text.replace(new RegExp(`(https?|wss?):(\\\\?/\\\\?/)(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1?\\]):${port}(?!\\d)`, 'gi'),
      (_m, p, slashes) => `${p.toLowerCase().startsWith('ws') ? 'ws' : 'http'}${this.secure ? 's' : ''}:${slashes}${this.host}`);
  }

  upgrade(req, socket, head) {
    socket.on('error', () => {});
    const port = this.target();
    const origin = req.headers.origin;
    if (!this.isOurs(req) || !this.isIn(req) || isPrivate(req.url) || !port || (origin && origin !== this.origin)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const up = http.request({ host: 'localhost', port, method: req.method, path: req.url, agent: false, headers: { ...this.headers(req, port), connection: 'Upgrade', upgrade: req.headers.upgrade } });
    const refuse = () => socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    up.on('error', refuse);
    up.on('response', (r) => { r.resume(); refuse(); });
    up.on('upgrade', (r, us, uh) => {
      const lines = [];
      for (let i = 0; i < r.rawHeaders.length; i += 2) lines.push(`${r.rawHeaders[i]}: ${r.rawHeaders[i + 1]}`);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (uh.length) socket.write(uh);
      if (head.length) us.write(head);
      us.pipe(socket).pipe(us);
      us.on('error', () => socket.destroy()).on('close', () => socket.destroy());
      socket.on('close', () => us.destroy());
    });
    up.end();
  }

  // ---- pages ----
  html(res, status, body) {
    const nonce = crypto.randomBytes(16).toString('base64');
    res.writeHead(status, {
      ...NO_CACHE, 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
      'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    });
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Private site</title><style nonce="${nonce}">
:root{color-scheme:light dark;--bg:#fff;--text:#1c1d20;--soft:#51535b;--line:#b4b6bd;--ink:#232428;--on:#fff;--focus:#1d5fb8;--red:#b8322f}
@media(prefers-color-scheme:dark){:root{--bg:#1e1f22;--text:#ececef;--soft:#b0b2ba;--line:#5a5d66;--ink:#ececef;--on:#1e1f22;--focus:#8ab8f2;--red:#f0807c}}
*{box-sizing:border-box;margin:0}body{padding:clamp(40px,18vh,180px) 24px 40px;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:340px;margin:0 auto}h1{font-size:22px;line-height:1.3;font-weight:600}p{margin-top:6px;color:var(--soft)}label{display:block;margin:28px 0 6px;font-size:14px}
input{width:100%;height:48px;padding:0 14px;font:500 20px/1 ui-monospace,Menlo,Consolas,monospace;letter-spacing:.1em;text-transform:uppercase;color:inherit;background:transparent;border:1px solid var(--line);border-radius:6px}
input:focus{border-color:var(--focus);outline:1px solid var(--focus)}button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}button{height:44px;margin-top:16px;padding:0 22px;border:0;border-radius:6px;background:var(--ink);color:var(--on);font:inherit;font-weight:600;cursor:pointer}.error{font-size:14px;color:var(--red)}
</style></head><body><main>${body}</main></body></html>`);
  }

  page(res, status, { next = '/', error }) {
    this.html(res, status, `<h1>This site is private</h1><p>Enter the code you received with the link.</p>
<form method="post" action="${UNLOCK}"><input type="hidden" name="next" value="${esc(next.slice(0, 1500))}"><label for="code">8-character code</label>
<input id="code" name="code" maxlength="12" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" required autofocus>${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}<button>Open site</button></form>`);
  }

  note(res, status, title, text) { this.html(res, status, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`); }
}

const decodeURISafe = (s) => { try { return decodeURI(s); } catch { return '/'; } };

module.exports = { Gate, newCode, isPrivate, UNLOCK, COOKIE, TRIES, TRIES_ALL };
