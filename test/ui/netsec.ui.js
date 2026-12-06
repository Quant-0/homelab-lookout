'use strict';
// Network security on the pages: the Admin card (syslog, the size estimate following the days kept),
// the Security page (the map, the tiles, the machine of your own first, the latest events, the time
// spans), the card on Home, the wall panel, and a phone. Events are sent as the gateway's syslog;
// where they are from is UniFi's own region (the location database is off here).
const dgram = require('node:dgram');
const { chromium } = require('playwright');
const S = process.env.SCREENSHOT_DIR || require('node:os').tmpdir();
const B = process.env.BASE_URL || 'http://127.0.0.1:18080';
const PORT = 18515;
const problems = [];
const check = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) problems.push(m); };
const udp = dgram.createSocket('udp4');
const send = (line) => new Promise((r) => udp.send(Buffer.from(line), PORT, '127.0.0.1', r));
const cef = (o) => `<14>Dec  6 10:16:13 UDM-Pro CEF:0|Ubiquiti|UniFi Network|10.0.162|201|Threat Detected and Blocked|9|UNIFIcategory=Security UNIFIpolicyType=IDS/IPS act=blocked proto=TCP ${Object.entries(o).map(([k, v]) => `${k}=${v}`).join(' ')} msg=blocked`;
(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${m.text()}`));
  page.on('dialog', (d) => d.accept());
  await page.goto(B + '/login');
  await page.fill('#username', 'admin');
  await page.fill('#password', 'correct horse battery');
  await page.click('button[type=submit]');
  await page.waitForURL(B + '/');
  check(await page.locator('#security-sec').isHidden(), 'nothing on Home before it is switched on');

  // Admin: the card, with the estimate following the days kept
  await page.goto(B + '/admin#network-security');
  await page.waitForSelector('#netsec-card #netsec-estimate b');
  const est1 = await page.textContent('#netsec-estimate b');
  await page.fill('#netsec-form input[name=keepEventsDays]', '60');
  const est2 = await page.textContent('#netsec-estimate b');
  check(/About .*(MB|GB|kB)/.test(est1) && est1 !== est2 && /60 days/.test(await page.textContent('#netsec-estimate')), `the size estimate follows the days kept (${est1} → ${est2})`);
  await page.fill('#netsec-form input[name=keepEventsDays]', '7');
  await page.check('#netsec-form input[name=syslogEnabled]');
  await page.fill('#netsec-form input[name=port]', String(PORT));
  await page.selectOption('#netsec-form select[name=geo]', 'off');
  await page.fill('#netsec-form input[name=home]', 'no');
  await page.click('#netsec-form button[type=submit]');
  await page.waitForFunction(() => /Listening on port/.test(document.getElementById('netsec-syslog-state').textContent), null, { timeout: 8000 });
  check(/CyberSecure/.test(await page.textContent('#netsec-syslog-how')) && /18515/.test(await page.textContent('#netsec-syslog-how')), 'how to point UniFi here, with the port');
  await page.screenshot({ path: `${S}/netsec-admin.png`, fullPage: false });

  // what the gateway sends
  const t = (s) => new Date(Date.now() - s * 1000).toISOString();
  await send(cef({ src: '81.2.3.4', dst: '192.168.1.10', dpt: 22, UNIFIdirection: 'incoming', UNIFIsrcRegion: 'RU', UNIFIipsSignature: 'ET SCAN Potential SSH Scan', UNIFIutcTime: t(50) }));
  await send(cef({ src: '81.2.3.9', dst: '192.168.1.10', dpt: 23, UNIFIdirection: 'incoming', UNIFIsrcRegion: 'RU', UNIFIipsSignature: 'ET SCAN Telnet', UNIFIutcTime: t(40) }));
  await send(cef({ src: '198.51.100.7', dst: '192.168.1.10', dpt: 3389, UNIFIdirection: 'incoming', UNIFIsrcRegion: 'CN', UNIFIipsSignature: 'ET SCAN RDP probe', UNIFIutcTime: t(30) }));
  await send(cef({ src: '192.168.1.50', dst: '45.1.2.3', dpt: 4444, UNIFIdirection: 'outgoing', UNIFIdstRegion: 'NL', UNIFIsrcClientAlias: 'kids-laptop', UNIFIsrcClientMac: 'aa:bb:cc:dd:ee:01', UNIFIrisk: 'high', UNIFIipsSignature: 'ET MALWARE VenomRAT CnC Server Keepalive', UNIFIutcTime: t(20) }));
  await page.waitForTimeout(500);

  // the Security page
  await page.goto(B + '/security');
  await page.waitForSelector('#sec-map svg.ns-svg');
  check((await page.textContent('#sec-tiles')).replace(/\s+/g, ' ').includes('Blocked4'), `the tiles (${(await page.textContent('#sec-tiles')).replace(/\s+/g, ' ')})`);
  check(await page.locator('#sec-map path.ns-land.hit').count() === 3, 'three countries shaded on the map');
  check(await page.locator('#sec-map .ns-flow.dash.in').count() === 2 && await page.locator('#sec-map .ns-flow.dash.out').count() === 1 && await page.locator('#sec-map .ns-home').count() === 1, 'a line from Russia and China to Norway, and one out to the Netherlands');
  check(await page.locator('#sec-map .ns-flow.dash').first().evaluate((p) => getComputedStyle(p).animationName === 'ns-fly'), 'the dash runs along the line');
  check(await page.locator('#sec-map path[data-cc=RU]').evaluate((p) => p.style.fill.includes('color-mix') || getComputedStyle(p).fill !== ''), 'Russia shaded by its count');
  check(/kids-laptop/.test(await page.textContent('#sec-inside')) && /VenomRAT/.test(await page.textContent('#sec-inside')), 'the machine of your own first');
  check(/Russia/.test(await page.textContent('#sec-countries')) && /Netherlands/.test(await page.textContent('#sec-countries')), 'the countries by name');
  check(await page.locator('#sec-recent tbody tr').count() === 4 && await page.locator('#sec-recent tbody tr.critical').count() === 1, 'the latest events, the inside one marked');
  // hover a country
  const cn = await page.locator('#sec-map path[data-cc=CN]').boundingBox();
  await page.mouse.move(cn.x + cn.width * 0.45, cn.y + cn.height * 0.5);
  check(/China: 1/.test(await page.textContent('#sec-map .tooltip')), 'hovering a country gives its count');
  await page.screenshot({ path: `${S}/netsec-page.png`, fullPage: true });
  await page.mouse.move(0, 0);
  await page.waitForTimeout(900);
  await page.locator('#sec-map').screenshot({ path: `${S}/netsec-map.png` });
  // zoom: the buttons, the wheel, and back
  const vb = () => page.getAttribute('#sec-map svg.ns-svg', 'viewBox');
  const whole = await vb();
  await page.click('#sec-map .ns-zoom button[aria-label="Zoom in"]');
  const zin = await vb();
  check(zin !== whole && Number(zin.split(' ')[2]) < 1000 && /1\.6×/.test(await page.textContent('#sec-map .ns-zoom-level')), `Zoom in (${whole} → ${zin})`);
  const box = await page.locator('#sec-map svg.ns-svg').boundingBox();
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.3);
  await page.mouse.wheel(0, -400);
  check(Number((await vb()).split(' ')[2]) < Number(zin.split(' ')[2]), 'the wheel zooms where the pointer is');
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
  const before = await vb();
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.45, { steps: 5 });
  await page.mouse.up();
  check((await vb()) !== before, 'dragging moves the map');
  await page.screenshot({ path: `${S}/netsec-zoom.png` });
  await page.click('#sec-map .ns-zoom button[aria-label="Whole world"]');
  check((await vb()) === whole, 'Whole world goes back');
  // an address: who owns it, and back to the map
  await page.locator('#sec-recent button.linklike', { hasText: '81.2.3.4' }).click();
  await page.waitForSelector('dialog.drawer[open] .ns-ip .kv');
  const ipt = await page.textContent('dialog.drawer .ns-ip');
  check(/Bad Host LLC/.test(ipt) && /81\.2\.0\.0\/16/.test(ipt) && /abuse@badhost\.invalid/.test(ipt) && /ET SCAN Potential SSH Scan/.test(ipt) && /AbuseIPDB/.test(ipt), 'clicking an address: its owner, range, abuse contact, what it did and links to look further');
  await page.screenshot({ path: `${S}/netsec-ip.png` });
  await page.click('dialog.drawer button:has-text("Show on the map")');
  await page.waitForTimeout(400);
  check(Number((await vb()).split(' ')[2]) < 1000, 'Show on the map zooms to it');
  await page.click('#sec-range button[data-range="30d"]');
  await page.waitForFunction(() => location.hash === '#30d' && document.querySelector('#sec-range [data-range="30d"]').getAttribute('aria-pressed') === 'true');
  check(/kept for 7 days/.test(await page.textContent('#sec-kept')), '30 days: it says each event is kept for 7');

  // Home
  await page.goto(B + '/');
  await page.waitForSelector('#security-sec .ns-card svg.ns-svg');
  const home = await page.textContent('#security-sec');
  check(/4\s*blocked in 24 hours/.test(home) && /3 by intrusion prevention|4 by intrusion prevention/.test(home) && /kids-laptop/.test(home), `the card on Home (${home.replace(/\s+/g, ' ').slice(0, 160)})`);
  check((await page.textContent('#needs-sec')).includes('VenomRAT'), 'and Needs you has the Network threat');
  await page.locator('#security-sec').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${S}/netsec-home.png` });

  // the wall
  const csrf = (await (await page.request.get(`${B}/api/session`)).json()).csrf;
  const wall = (await (await page.request.get(`${B}/api/dashboard`)).json()).wall;
  const r = await page.request.put(`${B}/api/admin/wall`, { data: { ...wall, panels: [...wall.panels, { type: 'security', w: 2, h: 1 }] }, headers: { 'X-CSRF-Token': csrf } });
  check(r.ok(), 'a Network security panel on the wall');
  const wp = await browser.newPage({ viewport: { width: 1920, height: 1080 }, colorScheme: 'dark', storageState: await ctx.storageState() });
  wp.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await wp.goto(B + '/wall');
  await wp.waitForSelector('#security svg.ns-svg');
  check(/4/.test(await wp.textContent('#security .huge')) && /RU/.test(await wp.textContent('#security')), 'the wall panel: the count, the map and the top countries');
  check(await wp.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1), 'the wall still fits one screen');
  await wp.waitForTimeout(600);
  await wp.screenshot({ path: `${S}/netsec-wall.png` });

  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, storageState: await ctx.storageState() });
  const pp = await phone.newPage();
  await pp.goto(B + '/security');
  await pp.waitForSelector('#sec-map svg.ns-svg');
  check(await pp.evaluate(() => document.documentElement.scrollWidth <= 390), 'the Security page fits a phone');
  await pp.screenshot({ path: `${S}/netsec-phone.png`, fullPage: true });

  udp.close();
  console.log(problems.length ? `\n${problems.length} PROBLEM(S)\n${problems.join('\n')}` : '\nUI OK: no console/CSP errors\nALL NETWORK SECURITY UI TESTS PASSED');
  await browser.close();
  process.exit(problems.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
