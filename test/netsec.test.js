'use strict';
// Network security: syslog from a UniFi gateway (CEF intrusion prevention, iptables firewall lines,
// over UDP and TCP, from allowed senders only), the UniFi API (the v2 system log on Network 10, the
// old IPS list being gone), where addresses are (DB-IP's own .mmdb.gz for countries; the npm
// package, a .tgz, for cities), the alert for a machine of your own, how long things are kept with
// the size estimate, and deleting it all. The DB-IP and npm mocks live here.
const http = require('node:http');
const dgram = require('node:dgram');
const net = require('node:net');
const zlib = require('node:zlib');
const { mmdb, tgz } = require('./mocks/mmdb.js');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:18080';
const FP = process.env.MOCK_FP;
const SYSLOG = 18514;
let failures = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = '';
let csrf = '';
async function req(method, p, body) {
  const h = { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(method !== 'GET' && csrf ? { 'X-CSRF-Token': csrf } : {}) };
  const r = await fetch(BASE + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(150);
  }
  return null;
}

// --- DB-IP (countries, the official nested records) and the npm registry (cities, flat records) ---
const country = mmdb([['81.0.0.0/8', { country: { iso_code: 'RU' } }], ['45.0.0.0/8', { country: { iso_code: 'US' } }], ['2a00::/16', { country: { iso_code: 'DE' } }], ['203.0.113.0/24', { country: { iso_code: 'NO' } }]], { type: 'DBIP-Country-Lite' });
const city4 = mmdb([['45.7.0.0/16', { city: 'Dallas', country_code: 'US', latitude: 32.78, longitude: -96.8 }], ['81.0.0.0/8', { city: 'Moscow', country_code: 'RU', latitude: 55.75, longitude: 37.62 }]], { ipVersion: 4 });
const city6 = mmdb([['2a00::/16', { city: 'Berlin', country_code: 'DE', latitude: 52.52, longitude: 13.4 }]]);
const hits = [];
http.createServer((q, res) => {
  hits.push(q.url);
  if (/^\/dbip\/dbip-country-lite-\d{4}-\d\d\.mmdb\.gz$/.test(q.url)) return res.end(zlib.gzipSync(country));
  if (q.url === '/npm/@ip-location-db%2fdbip-city-mmdb/latest') return res.end(JSON.stringify({ version: '2.3.2026060513', dist: { tarball: 'http://127.0.0.1:18497/npm/city.tgz' } }));
  if (q.url === '/npm/city.tgz') return res.end(tgz({ 'DBIP-LICENSE': Buffer.from('CC BY 4.0'), 'dbip-city-ipv4.mmdb': city4, 'dbip-city-ipv6.mmdb': city6 }));
  res.writeHead(404).end();
}).listen(18497, '127.0.0.1');

const udp = dgram.createSocket('udp4');
const sendUdp = (line) => new Promise((r) => udp.send(Buffer.from(line), SYSLOG, '127.0.0.1', r));
const sendTcp = (lines) => new Promise((resolve) => {
  const s = net.connect(SYSLOG, '127.0.0.1', () => s.end(lines.map((l) => `${Buffer.byteLength(l)} ${l}\n`).join('')));
  s.on('close', resolve);
  s.on('error', resolve);
});
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const cef = (o) => `<14>Dec  6 10:16:13 UDM-Pro CEF:0|Ubiquiti|UniFi Network|10.0.162|201|Threat Detected and Blocked|9|UNIFIcategory=Security UNIFIsubCategory=Intrusion Prevention UNIFIhost=UDM-Pro ${Object.entries(o).map(([k, v]) => `${k}=${v}`).join(' ')} msg=A threat was blocked, see ${o.UNIFIipsSignature || 'the log'}`;

