'use strict';
// Loaded into every node process by offline.js. Refuses the network and writes down
// each attempt with the code that made it, so an error that is swallowed still counts.
const fs = require('fs');
const net = require('net');
const dns = require('dns');
const dgram = require('dgram');

const LOG = process.env.DOOMDIFF_OFFLINE_LOG;
function refuse(what) {
  const from = (new Error().stack || '').split('\n').slice(3).map((l) => l.trim().replace(/^at /, '')).filter((l) => !/node:|offline-guard/.test(l));
  if (LOG) fs.appendFileSync(LOG, `${JSON.stringify({ guard: what, from: from[0] || `${process.argv.slice(1, 3).join(' ') || 'node -e'}` })}\n`);
  return Object.assign(new Error(`blocked by test/offline.js: ${what}`), { code: 'ENETUNREACH' });
}

// fetch goes through net.Socket too, but its stack is empty by then.
const realFetch = globalThis.fetch;
if (realFetch) globalThis.fetch = (url) => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: refuse(`fetch ${url && url.url ? url.url : url}`) }));

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof o === 'string' ? !/^\d+$/.test(o) : o && o.path) return connect.apply(this, args); // a local pipe
  const error = refuse(`connect to ${typeof o === 'object' ? `${o.host || 'localhost'}:${o.port}` : o}`);
  process.nextTick(() => this.destroy(error));
  return this;
};
dgram.Socket.prototype.send = function (...args) { const error = refuse('send a UDP packet'); const cb = args.pop(); if (typeof cb === 'function') process.nextTick(cb, error); };
for (const api of [dns, dns.promises]) {
  for (const k of Object.keys(api)) {
    if (!/^(?:lookup|resolve|reverse)/.test(k) || typeof api[k] !== 'function') continue;
    api[k] = (name, ...rest) => {
      const error = refuse(`look up ${name}`);
      if (api === dns.promises) return Promise.reject(error);
      const cb = rest.pop();
      if (typeof cb === 'function') process.nextTick(cb, error);
      return undefined;
    };
  }
}
