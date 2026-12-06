// Builds public/js/worldmap.js: every country of Natural Earth 1:110m (via world-atlas) as an SVG
// path in the Equal Earth projection, cut at the antimeridian (d3-geo), with its ISO 3166 alpha-2
// code and a short English name. Lookout has no npm dependencies, so run it from a temporary folder
// that has the packages:
//   cd /tmp/w && npm i world-atlas@2 i18n-iso-countries@7 d3-geo@3 topojson-client@3
//   node <repo>/tools/build-worldmap.js <repo>/public/js/worldmap.js
const fs = require('fs');
const path = require('path');
const nm = (p) => path.resolve('node_modules', p); // from the folder it is run in

(async () => {
  const { geoEqualEarth, geoPath } = await import(nm('d3-geo/dist/d3-geo.min.mjs'));
  const { feature } = require(nm('topojson-client'));
  const topo = require(nm('world-atlas/countries-110m.json'));
  const codes = require(nm('i18n-iso-countries/codes.json')); // [alpha2, alpha3, numeric]
  const en = require(nm('i18n-iso-countries/langs/en.json')).countries;
  const byNum = new Map(codes.map(([a2, , num]) => [String(num).padStart(3, '0'), a2]));

  // the same projection as WORLD.project below: one scale, the map W wide
  const proj = geoEqualEarth();
  const raw = proj.scale(1).translate([0, 0]);
  const [xmax] = raw([180, 0]);
  const ymax = -raw([0, 90])[1];
  const W = 1000;
  const k = W / (2 * xmax);
  const H = Math.round(2 * ymax * k);
  proj.scale(k).translate([W / 2, H / 2]).precision(0.2);
  const draw = geoPath(proj).digits(1);

  // short names people use ("Russia", not "Russian Federation")
  const OWN = { LA: 'Laos', SY: 'Syria', MD: 'Moldova', FM: 'Micronesia', VA: 'Vatican City', BN: 'Brunei', CI: "Côte d'Ivoire", CD: 'DR Congo', CG: 'Congo', CZ: 'Czechia', KR: 'South Korea', MK: 'North Macedonia', BO: 'Bolivia', VE: 'Venezuela', TW: 'Taiwan', IR: 'Iran', TZ: 'Tanzania', PS: 'Palestine', GB: 'United Kingdom', US: 'United States', RU: 'Russia', CN: 'China' };
  const nameOf = (cc) => {
    if (OWN[cc]) return OWN[cc];
    const v = en[cc];
    if (!Array.isArray(v)) return v;
    return /( of |Federation|,|Republic|\()/.test(v[0]) && v[1] ? v[1] : v[0];
  };

  const out = [];
  for (const f of feature(topo, topo.objects.countries).features) {
    const cc = byNum.get(String(f.id)) || ({ Kosovo: 'XK', Somaliland: 'SO', 'N. Cyprus': 'CY' })[f.properties?.name] || null;
    const d = draw(f);
    if (!d) continue;
    // where a line to or from the country starts: the middle of its largest part (Alaska and the
    // islands don't pull the United States' into the sea)
    const parts = f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates.map((c) => ({ type: 'Polygon', coordinates: c })) : [f.geometry];
    const big = parts.reduce((a, b) => (draw.area(b) > draw.area(a) ? b : a));
    const [cx, cy] = draw.centroid(big).map((v) => Math.round(v * 10) / 10);
    out.push([cc || '', (cc && nameOf(cc)) || f.properties?.name || '', d.replace(/(\d)\.0(?=\D)/g, '$1'), [cx, cy]]);
  }
  const names = Object.fromEntries(codes.map(([a2]) => [a2, nameOf(a2)]).filter(([, n]) => n));
  const js = `'use strict';
// The world for the Security map: every country of Natural Earth 1:110m (public domain), from
// world-atlas (ISC, Mike Bostock) as SVG paths in the Equal Earth projection, with ISO 3166 codes
// and English names (i18n-iso-countries, MIT). Built once by tools/build-worldmap.js; nothing is
// fetched to draw it. project(lon, lat) gives the same projection for points (cities); each
// country has the middle of its largest part, where lines to and from it start.
const WORLD = (() => {
  const W = ${W};
  const H = ${H};
  const A1 = 1.340264, A2 = -0.081106, A3 = 0.000893, A4 = 0.003796, M = Math.sqrt(3) / 2;
  const raw = (lon, lat) => {
    const l = (lon * Math.PI) / 180, t = Math.asin(M * Math.sin((lat * Math.PI) / 180)), t2 = t * t, t6 = t2 * t2 * t2;
    return [(l * Math.cos(t)) / (M * (A1 + 3 * A2 * t2 + t6 * (7 * A3 + 9 * A4 * t2))), t * (A1 + A2 * t2 + t6 * (A3 + A4 * t2))];
  };
  const K = ${k};
  const project = (lon, lat) => {
    const [x, y] = raw(lon, lat);
    return [W / 2 + x * K, H / 2 - y * K];
  };
  const NAMES = ${JSON.stringify(names)};
  const COUNTRIES = ${JSON.stringify(out)};
  return { W, H, project, NAMES, COUNTRIES };
})();
`;
  fs.writeFileSync(process.argv[2], js);
  console.log('countries', out.length, 'no code', out.filter((x) => !x[0]).map((x) => x[1]).join(', '), 'bytes', js.length, 'H', H);
})();
