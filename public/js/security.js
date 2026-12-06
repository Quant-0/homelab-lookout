'use strict';
// The Security page: what the UniFi gateway blocked over a chosen time span, on a world map, with
// the countries, the signatures and rules, the ports and the latest events. The time span is kept in
// the address (#7d). Each event is kept for the days chosen in Admin; the counts for longer.

const { el, fmt } = HD;
const $ = (id) => document.getElementById(id);
const RANGES = ['24h', '7d', '30d', '1y'];
const range = () => (RANGES.includes(location.hash.slice(1)) ? location.hash.slice(1) : '24h');
const KIND = { ips: 'Intrusion prevention', firewall: 'Firewall rule' };

let mapBox = null;
const mapView = {}; // the zoom, kept when the data is reloaded
// an address: click for who owns it and what was seen from it
const ipButton = (ip) => el('button', { type: 'button', class: 'linklike num', title: `About ${ip}`, onclick: () => NetSec.ipDrawer(ip, mapBox) }, ip);

const bars = (rows, label, value) => {
  const max = Math.max(1, ...rows.map(value));
  return rows.length ? el('div', { class: 'energy-devices' }, rows.map((r) => {
    const bar = el('div');
    bar.style.width = `${((value(r) / max) * 100).toFixed(1)}%`;
    return el('div', { class: 'meter-row' }, el('span', { class: 'label', title: label(r), text: label(r) }), el('div', { class: 'meter' }, bar), el('span', { class: 'value num', text: fmt.n(value(r)) }));
  })) : el('p', { class: 'small muted', text: 'Nothing in this time span.' });
};

function render(r) {
  document.title = `Security · ${r.title}`;
  HD.shell({ active: 'security', title: r.title, admin: r.loggedIn, viewer: r.viewer });
  $('nav').replaceChildren(...(r.loggedIn ? [HD.iconButton('settings', 'Settings', { href: '/admin#network-security' })] : []));
  for (const b of $('sec-range').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.range === range()));
  const s = r.summary;
  $('sec-off').hidden = Boolean(s);
  $('sec-body').hidden = !s;
  if (!s) {
    $('sec-off').replaceChildren(el('section', { class: 'card' }, el('p', { text: 'Network security is not switched on.' }),
      el('p', { class: 'small muted', text: 'Let the UniFi gateway send its security events here (syslog), or read them from the UniFi console, in Admin → Network security.' }),
      r.loggedIn ? el('a', { class: 'button primary', href: '/admin#network-security', text: 'Set it up' }) : null));
    return;
  }
  $('sec-kept').textContent = range() !== '24h' && s.keptDays < { '7d': 7, '30d': 30, '1y': 365 }[range()] ? `Each event is kept for ${s.keptDays} days; the map and the countries cover the whole time span.` : '';
  const inside = s.inside || [];
  $('sec-inside').replaceChildren(...(inside.length ? [el('div', { class: 'callout critical' },
    el('b', null, HD.icon('octagon-alert'), 'From inside your network'),
    el('span', { class: 'small', text: 'These machines reached out to something an intrusion prevention signature knows as bad. Look at them first.' }),
    el('ul', { class: 'small' }, inside.slice(0, 8).map((x) => el('li', null, `${fmt.time(x.t)} · ${x.client || x.src} → `, x.dst ? ipButton(x.dst) : '?', `${x.dport ? `:${x.dport}` : ''}${x.cc ? ` (${NetSec.name(x.cc)})` : ''} · ${x.sig || ''}`))))] : []));
  const tile = (label, value, detail) => el('div', { class: 'tile' }, el('div', { class: 'label', text: label }), el('div', { class: 'value num', text: fmt.n(value) }), detail ? el('div', { class: 'detail', text: detail }) : '');
  $('sec-tiles').replaceChildren(
    tile('Blocked', s.total, NetSec.RANGE_NAMES[s.range]),
    tile('Intrusion prevention', s.ips, 'Signatures (IPS)'),
    tile('Firewall rules', s.firewall, 'Rules with logging on'),
    tile('Countries', s.countries.length, s.unknown ? `${fmt.n(s.unknown)} from an unknown place` : 'Where from'));
  mapBox = NetSec.map(s, { zoom: mapView, onCountry: (cc) => {
    const row = document.querySelector(`#sec-countries [data-cc="${cc}"]`);
    row?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    row?.classList.add('flash');
    setTimeout(() => row?.classList.remove('flash'), 1500);
  } });
  $('sec-map').replaceChildren(mapBox);
  $('sec-credit').textContent = [r.credit, s.geo === 'city' ? 'Cities are approximate.' : null].filter(Boolean).join(' · ');
  NetSec.loadWorld().catch(() => {}).finally(() => {
    $('sec-countries').replaceChildren(bars(s.countries.slice(0, 40), (c) => `${c.cc} · ${NetSec.name(c.cc)}`, (c) => c.n));
    for (const [i, row] of [...$('sec-countries').querySelectorAll('.meter-row')].entries()) row.dataset.cc = s.countries[i].cc;
  });
  $('sec-sigs').replaceChildren(bars(s.signatures, (x) => x.sig, (x) => x.n));
  $('sec-ports').replaceChildren(bars(s.ports, (x) => `${x.dport}${x.proto ? `/${x.proto.toLowerCase()}` : ''}`, (x) => x.n));
  $('sec-recent').replaceChildren(s.recent.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'sec-table' },
    el('thead', null, el('tr', null, ['Time', 'What', 'Direction', 'Other end', 'Where', 'Port', 'Signature or rule', 'Your machine'].map((h) => el('th', { text: h })))),
    el('tbody', null, s.recent.map((x) => el('tr', { class: x.kind === 'ips' && x.dir === 'out' ? 'critical' : '' },
      el('td', { class: 'num', text: fmt.time(x.t) }),
      el('td', { text: KIND[x.kind] || x.kind }),
      el('td', { text: x.dir === 'in' ? 'In' : x.dir === 'out' ? 'Out' : '–' }),
      el('td', { class: 'num' }, x.remote ? ipButton(x.remote) : '–'),
      el('td', { text: [x.city, x.cc ? NetSec.name(x.cc) : null].filter(Boolean).join(', ') || '–' }),
      el('td', { class: 'num', text: x.dport ? `${x.dport}${x.proto ? `/${x.proto.toLowerCase()}` : ''}` : '–' }),
      el('td', { text: x.sig || '–' }),
      el('td', { text: x.client || '' }))))))
    : el('p', { class: 'small muted', text: 'Nothing kept in this time span.' }));
}

async function load() {
  try {
    const r = await HD.api('GET', `/api/security?range=${range()}`);
    $('global-error').classList.add('hidden');
    render(r);
  } catch (e) {
    if (e.status === 401) location.href = '/login?next=security';
    $('global-error').textContent = `Could not load: ${e.message}`;
    $('global-error').classList.remove('hidden');
  }
}
for (const b of document.querySelectorAll('#sec-range button')) b.addEventListener('click', () => (location.hash = b.dataset.range));
window.addEventListener('hashchange', load);
load();
setInterval(() => document.visibilityState === 'visible' && load(), 60000);
