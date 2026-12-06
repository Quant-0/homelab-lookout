'use strict';
// Network security on Home, the wall and the Security page: what the UniFi gateway blocked (its
// firewall rules and its intrusion prevention, IPS) and from where, on a world map. The data comes
// with /api/dashboard as `security` (null when it is off) and, in more detail, from /api/security.
// The world (worldmap.js, ~130 kB) is loaded the first time a map is drawn.

const NetSec = (() => {
  const { el, svg, fmt } = HD;
  let worldPromise = null;
  function loadWorld() {
    if (typeof WORLD !== 'undefined') return Promise.resolve(WORLD);
    worldPromise ||= new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/static/js/worldmap.js';
      s.onload = () => resolve(WORLD);
      s.onerror = () => { worldPromise = null; reject(new Error('The world map could not be loaded')); };
      document.head.append(s);
    });
    return worldPromise;
  }

  const name = (cc) => (typeof WORLD !== 'undefined' && WORLD.NAMES[cc]) || cc;
  const RANGE_NAMES = { '24h': 'the last 24 hours', '7d': 'the last 7 days', '30d': 'the last 30 days', '1y': 'the last year' };

  // the share of the busiest country, on a log scale so one loud country doesn't wash out the rest
  const level = (n, max) => (n > 0 && max > 0 ? 0.18 + 0.82 * (Math.log1p(n) / Math.log1p(max)) : 0);

  // The map: countries shaded by how much came from (or went to) them; with city precision a dot per
  // city as well. Hover or tap a country for its count. opts: { compact, onCountry, zoom }. With zoom:
  // the wheel, two fingers or the buttons zoom, dragging moves; box.focus(lon, lat) zooms to a place.
  function map(s, opts = {}) {
    const box = el('div', { class: `ns-map${opts.compact ? ' compact' : ''}` }, el('div', { class: 'ns-map-wait small muted', text: 'Loading the map…' }));
    const tip = el('div', { class: 'tooltip hidden', role: 'status' });
    loadWorld().then((W) => {
      const counts = new Map(s.countries.map((c) => [c.cc, c.n]));
      const max = Math.max(0, ...s.countries.map((c) => c.n));
      const root = svg('svg', { viewBox: `0 0 ${W.W} ${W.H}`, class: 'ns-svg', role: 'img', 'aria-label': `World map of what was blocked, ${RANGE_NAMES[s.range] || ''}: ${s.countries.slice(0, 5).map((c) => `${name(c.cc)} ${c.n}`).join(', ') || 'nothing yet'}` });
      const g = svg('g');
      for (const [cc, , d] of W.COUNTRIES) {
        const n = counts.get(cc) || 0;
        const p = svg('path', { d, class: `ns-land${n ? ' hit' : ''}`, 'data-cc': cc });
        // colour through the style object (the CSP has no inline style attributes)
        if (n) p.style.fill = `color-mix(in srgb, var(--critical) ${Math.round(level(n, max) * 100)}%, var(--surface-3))`;
        g.append(p);
      }
      root.append(g);
      if (s.cities?.length) {
        const cmax = Math.max(...s.cities.map((c) => c.n));
        for (const c of s.cities) {
          const [x, y] = W.project(c.lon, c.lat);
          const r = 1.6 + 5 * Math.sqrt(c.n / cmax);
          const dot = svg('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: r.toFixed(1), class: 'ns-city', 'data-city': `${c.city}|${c.cc}|${c.n}`, 'data-r': r.toFixed(2) });
          root.append(dot);
        }
      }
      root.append(...flowLines(W, s));
      const show = (e) => {
        const t = e.target;
        let text = null;
        if (t.dataset?.city) {
          const [city, cc, n] = t.dataset.city.split('|');
          text = `${city}, ${name(cc)}: ${fmt.n(Number(n))}`;
        } else if (t.dataset?.cc) text = `${name(t.dataset.cc)}: ${fmt.n(counts.get(t.dataset.cc) || 0)}`;
        if (!text) return tip.classList.add('hidden');
        tip.textContent = text;
        tip.classList.remove('hidden');
        const r = box.getBoundingClientRect();
        tip.style.left = `${Math.min(r.width - 160, Math.max(0, e.clientX - r.left + 12))}px`;
        tip.style.top = `${Math.max(0, e.clientY - r.top - 34)}px`;
      };
      root.addEventListener('pointermove', show);
      root.addEventListener('pointerleave', () => tip.classList.add('hidden'));
      let dragged = false;
      if (opts.onCountry) root.addEventListener('click', (e) => !dragged && e.target.dataset?.cc && counts.get(e.target.dataset.cc) && opts.onCountry(e.target.dataset.cc));
      box.replaceChildren(root, tip);
      if (opts.zoom) zoomable(W, box, root, (d) => (dragged = d), typeof opts.zoom === 'object' ? opts.zoom : {});
    }).catch((e) => box.replaceChildren(el('p', { class: 'small muted', text: e.message })));
    return box;
  }

  // Zoom and move by changing the view box; lines and borders keep their width, dots shrink back
  // `keep` holds the view between redraws of the same map (the page reloads its data each minute)
  function zoomable(W, box, root, setDragged, keep) {
    let v = keep.v || { x: 0, y: 0, w: W.W, h: W.H };
    const MAX = 12;
    const apply = () => {
      const k = W.W / v.w;
      root.setAttribute('viewBox', `${v.x.toFixed(2)} ${v.y.toFixed(2)} ${v.w.toFixed(2)} ${v.h.toFixed(2)}`);
      for (const c of root.querySelectorAll('circle[data-r]')) c.setAttribute('r', (Number(c.dataset.r) / k ** 0.75).toFixed(2));
      for (const c of root.querySelectorAll('.ns-end, .ns-home, .ns-home-pulse')) {
        c.dataset.r0 ||= c.getAttribute('r');
        c.setAttribute('r', (Number(c.dataset.r0) / k ** 0.75).toFixed(2));
      }
      keep.v = v;
      box.classList.toggle('zoomed', k > 1.01);
      level.textContent = `${Math.round(k * 10) / 10}×`;
    };
    const clamp = () => {
      v.w = Math.min(W.W, Math.max(W.W / MAX, v.w));
      v.h = v.w * (W.H / W.W);
      v.x = Math.min(W.W - v.w, Math.max(0, v.x));
      v.y = Math.min(W.H - v.h, Math.max(0, v.y));
    };
    // zoom by f around a point in map units
    const zoomAt = (f, mx, my) => {
      const w = v.w / f;
      v = { x: mx - ((mx - v.x) * w) / v.w, y: my - ((my - v.y) * w) / v.w, w, h: w * (W.H / W.W) };
      clamp();
      apply();
    };
    const toMap = (cx, cy) => {
      const r = root.getBoundingClientRect();
      return [v.x + ((cx - r.left) / r.width) * v.w, v.y + ((cy - r.top) / r.height) * v.h];
    };
    const centre = () => [v.x + v.w / 2, v.y + v.h / 2];
    root.addEventListener('wheel', (e) => {
      e.preventDefault();
      zoomAt(Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015)), ...toMap(e.clientX, e.clientY));
    }, { passive: false });
    // one pointer moves, two zoom
    const ptrs = new Map();
    let last = null;
    root.addEventListener('pointerdown', (e) => {
      ptrs.set(e.pointerId, [e.clientX, e.clientY]);
      last = null;
      setDragged(false);
    });
    root.addEventListener('pointermove', (e) => {
      if (!ptrs.has(e.pointerId)) return;
      const prev = ptrs.get(e.pointerId);
      ptrs.set(e.pointerId, [e.clientX, e.clientY]);
      const r = root.getBoundingClientRect();
      if (ptrs.size === 1) {
        const dx = e.clientX - prev[0];
        const dy = e.clientY - prev[1];
        if (Math.abs(dx) + Math.abs(dy) > 0 && (Math.abs(dx) + Math.abs(dy) > 3 || box.classList.contains('dragging'))) {
          if (!box.classList.contains('dragging')) {
            box.classList.add('dragging');
            root.setPointerCapture(e.pointerId);
          }
          setDragged(true);
          v.x -= (dx / r.width) * v.w;
          v.y -= (dy / r.height) * v.h;
          clamp();
          apply();
        }
      } else if (ptrs.size === 2) {
        const [a, b] = [...ptrs.values()];
        const dist = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (last) zoomAt(dist / last, ...toMap((a[0] + b[0]) / 2, (a[1] + b[1]) / 2));
        last = dist;
        setDragged(true);
      }
    });
    const up = (e) => {
      ptrs.delete(e.pointerId);
      last = null;
      if (!ptrs.size) box.classList.remove('dragging');
    };
    root.addEventListener('pointerup', up);
    root.addEventListener('pointercancel', up);
    const level = el('span', { class: 'ns-zoom-level num', 'aria-live': 'polite' });
    const btn = (ic, label, fn) => el('button', { type: 'button', class: 'icon-button', title: label, 'aria-label': label, onclick: fn }, HD.icon(ic));
    box.append(el('div', { class: 'ns-zoom', role: 'group', 'aria-label': 'Zoom the map' },
      btn('plus', 'Zoom in', () => zoomAt(1.6, ...centre())),
      btn('minus', 'Zoom out', () => zoomAt(1 / 1.6, ...centre())),
      btn('rotate-ccw', 'Whole world', () => { v = { x: 0, y: 0, w: W.W, h: W.H }; apply(); }),
      level));
    box.focus = (lon, lat, k = 5) => {
      const [x, y] = W.project(lon, lat);
      v.w = W.W / k;
      v.h = v.w * (W.H / W.W);
      v.x = x - v.w / 2;
      v.y = y - v.h / 2;
      clamp();
      apply();
      // a ring where it is, for a moment
      const ring = svg('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: (6 / k ** 0.75).toFixed(2), class: 'ns-focus' });
      root.append(ring);
      setTimeout(() => ring.remove(), 4000);
    };
    box.focusCountry = (cc) => {
      const c = W.COUNTRIES.find((x) => x[0] === cc);
      if (!c) return;
      const [x, y] = c[3];
      const k = 3;
      v.w = W.W / k;
      v.h = v.w * (W.H / W.W);
      v.x = x - v.w / 2;
      v.y = y - v.h / 2;
      clamp();
      apply();
    };
    apply();
  }


  // the busiest countries; their names once the world (which has them) is loaded
  // Lines from where it came from to where you are (and from you to where it was going, for what
  // went out), a bright dash running along each, thicker for more; a pulse where you are
  function flowLines(W, s) {
    if (!s.home || !s.flows?.length) return [];
    const mid = new Map(W.COUNTRIES.map((c) => [c[0], c[3]]));
    const at = (p) => (p.lat !== null && p.lat !== undefined && p.lon !== null && p.lon !== undefined ? W.project(p.lon, p.lat) : mid.get(p.cc));
    const home = at(s.home);
    if (!home) return [];
    const max = Math.max(...s.flows.map((f) => f.n));
    const g = svg('g', { class: 'ns-flows', 'aria-hidden': 'true' });
    let i = 0;
    for (const f of s.flows) {
      const far = at(f);
      if (!far) continue;
      const [a, b] = f.dir === 'out' ? [home, far] : [far, home];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 6) continue; // from your own country: no line to draw
      // an arc bowing upwards, more for longer lines
      const bend = Math.min(0.35, 40 / len + 0.12);
      const cx = (a[0] + b[0]) / 2 + (dx > 0 ? dy : -dy) * bend;
      const cy = Math.max(4, (a[1] + b[1]) / 2 - Math.abs(dx) * bend); // kept inside the map
      const d = `M${a[0].toFixed(1)} ${a[1].toFixed(1)}Q${cx.toFixed(1)} ${cy.toFixed(1)} ${b[0].toFixed(1)} ${b[1].toFixed(1)}`;
      const w = (0.7 + 2.3 * Math.sqrt(f.n / max)).toFixed(2);
      const cls = `ns-flow ${f.dir}`;
      const base = svg('path', { d, class: `${cls} base`, 'stroke-width': w });
      const dash = svg('path', { d, class: `${cls} dash`, 'stroke-width': (w * 1.6).toFixed(2), pathLength: 1 });
      // each its own moment, so they don't all fly at once
      dash.style.animationDelay = `${((i * 0.61) % 2.8).toFixed(2)}s`;
      dash.style.animationDuration = `${(2.2 + Math.min(1.6, len / 400)).toFixed(2)}s`;
      g.append(base, dash, svg('circle', { cx: far[0].toFixed(1), cy: far[1].toFixed(1), r: (1.2 + Number(w) * 0.6).toFixed(1), class: `ns-end ${f.dir}` }));
      i++;
    }
    if (!i) return [];
    g.append(svg('circle', { cx: home[0].toFixed(1), cy: home[1].toFixed(1), r: 7, class: 'ns-home-pulse' }), svg('circle', { cx: home[0].toFixed(1), cy: home[1].toFixed(1), r: 3.2, class: 'ns-home' }));
    return [g];
  }

  const top = (s, k = 5) => {
    const list = el('ol', { class: 'ns-top' }, s.countries.slice(0, k).map((c) => el('li', null,
      el('span', { class: 'ns-cc', text: c.cc }), el('span', { class: 'ns-cname', 'data-cc': c.cc, text: name(c.cc) }), el('b', { class: 'num', text: fmt.n(c.n) }))));
    loadWorld().then(() => { for (const x of list.querySelectorAll('[data-cc]')) x.textContent = name(x.dataset.cc); }).catch(() => {});
    return list;
  };

  // inside threats: one of your machines that set off an IPS signature
  const insideCallout = (s) => (s.inside?.length ? el('div', { class: 'callout critical ns-inside' },
    el('b', null, HD.icon('octagon-alert'), `${s.inside.length === 1 ? 'A machine on your network' : `${new Set(s.inside.map((x) => x.client || x.src)).size} machines on your network`} set off the intrusion prevention`),
    el('span', { class: 'small', text: s.inside.slice(0, 3).map((x) => `${x.client || x.src}: ${x.sig || 'a signature'} (${fmt.ago(x.t)})`).join(' · ') })) : null);

  // Home: the totals, the map and the top countries
  function card(s) {
    return el('a', { class: 'ns-card', href: '/security', 'aria-label': `Network security: ${s.total} blocked in the last 24 hours` },
      el('div', { class: 'ns-facts' },
        el('div', { class: 'ns-big' }, el('span', { class: 'num', text: fmt.n(s.total) }), el('small', { text: 'blocked in 24 hours' })),
        el('div', { class: 'ns-split small' },
          el('span', null, el('b', { class: 'num', text: fmt.n(s.ips) }), ' by intrusion prevention'),
          el('span', null, el('b', { class: 'num', text: fmt.n(s.firewall) }), ' by firewall rules')),
        insideCallout(s),
        s.countries.length ? top(s, 4) : el('p', { class: 'small muted', text: s.total ? 'Where from is not known for these (the location database is off or not loaded yet).' : 'Nothing blocked yet. Waiting for the first events from UniFi.' })),
      map(s, { compact: true }));
  }

  // the wall: the map large, the count and the top countries beside it
  function wallPanel(box, s, p = { opts: {} }) {
    box.onclick = () => (location.href = '/security');
    if (!s) return box.replaceChildren(el('p', { class: 'small muted', text: 'Network security is off (Admin → Devices → Network security).' }));
    const o = p.opts || {};
    box.replaceChildren(...[
      p.title === '' ? null : el('div', { class: 'lbl' }, HD.icon('shield-check'), p.title || 'Blocked', el('span', { class: 'r', text: '24 hours' })),
      el('div', { class: 'ns-wall' },
        map(s, { compact: true }),
        el('div', { class: 'ns-wall-side' },
          el('div', { class: 'huge' }, fmt.n(s.total), el('small', { text: 'blocked' })),
          o.split !== false ? el('div', { class: 'small muted', text: `${fmt.n(s.ips)} IPS · ${fmt.n(s.firewall)} firewall` }) : null,
          // one of your own machines comes first, in place of the countries
          s.inside?.length ? el('div', { class: 'ns-wall-inside' }, HD.icon('octagon-alert'), el('span', { text: `${s.inside[0].client || s.inside[0].src}: ${s.inside[0].sig || 'IPS'}` })) : null,
          o.top !== false ? top(s, s.inside?.length ? 3 : 5) : null))].filter(Boolean));
  }

  // One address in a drawer: where it is, who owns it (the registry's record), its names, what
  // Lookout kept from it, and links to look it up further. mapBox: the page's map, to show it there
  const KIND = { ips: 'Intrusion prevention', firewall: 'Firewall rule' };
  async function ipDrawer(ip, mapBox = null) {
    const body = el('div', { class: 'ns-ip' }, el('p', { class: 'small muted', text: 'Looking it up…' }));
    HD.drawer(ip, body);
    let x;
    try {
      [x] = await Promise.all([HD.api('GET', `/api/security/ip/${encodeURIComponent(ip)}`), loadWorld().catch(() => null)]);
    } catch (e) {
      return body.replaceChildren(el('p', { class: 'msg error', text: e.message }));
    }
    const o = x.owner;
    const where = x.geo ? [x.geo.city, x.geo.cc ? name(x.geo.cc) : null].filter(Boolean).join(', ') : x.private ? 'Your own network' : null;
    const kv = (rows) => el('div', { class: 'kv' }, rows.filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => el('div', null, el('div', { class: 'k', text: k }), el('div', { class: 'v' }, v))));
    const list = (rows, label, value) => (rows.length ? el('ul', { class: 'ns-ip-list' }, rows.map((r) => el('li', null, el('span', { text: label(r) }), el('b', { class: 'num', text: fmt.n(value(r)) })))) : null);
    const link = (href, text) => el('a', { class: 'button', href, target: '_blank', rel: 'noopener noreferrer' }, HD.icon('external-link'), text);
    const e = encodeURIComponent(ip);
    body.replaceChildren(...[
      el('header', { class: 'd-head' },
        el('span', { class: 'tile-icon' }, HD.icon('globe')),
        el('div', { class: 't' }, el('h2', { class: 'num', text: ip }), el('p', { text: [o?.owner || o?.network, where].filter(Boolean).join(' · ') || 'Unknown' })),
        x.seen.out ? HD.status('Reached from inside', 'critical') : null),
      x.geo && mapBox?.focus && (x.geo.lat !== null || x.geo.cc) ? el('div', { class: 'detail-actions' }, el('button', { type: 'button', onclick: () => {
        document.querySelector('dialog.drawer')?.close();
        mapBox.scrollIntoView({ block: 'center', behavior: 'smooth' });
        if (x.geo.lat !== null && x.geo.lat !== undefined) mapBox.focus(x.geo.lon, x.geo.lat);
        else mapBox.focusCountry(x.geo.cc);
      } }, HD.icon('globe'), 'Show on the map')) : null,
      el('h3', { class: 'ns-ip-h', text: 'Who owns it' }),
      o ? kv([
        ['Owner', o.owner], ['Network', [o.network, o.handle && o.handle !== o.network ? `(${o.handle})` : null].filter(Boolean).join(' ')], ['Range', o.range],
        ['Country (registry)', o.country ? `${name(o.country)} (${o.country})` : null], ['Address', o.address], ['Report abuse to', o.abuse],
        ['Registered', o.registered ? o.registered.slice(0, 10) : null], ['Last changed', o.changed ? o.changed.slice(0, 10) : null],
        ['Notes', o.remarks?.length ? o.remarks.join(' · ') : null], ['From', o.registry],
      ]) : el('p', { class: 'small muted', text: x.private ? 'A private address: one of your own networks.' : x.ownerError || 'Not known.' }),
      kv([['Name (reverse DNS)', x.names.length ? x.names.join(', ') : 'None'], ['Located', where ? `${where}${x.geo?.lat !== null && x.geo?.lat !== undefined ? ` (${x.geo.lat.toFixed(2)}, ${x.geo.lon.toFixed(2)})` : ''}` : null]]),
      el('h3', { class: 'ns-ip-h', text: 'What Lookout has seen from it' }),
      x.seen.n ? kv([
        ['Events', `${fmt.n(x.seen.n)} (${fmt.n(x.seen.ips)} intrusion prevention, ${fmt.n(x.seen.firewall)} firewall)`],
        ['First', fmt.time(x.seen.first)], ['Last', fmt.time(x.seen.last)],
        ['Direction', x.seen.out ? `${fmt.n(x.seen.out)} going out to it from your network` : 'Only coming in'],
      ]) : el('p', { class: 'small muted', text: `Nothing kept (each event is kept for ${x.seen.keptDays} days).` }),
      x.signatures.length ? el('h4', { text: 'Signatures and rules' }) : null, list(x.signatures, (r) => r.sig, (r) => r.n),
      x.ports.length ? el('h4', { text: 'Ports' }) : null, list(x.ports, (r) => `${r.dport}${r.proto ? `/${r.proto.toLowerCase()}` : ''}`, (r) => r.n),
      x.targets.length ? el('h4', { text: 'Your machines involved' }) : null, list(x.targets, (r) => r.who, (r) => r.n),
      x.events.length ? el('h4', { text: 'The latest' }) : null,
      x.events.length ? el('ul', { class: 'ns-ip-events small' }, x.events.map((ev) => el('li', { class: ev.kind === 'ips' && ev.dir === 'out' ? 'critical' : '' },
        el('span', { class: 'num', text: fmt.time(ev.t) }), el('span', { text: [KIND[ev.kind], ev.dir === 'out' ? 'out' : 'in', ev.dport ? `port ${ev.dport}` : null, ev.sig].filter(Boolean).join(' · ') })))) : null,
      x.private ? null : el('h3', { class: 'ns-ip-h', text: 'Look it up further' }),
      x.private ? null : el('p', { class: 'small muted', text: 'These open other websites, which then see the address.' }),
      x.private ? null : el('div', { class: 'detail-actions wrap' },
        link(`https://www.abuseipdb.com/check/${e}`, 'AbuseIPDB'), link(`https://viz.greynoise.io/ip/${e}`, 'GreyNoise'),
        link(`https://www.shodan.io/host/${e}`, 'Shodan'), link(`https://www.virustotal.com/gui/ip-address/${e}`, 'VirusTotal'),
        link(`https://bgp.he.net/ip/${e}`, 'Hurricane Electric BGP')),
    ].filter(Boolean));
  }

  return { map, card, wallPanel, loadWorld, name, ipDrawer, RANGE_NAMES };
})();
