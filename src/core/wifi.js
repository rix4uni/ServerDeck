'use strict';
// Shows a running server to other devices in the same network, behind the same code (gate.js).
// The link is plain http, because a private address cannot have a certificate that phones trust.
const dgram = require('node:dgram');
const net = require('node:net');
const os = require('node:os');
const { Gate } = require('./gate');
const { Shares } = require('./share');

const LOOK_MS = 5000;
const MISSES = 3; // the Wi-Fi may be away for a moment, for example after sleeping

// Networks that exist only inside this computer, and VPNs
const VIRTUAL = /vethernet|vmware|virtualbox|vbox|docker|vpn|nordlynx|wireguard|tailscale|zerotier|hamachi|wsl|loopback|^(br-|veth|virbr|(tun|tap|utun|wg|ppp|ipsec|zt|awdl|llw|bridge|lxc|cni|podman|vmnet)[\da-z]*$)/i;
const VIRTUAL_MAC = /^(00:50:56|00:0c:29|00:05:69|00:15:5d|0a:00:27|08:00:27)/i;
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** The address that other devices can use. `routed`: the one with which this computer goes to the internet. */
function pickNetwork(interfaces, routed) {
  const good = Object.entries(interfaces).flatMap(([name, list]) => (VIRTUAL.test(name) ? [] : list || []))
    .filter((a) => a.family === 'IPv4' && !a.internal && PRIVATE.test(a.address) && !VIRTUAL_MAC.test(a.mac || ''));
  const a = good.find((x) => x.address === routed) || good[0];
  return a ? { address: a.address, netmask: a.netmask } : null;
}
/** Asks the system which way it would take. Nothing is sent. */
function routedAddress() {
  return new Promise((ok) => {
    const s = dgram.createSocket('udp4');
    const end = (v) => { try { s.close(); } catch { /* closed */ } ok(v); };
    s.on('error', () => end(null));
    s.connect(9, '192.0.2.1', () => { let a = null; try { a = s.address().address; } catch { /* no way */ } end(a); });
  });
}
const number = (ip) => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0);
const sameNetwork = (a, b, mask) => net.isIPv4(a) && ((number(a) & number(mask)) === (number(b) & number(mask)));

class WifiGate extends Gate {
  constructor(target, { address, netmask }) {
    super(target);
    this.address = address;
    this.secure = false;
    // Before anything is read: somebody from another network does not even see the page with the code.
    this.server.prependListener('connection', (s) => { if (!sameNetwork(String(s.remoteAddress).replace(/^::ffff:/, ''), address, netmask)) s.destroy(); });
  }

  async listen() {
    const port = await super.listen();
    this.host = `${this.address}:${port}`;
    this.cookie = `serverdeck-${port}`; // browsers do not keep cookies of different ports apart
    return port;
  }

  /** Here nobody stands in between, so a header with another address is a lie. */
  visitor(req) { return String(req.socket.remoteAddress || '?'); }
}

class WifiShares extends Shares {
  /** find(): { address, netmask } or null; has(address): does this computer still have it? (both for tests) */
  constructor(engine, { find, has } = {}) {
    super(engine, '');
    this.find = find || (async () => pickNetwork(os.networkInterfaces(), await routedAddress()));
    this.has = has || ((address) => Object.values(os.networkInterfaces()).flat().some((a) => a.address === address));
  }

  ready() { return true; }

  async open(id, share) {
    const network = await this.find();
    if (share.closed) return;
    if (!network) throw new Error('this computer is not connected to a Wi-Fi or another local network.');
    const code = share.gate.code;
    share.gate = this.listenTo(id, new WifiGate(() => this.portOf(id), network));
    share.gate.code = code;
    await share.gate.listen();
    if (share.closed) { share.gate.close(); return; }
    share.url = `http://${share.gate.host}`;
    let missing = 0;
    share.timers.push(setInterval(() => {
      missing = this.has(network.address) ? 0 : missing + 1;
      if (missing >= MISSES) this.stop(id, 'The Wi-Fi link ended, because this computer left the network.');
    }, this.lookMs || LOOK_MS));
  }

  savePids() {} // no other program is involved
}

module.exports = { WifiShares, WifiGate, pickNetwork, routedAddress, sameNetwork };
