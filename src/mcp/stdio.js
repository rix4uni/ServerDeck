'use strict';
// For AI apps that can only start a program (Claude Desktop): passes every message on to ServerDeck.
// Runs alone, without any other file. Address and key come from SERVERDECK_URL and SERVERDECK_KEY.
const http = require('node:http');
const readline = require('node:readline');

const META = 'io.modelcontextprotocol/protocolVersion';
let version; // agreed in "initialize" by older clients
const safe = (v) => (/^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(v) && !/^=\?base64\?.*\?=$/.test(v) ? v : `=?base64?${Buffer.from(v).toString('base64')}?=`);
const say = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);

function post(m) {
  const v = m.params?._meta?.[META] || (m.method === 'initialize' ? undefined : version);
  const headers = {
    'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${process.env.SERVERDECK_KEY}`,
    ...(v ? { 'mcp-protocol-version': v } : {}), 'mcp-method': safe(String(m.method)),
    ...(m.method === 'tools/call' ? { 'mcp-name': safe(String(m.params?.name)) } : {}),
  };
  return new Promise((ok, no) => {
    const q = http.request(process.env.SERVERDECK_URL, { method: 'POST', headers, agent: false }, (r) => {
      let b = '';
      r.setEncoding('utf8').on('data', (d) => { b += d; }).on('end', () => { try { ok(b ? JSON.parse(b) : null); } catch (e) { no(e); } });
    });
    q.on('error', no).end(JSON.stringify(m));
  });
}

let open = 0;
let ended = false;
const leave = () => { if (ended && !open) process.exit(0); };
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  open++;
  try {
    const r = await post(m);
    if (m.method === 'initialize' && r?.result) version = r.result.protocolVersion;
    if (r && m.id !== undefined) say({ ...r, id: m.id });
  } catch {
    const text = 'ServerDeck is not open, or AI access is switched off in it. Ask the user to open ServerDeck, then try again.';
    if (m.id !== undefined) say({ jsonrpc: '2.0', id: m.id, ...(m.method === 'tools/call' ? { result: { resultType: 'complete', content: [{ type: 'text', text }], isError: true } } : { error: { code: -32000, message: text } }) });
  }
  open--;
  leave();
}).on('close', () => { ended = true; leave(); });
