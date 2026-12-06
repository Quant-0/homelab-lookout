'use strict';
// A small MaxMind DB (.mmdb) writer for the tests: networks with their records, in an IPv4 or an
// IPv6 tree (IPv4 at ::a.b.c.d, as DB-IP's own files have it), record size 24. And a .tgz of files,
// as an npm package is.
const net = require('node:net');
const zlib = require('node:zlib');

function bitsOf(cidr) {
  const [ip, len] = cidr.split('/');
  let bytes;
  if (net.isIPv4(ip)) bytes = ip.split('.').map(Number);
  else {
    const [a, b] = ip.split('::');
    const l = a ? a.split(':') : [];
    const r = b !== undefined ? (b ? b.split(':') : []) : [];
    const groups = b !== undefined ? [...l, ...Array(8 - l.length - r.length).fill('0'), ...r] : l;
    bytes = groups.flatMap((g) => { const n = parseInt(g || '0', 16); return [n >> 8, n & 255]; });
  }
  const bits = [];
  for (let i = 0; i < Number(len); i++) bits.push((bytes[i >> 3] >> (7 - (i & 7))) & 1);
  return { v4: net.isIPv4(ip), bits };
}

function encode(v) {
  const head = (type, size) => {
    if (size < 29) return Buffer.from([(type << 5) | size]);
    if (size < 285) return Buffer.from([(type << 5) | 29, size - 29]);
    const b = Buffer.alloc(3);
    b[0] = (type << 5) | 30;
    b.writeUInt16BE(size - 285, 1);
    return b;
  };
  if (typeof v === 'string') {
    const s = Buffer.from(v, 'utf8');
    return Buffer.concat([head(2, s.length), s]);
  }
  if (typeof v === 'number' && !Number.isInteger(v)) {
    const b = Buffer.alloc(8);
    b.writeDoubleBE(v);
    return Buffer.concat([Buffer.from([(3 << 5) | 8]), b]);
  }
  if (typeof v === 'number') {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(v);
    return Buffer.concat([Buffer.from([(6 << 5) | 4]), b]);
  }
  const entries = Object.entries(v);
  return Buffer.concat([head(7, entries.length), ...entries.flatMap(([k, x]) => [encode(k), encode(x)])]);
}

// nets: [[cidr, record], …]
function mmdb(nets, { ipVersion = 6, type = 'test' } = {}) {
  const nodes = [[null, null]];
  const data = [];
  let dataLen = 0;
  for (const [cidr, rec] of nets) {
    const { v4, bits } = bitsOf(cidr);
    const path = ipVersion === 6 && v4 ? [...Array(96).fill(0), ...bits] : bits;
    const enc = encode(rec);
    const ref = { data: dataLen };
    data.push(enc);
    dataLen += enc.length;
    let n = 0;
    for (let i = 0; i < path.length; i++) {
      const bit = path[i];
      if (i === path.length - 1) nodes[n][bit] = ref;
      else {
        if (typeof nodes[n][bit] !== 'number') {
          nodes.push([null, null]);
          nodes[n][bit] = nodes.length - 1;
        }
        n = nodes[n][bit];
      }
    }
  }
  const count = nodes.length;
  const val = (r) => (r === null ? count : typeof r === 'number' ? r : count + 16 + r.data);
  const tree = Buffer.alloc(count * 6);
  nodes.forEach(([l, r], i) => {
    tree.writeUIntBE(val(l), i * 6, 3);
    tree.writeUIntBE(val(r), i * 6 + 3, 3);
  });
  const meta = encode({ node_count: count, record_size: 24, ip_version: ipVersion, database_type: type, binary_format_major_version: 2, binary_format_minor_version: 0, build_epoch: Math.floor(Date.now() / 1000) });
  return Buffer.concat([tree, Buffer.alloc(16), ...data, Buffer.from([0xab, 0xcd, 0xef]), Buffer.from('MaxMind.com'), meta]);
}

// files: { name: Buffer } -> a gzipped tar with them under package/
function tgz(files) {
  const parts = [];
  for (const [name, body] of Object.entries(files)) {
    const h = Buffer.alloc(512);
    h.write(`package/${name}`, 0, 'utf8');
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136);
    h.write('        ', 148);
    h[156] = 48;
    h.write('ustar\0', 257);
    h.write('00', 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    parts.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}

module.exports = { mmdb, tgz };
