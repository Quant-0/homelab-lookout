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
  // city as well. Hover or tap a country for its count. opts: { compact, onCountry }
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
          const dot = svg('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: (1.6 + 5 * Math.sqrt(c.n / cmax)).toFixed(1), class: 'ns-city', 'data-city': `${c.city}|${c.cc}|${c.n}` });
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
      if (opts.onCountry) root.addEventListener('click', (e) => e.target.dataset?.cc && counts.get(e.target.dataset.cc) && opts.onCountry(e.target.dataset.cc));
      box.replaceChildren(root, tip);
    }).catch((e) => box.replaceChildren(el('p', { class: 'small muted', text: e.message })));
    return box;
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

  return { map, card, wallPanel, loadWorld, name, RANGE_NAMES };
})();