(async () => {
  let r = await req('POST', '/api/login', { username: 'admin', password: 'correct horse battery' });
  csrf = (await req('GET', '/api/session')).json.csrf;
  ok((await req('GET', '/api/dashboard')).json.security === null, 'off until switched on: nothing on Home');
  r = await req('GET', '/api/security');
  ok(r.status === 200 && r.json.summary === null && r.json.on === false, 'the Security page says it is off');

  // checked like in Admin
  for (const [b, re] of [
    [{ syslog: { enabled: true, port: 80 } }, /1024/],
    [{ keepEventsDays: 30, keepCountsDays: 14 }, /at least as long/],
    [{ keepEventsDays: 0 }, /1–90/],
    [{ syslog: { enabled: true, port: 18514, allow: 'not-an-ip' } }, /192\.168/],
    [{ api: { enabled: true, hostId: null } }, /UniFi console/],
    [{ home: 'Oslo' }, /country code/],
    [{ home: '95, 10' }, /latitude/],
  ]) {
    r = await req('PUT', '/api/admin/security', { keepEventsDays: 7, keepCountsDays: 365, geo: 'country', ...b });
    ok(r.status === 400 && re.test(r.json?.error || ''), `refused: ${r.json?.error}`);
  }

  // syslog on, by country
  r = await req('PUT', '/api/admin/security', { syslog: { enabled: true, port: SYSLOG, allow: '' }, api: { enabled: false }, geo: 'country', keepEventsDays: 7, keepCountsDays: 365, insideAlert: true });
  ok(r.status === 200 && r.json.settings.syslog.enabled && r.json.settings.syslog.port === SYSLOG, 'saved: syslog on its port');
  const st = await until(async () => { const x = (await req('GET', '/api/admin/security')).json; return x.syslog.listening && x.geo.kind === 'country' && x; });
  ok(st, 'listening, and the country database downloaded');
  ok(st && /^127\.0\.0\.1/.test(st.geo.from) && !st.geo.mirror && hits.some((h) => /dbip-country-lite/.test(h)), `from DB-IP itself (${st?.geo.from})`);

  // what the gateway sends
  const lines = [
    // from outside, blocked by IPS; no region from UniFi: DB-IP says Russia
    cef({ src: '81.2.3.4', spt: 51515, dst: '192.168.1.10', dpt: 22, proto: 'TCP', act: 'blocked', UNIFIrisk: 'medium', UNIFIdirection: 'incoming', UNIFIpolicyType: 'IDS/IPS', UNIFIipsSignature: 'ET SCAN Potential SSH Scan', UNIFIipsSignatureId: 2001219, UNIFIutcTime: iso(5000) }),
    // the same again (UniFi resends): counted once
    cef({ src: '81.2.3.4', spt: 51515, dst: '192.168.1.10', dpt: 22, proto: 'TCP', act: 'blocked', UNIFIrisk: 'medium', UNIFIdirection: 'incoming', UNIFIpolicyType: 'IDS/IPS', UNIFIipsSignature: 'ET SCAN Potential SSH Scan', UNIFIipsSignatureId: 2001219, UNIFIutcTime: iso(5000) }),
    // one of your own machines reaching out to a known command server
    cef({ src: '192.168.1.50', spt: 50330, dst: '45.1.2.3', dpt: 4444, proto: 'TCP', act: 'blocked', UNIFIrisk: 'high', UNIFIdirection: 'outgoing', UNIFIpolicyName: 'Malware and Trojans', UNIFIpolicyType: 'IDS/IPS', UNIFIsrcClientAlias: 'kids-laptop', UNIFIsrcClientMac: 'aa:bb:cc:dd:ee:01', UNIFIsrcZone: 'Internal', UNIFIipsSignature: 'ET MALWARE VenomRAT CnC Server Keepalive', UNIFIipsSignatureId: 2055754, UNIFIutcTime: iso(3000) }),
    // an address DB-IP doesn't know; UniFi's own region is used
    cef({ src: '198.51.100.7', dst: '192.168.1.10', dpt: 3389, proto: 'TCP', act: 'blocked', UNIFIdirection: 'incoming', UNIFIsrcRegion: 'CN', UNIFIpolicyType: 'IDS/IPS', UNIFIipsSignature: 'ET SCAN RDP probe', UNIFIutcTime: iso(2000) }),
    // a firewall rule with logging on (the older iptables line)
    '<4>Dec  6 10:16:14 UDM-Pro kernel: [WAN_IN-D-2000] DESCR="Block bad countries" IN=eth8 OUT=br0 MAC=00:11 SRC=81.9.9.9 DST=192.168.1.20 LEN=60 TOS=0x00 PROTO=TCP SPT=40000 DPT=8080 WINDOW=1024',
    // one of your own networks to another (IoT VLAN to LAN): not for the map
    '<4>Dec  6 10:16:14 UDM-Pro kernel: [LAN_IN-D-2001] DESCR="Block IoT to LAN" IN=br10 OUT=br0 SRC=192.168.10.5 DST=192.168.1.10 PROTO=TCP SPT=40001 DPT=445',
    // an IoT device to the gateway itself (UniFi names no destination): not for the map either
    '<14>Dec  6 17:08:01 UDM-Pro CEF:0|Ubiquiti|UniFi Network|10.0.162|302|Blocked by Firewall|3|UNIFIcategory=Security UNIFIsubCategory=Firewall src=192.168.30.21 spt=5353 proto=UDP dpt=46626 act=blocked UNIFIpolicyName=Block IoT to UDM Pro UNIFIsrcZone=IoT UNIFIdstZone=Gateway UNIFIsrcClientAlias=Google Nest Hub 97:f1 msg=Blocked',
    '<14>Dec  6 17:08:02 UDM-Pro CEF:0|Ubiquiti|UniFi Network|10.0.162|302|Blocked by Firewall|3|UNIFIcategory=Security UNIFIsubCategory=Firewall proto=UDP act=blocked UNIFIpolicyName=Block IoT to UDM Pro UNIFIsrcZone=IoT UNIFIdstZone=Gateway UNIFIsrcClientAlias=Stue-TV 26:d3 msg=Blocked',
    // allowed traffic and other noise: not kept
    '<4>Dec  6 10:16:15 UDM-Pro kernel: [LAN_LOCAL-A-4000] DESCR="Allow DNS" IN=br0 OUT= SRC=192.168.1.30 DST=192.168.1.1 PROTO=UDP SPT=5353 DPT=53',
    '<14>Dec  6 10:16:16 UDM-Pro CEF:0|Ubiquiti|UniFi Network|10.0.162|400|WiFi Client Connected|1|UNIFIcategory=Monitoring UNIFIclientAlias=phone msg=connected',
    'just some text',
  ];
  for (const l of lines.slice(0, 4)) await sendUdp(l);
  await sendTcp(lines.slice(4)); // TCP, octet-counted
  const sec = await until(async () => { const x = (await req('GET', '/api/security?range=24h')).json.summary; return x?.total >= 4 && x; });
  ok(sec && sec.total === 4 && sec.ips === 3 && sec.firewall === 1, `four kept, each once: 3 IPS, 1 firewall (${sec?.total}: ${sec?.ips}/${sec?.firewall})`);
  const cc = Object.fromEntries((sec?.countries || []).map((c) => [c.cc, c.n]));
  ok(cc.RU === 2 && cc.US === 1 && cc.CN === 1, `by country: Russia 2 (DB-IP), the US 1 (where it was going), China 1 (UniFi's region): ${JSON.stringify(cc)}`);
  ok(sec?.signatures.some((s) => /VenomRAT/.test(s.sig)) && sec.ports.some((p) => p.dport === 22) && sec.recent.length === 4, 'the signatures, the ports and the latest events');
  ok(sec?.inside.length === 1 && sec.inside[0].client === 'kids-laptop', 'the machine of your own is named');
  const fl = Object.fromEntries((sec?.flows || []).map((f) => [`${f.dir}:${f.cc}`, f.n]));
  ok(fl['in:RU'] === 2 && fl['out:US'] === 1 && fl['in:CN'] === 1, `the lines: in from Russia and China, out to the US (${JSON.stringify(fl)})`);
  ok(sec?.home === null, 'where you are is not known yet (no public IP)');
  const adm = (await req('GET', '/api/admin/security')).json;
  ok(adm.syslog.received >= 8 && adm.syslog.kept === 4 && adm.syslog.lastFrom === '127.0.0.1', `the syslog state (${adm.syslog.received} lines, ${adm.syslog.kept} kept)`);

  // one address: who owns it, and what was seen from it
  let ipi = (await req('GET', '/api/security/ip/81.2.3.4')).json;
  ok(ipi.owner?.owner === 'Bad Host LLC' && ipi.owner.network === 'BADHOST-NET' && ipi.owner.range === '81.2.0.0/16' && ipi.owner.abuse === 'abuse@badhost.invalid' && ipi.owner.country === 'RU' && ipi.owner.registry === 'rdap.db.ripe.net', `who owns it, from the registry (${JSON.stringify(ipi.owner)})`);
  ok(ipi.geo?.cc === 'RU' && ipi.seen.n === 1 && ipi.seen.ips === 1 && ipi.signatures[0]?.sig === 'ET SCAN Potential SSH Scan' && ipi.ports[0]?.dport === 22 && ipi.targets[0]?.who === '192.168.1.10', 'where it is and what was seen from it');
  ipi = (await req('GET', '/api/security/ip/192.168.1.50')).json;
  ok(ipi.private && ipi.owner === null && ipi.seen.out === 1, 'one of your own: no registry asked');
  ok((await req('GET', '/api/security/ip/not-an-ip')).status === 404 && (await req('GET', '/api/security/ip/1.2.3.999')).status === 400, 'only addresses');

  // Home, Needs you, and the alert
  const dash = (await req('GET', '/api/dashboard')).json;
  ok(dash.security?.total === 4 && dash.security.countries.length === 3, 'a card on Home');
  const threat = dash.attention.find((a) => a.type === 'security');
  ok(threat && threat.severity === 'critical' && /kids-laptop/.test(threat.text) && /VenomRAT/.test(threat.text) && /45\.1\.2\.3/.test(threat.detail), `Network threat under Needs you: ${threat?.text} · ${threat?.detail}`);
  ok(dash.attention.filter((a) => a.type === 'security').length === 1, 'only the inside one is an alert; blocked attempts from outside are not');

  // how big it gets
  const s1 = adm.storage;
  ok(s1 && s1.events === 4 && s1.bytes > 0 && s1.perEventB >= 150 && s1.geoBytes > 0, `the size now and per event (${s1?.bytes} B, ${s1?.perEventB} B per event)`);

  // the UniFi API as well: a UniFi console from Devices, read through the v2 system log
  r = await req('POST', '/api/admin/devices', { name: 'gw', kind: 'gateway', location: 'rack', u: 12, height: 1, connections: [{ type: 'unifi', address: '127.0.0.1:18443', username: 'viewer', secret: 'unifipass', tlsMode: 'pin', fingerprint: FP }] });
  const hostId = (await req('GET', '/api/admin/hosts')).json?.hosts?.find((h) => h.type === 'unifi')?.id || (await req('GET', '/api/admin/security')).json.consoles[0]?.id;
  ok(Boolean(hostId), 'the console is offered');
  r = await req('PUT', '/api/admin/security', { syslog: { enabled: true, port: SYSLOG, allow: '' }, api: { enabled: true, hostId }, geo: 'country', keepEventsDays: 7, keepCountsDays: 365, insideAlert: true });
  ok(r.status === 200, `the API switched on ${r.json?.error || ''}`);
  const api = await until(async () => { const x = (await req('GET', '/api/admin/security')).json.api; return (x.at && x) || null; });
  ok(api && api.rows === 2 && api.sample.length === 2 && /THREAT_BLOCKED/.test(api.sample.join()), 'Admin has what UniFi sent, for troubleshooting');
  ok(api && !api.error && api.via === 'system log' && api.kept === 1, `read from the v2 system log, the old list being gone; the block between your own VLANs left out (${JSON.stringify(api)})`);
  const s2 = (await req('GET', '/api/security?range=7d')).json.summary;
  const home = await until(async () => (await req('GET', '/api/security')).json.summary.home);
  ok(home && home.cc === 'NO' && home.from === 'ip', `where you are, from the public IP the console reports (${JSON.stringify(home)})`);
  ok((await req('GET', '/api/admin/security')).json.home?.cc === 'NO', 'and Admin says so');
  ok(s2.total === 5 && s2.countries.find((c) => c.cc === 'RU').n === 3 && s2.recent.some((e) => /MSSQL/.test(e.sig)), 'its event is on the map too');

  // by city: from the npm package (DB-IP's own address has no city file here)
  r = await req('PUT', '/api/admin/security', { syslog: { enabled: true, port: SYSLOG, allow: '' }, api: { enabled: false }, geo: 'city', keepEventsDays: 7, keepCountsDays: 365, insideAlert: true });
  const st2 = await until(async () => { const x = (await req('GET', '/api/admin/security')).json; return x.geo.kind === 'city' && x; });
  ok(st2 && st2.geo.mirror && /dbip-city-mmdb 2\.3\.2026060513/.test(st2.geo.from), `cities from the npm package (${st2?.geo.from || JSON.stringify((await req('GET', '/api/admin/security')).json.geo)})`);
  await sendUdp(cef({ src: '45.7.7.7', dst: '192.168.1.10', dpt: 443, proto: 'TCP', act: 'blocked', UNIFIdirection: 'incoming', UNIFIpolicyType: 'IDS/IPS', UNIFIipsSignature: 'ET WEB probe', UNIFIutcTime: iso(1000) }));
  await sendUdp(cef({ src: '2a00:1::5', dst: '192.168.1.10', dpt: 443, proto: 'TCP', act: 'blocked', UNIFIdirection: 'incoming', UNIFIpolicyType: 'IDS/IPS', UNIFIipsSignature: 'ET WEB probe v6', UNIFIutcTime: iso(900) }));
  const s3 = await until(async () => { const x = (await req('GET', '/api/security')).json.summary; return x.cities.length >= 2 && x; });
  ok(s3 && s3.flows.some((f) => f.city === 'Dallas' && f.lat > 32), 'with cities, the lines start at the city');
  ok(s3 && s3.cities.some((c) => c.city === 'Dallas' && Math.abs(c.lat - 32.78) < 0.01) && s3.cities.some((c) => c.city === 'Berlin'), `a dot per city, IPv4 and IPv6 (${JSON.stringify(s3?.cities)})`);

  // kept while there was no location database (the first read takes the last day at once, while it
  // is still downloading): placed on the map once it is there
  const setSec = (b) => req('PUT', '/api/admin/security', { syslog: { enabled: true, port: SYSLOG, allow: '' }, api: { enabled: false }, keepEventsDays: 7, keepCountsDays: 365, insideAlert: true, ...b });
  await setSec({ geo: 'off' });
  await sleep(300);
  const ru0 = (await req('GET', '/api/security')).json.summary.countries.find((c) => c.cc === 'RU').n;
  await sendUdp(cef({ src: '81.44.44.44', dst: '192.168.1.10', dpt: 8443, proto: 'TCP', act: 'blocked', UNIFIdirection: 'incoming', UNIFIpolicyType: 'IDS/IPS', UNIFIipsSignature: 'ET late', UNIFIutcTime: iso(400) }));
  const un = await until(async () => { const x = (await req('GET', '/api/security')).json.summary; return x.recent.some((e) => e.sig === 'ET late') && x; });
  ok(un && un.unknown >= 1 && un.recent.find((e) => e.sig === 'ET late').cc === null, 'without the database: from an unknown place');
  await setSec({ geo: 'city' });
  const placed = (await req('GET', '/api/security')).json.summary;
  const late = placed.recent.find((e) => e.sig === 'ET late');
  ok(late?.cc === 'RU' && late.city === 'Moscow' && placed.countries.find((c) => c.cc === 'RU').n === ru0 + 1 && placed.unknown === un.unknown - 1, `with it again: placed, in the counts too (${JSON.stringify(late)}, unknown ${un.unknown} → ${placed.unknown})`);

  // only allowed senders
  r = await req('PUT', '/api/admin/security', { syslog: { enabled: true, port: SYSLOG, allow: '10.0.0.1, 10.1.0.0/16' }, api: { enabled: false }, geo: 'city', keepEventsDays: 7, keepCountsDays: 365, insideAlert: true });
  ok(r.status === 200 && r.json.settings.syslog.allow.length === 2, 'senders limited to the gateway');
  r = await req('PUT', '/api/admin/security', { syslog: { enabled: true, port: SYSLOG, allow: '10.0.0.1, 10.1.0.0/16' }, api: { enabled: false }, geo: 'city', home: '59.91, 10.75', keepEventsDays: 7, keepCountsDays: 365, insideAlert: true });
  ok(r.json.home?.lat === 59.91 && r.json.home.from === 'set', 'where you are, set by hand');
  await sleep(300);
  await sendUdp(cef({ src: '81.7.7.7', dst: '192.168.1.10', dpt: 25, act: 'blocked', UNIFIdirection: 'incoming', UNIFIpolicyType: 'IDS/IPS', UNIFIipsSignature: 'ET spoofed', UNIFIutcTime: iso(500) }));
  await sleep(400);
  const a3 = (await req('GET', '/api/admin/security')).json;
  ok(a3.syslog.refused >= 1 && (await req('GET', '/api/security')).json.summary.total === 8, 'a line from anyone else is refused');

  // blocks between your own networks, when asked for, and tidied away again when not
  r = await req('PUT', '/api/admin/security', { syslog: { enabled: true, port: SYSLOG, allow: '' }, api: { enabled: false }, geo: 'city', internal: true, keepEventsDays: 7, keepCountsDays: 365, insideAlert: true });
  ok(r.json.settings.internal === true, 'blocks between my own networks: on');
  await sleep(300);
  const before = (await req('GET', '/api/security')).json.summary.total;
  await sendUdp('<4>Dec  6 10:17:14 UDM-Pro kernel: [LAN_IN-D-2001] DESCR="Block IoT to LAN" IN=br10 OUT=br0 SRC=192.168.10.6 DST=192.168.1.10 PROTO=TCP SPT=40002 DPT=445');
  const withIt = await until(async () => { const x = (await req('GET', '/api/security')).json.summary; return x.total === before + 1 && x; });
  ok(withIt && withIt.unknown >= 1 && withIt.recent.some((e) => /IoT/.test(e.sig)), 'kept, counted with no place on the map');
  r = await req('PUT', '/api/admin/security', { syslog: { enabled: true, port: SYSLOG, allow: '' }, api: { enabled: false }, geo: 'city', internal: false, keepEventsDays: 7, keepCountsDays: 365, insideAlert: true });
  const after = (await req('GET', '/api/security')).json.summary;
  ok(after.total === before && !after.recent.some((e) => /IoT/.test(e.sig)), 'switched off: the one kept is tidied away, from the counts too');

  // the time kept, and deleting it all
  r = await req('POST', '/api/admin/security/clear', {});
  ok(r.status === 200 && r.json.storage.events === 0 && (await req('GET', '/api/security')).json.summary.total === 0, 'Delete what is kept empties the map');
  r = await req('PUT', '/api/admin/security', { syslog: { enabled: false, port: SYSLOG }, api: { enabled: false }, geo: 'off', keepEventsDays: 3, keepCountsDays: 30, insideAlert: false });
  ok(r.status === 200 && r.json.settings.keepEventsDays === 3 && !r.json.syslog.listening, 'switched off again');
  ok((await req('GET', '/api/dashboard')).json.security === null, 'and gone from Home');
  // the change is a version in the history, named for people
  const hist = (await req('GET', '/api/admin/config-history')).json;
  ok(JSON.stringify(hist || {}).includes('Network security'), 'the settings are in the configuration history');

  udp.close();
  console.log(failures ? `\n${failures} FAILED` : '\nALL NETWORK SECURITY TESTS PASSED');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
