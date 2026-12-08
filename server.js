// SOS Police Alert server - zero dependencies. Run: node server.js
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 3000;
const KEY = process.env.POLICE_KEY || 'police123';          // CHANGE THIS before real use
const PUB = path.join(__dirname, 'public');
const DB = path.join(__dirname, 'alerts.json');
const stations = JSON.parse(fs.readFileSync(path.join(__dirname, 'stations.json'), 'utf8'));
let alerts = []; try { alerts = JSON.parse(fs.readFileSync(DB, 'utf8')); } catch (e) {}
let t; const save = () => { clearTimeout(t); t = setTimeout(() => fs.writeFile(DB, JSON.stringify(alerts), () => {}), 400); };
let devices = []; try { devices = JSON.parse(fs.readFileSync(path.join(__dirname, 'devices.json'), 'utf8')); } catch (e) {}
const dstate = new Map();   // device id -> { lastSeen, battery, loc }
const devPublic = d => Object.assign({ id: d.id, name: d.name, phone: d.phone }, dstate.get(d.id) || {});
const clients = new Set();
const push = (ev, d) => { const m = `event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`; for (const c of clients) c.write(m); };
const rad = x => x * Math.PI / 180;
const km = (a, b, c, d) => { const h = Math.sin(rad(c - a) / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(rad(d - b) / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
const nearest = (lat, lng) => stations.map(s => ({ s, d: km(lat, lng, s.lat, s.lng) })).sort((x, y) => x.d - y.d)[0];
const hits = new Map();
const limited = ip => { const n = Date.now(), a = (hits.get(ip) || []).filter(x => n - x < 60000); a.push(n); hits.set(ip, a); return a.length > 240; };
const ok = (req, url) => (req.headers['x-key'] || url.searchParams.get('key')) === KEY;
const json = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
const num = (v, lo, hi) => typeof v === 'number' && isFinite(v) && v >= lo && v <= hi;
const str = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').slice(0, n) : '';

function upsert(b) {
  if (!b || typeof b.id !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(b.id)) return null;
  let a = alerts.find(x => x.id === b.id);
  if (!a) { a = { id: b.id, name: '', phone: '', status: 'active', created: Date.now(), last: null, trail: [], station: null, distKm: null }; alerts.push(a); }
  if (b.name !== undefined) a.name = str(b.name, 60);
  if (b.phone !== undefined) a.phone = str(b.phone, 20);
  const l = b.loc;
  if (l && num(l.lat, -90, 90) && num(l.lng, -180, 180)) {
    a.last = { lat: l.lat, lng: l.lng, acc: num(l.acc, 0, 1e6) ? Math.round(l.acc) : null, ts: l.stale && num(l.ts, 0, Date.now()) ? l.ts : Date.now() };
    if (l.stale) a.last.stale = true;
    a.trail.push(a.last); if (a.trail.length > 300) a.trail.shift();
    const n = nearest(l.lat, l.lng); a.station = n.s.name; a.distKm = Math.round(n.d * 10) / 10;
  }
  if (b.source !== undefined) a.source = str(b.source, 20);
  if (b.deviceId !== undefined) a.deviceId = str(b.deviceId, 40);
  if (num(b.battery, 0, 100)) a.battery = Math.round(b.battery);
  if (b.ended === true && a.status === 'active') a.status = 'stopped by user';
  a.updated = Date.now(); save(); push('alert', a); return a;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x'), ip = req.socket.remoteAddress;
  if (limited(ip)) return json(res, 429, { error: 'slow down' });
  if (req.method === 'POST' && url.pathname === '/api/alert') {
    let body = ''; req.on('data', d => { body += d; if (body.length > 10000) req.destroy(); });
    req.on('end', () => { let b; try { b = JSON.parse(body); } catch (e) { return json(res, 400, { error: 'bad json' }); }
      const a = upsert(b); a ? json(res, 200, { ok: true, id: a.id, station: a.station }) : json(res, 400, { error: 'bad request' }); });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/device/alert') {
    let body = ''; req.on('data', d => { body += d; if (body.length > 4000) req.destroy(); });
    req.on('end', () => { let b; try { b = JSON.parse(body); } catch (e) { return json(res, 400, { error: 'bad json' }); }
      const d = devices.find(x => b && x.id === b.id && x.key === b.key);
      if (!d) return json(res, 401, { error: 'unknown device or wrong key' });
      const st = dstate.get(d.id) || {}; st.lastSeen = Date.now();
      if (num(b.battery, 0, 100)) st.battery = Math.round(b.battery);
      const hasLoc = num(b.lat, -90, 90) && num(b.lng, -180, 180);
      if (hasLoc) st.loc = { lat: b.lat, lng: b.lng, acc: num(b.acc, 0, 1e6) ? Math.round(b.acc) : null, ts: Date.now() };
      dstate.set(d.id, st); push('device', devPublic(d));
      const type = b.type || 'alert';
      if (type === 'heartbeat') return json(res, 200, { ok: true });
      let a = alerts.find(x => x.deviceId === d.id && x.status === 'active');
      if (!a && type !== 'alert') return json(res, 200, { ok: true, stop: true, status: 'resolved' });   // police resolved it: device may stop
      const id = a ? a.id : 'dev-' + d.id.replace(/[^A-Za-z0-9]/g, '') + '-' + Date.now().toString(36);
      let loc = hasLoc ? { lat: b.lat, lng: b.lng, acc: b.acc } : null;
      if (!loc && st.loc && Date.now() - st.loc.ts < 30 * 60000) loc = { lat: st.loc.lat, lng: st.loc.lng, acc: st.loc.acc, stale: true, ts: st.loc.ts };   // no GPS lock: use last known
      const r = upsert({ id, name: d.name, phone: d.phone, loc, source: 'band', deviceId: d.id, battery: st.battery, ended: type === 'cancel' });
      json(res, 200, { ok: true, id: r.id, status: r.status, stop: r.status !== 'active' }); });
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    if (!ok(req, url)) return json(res, 401, { error: 'unauthorized' });
    if (req.method === 'GET' && url.pathname === '/api/alerts') return json(res, 200, alerts.slice(-200));
    if (req.method === 'GET' && url.pathname === '/api/devices') return json(res, 200, devices.map(devPublic));
    if (req.method === 'GET' && url.pathname === '/api/stations') return json(res, 200, stations);
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n'); clients.add(res);
      const hb = setInterval(() => res.write(': hb\n\n'), 15000);
      req.on('close', () => { clearInterval(hb); clients.delete(res); }); return;
    }
    const m = url.pathname.match(/^\/api\/alert\/([A-Za-z0-9-]+)\/resolve$/);
    if (req.method === 'POST' && m) { const a = alerts.find(x => x.id === m[1]); if (!a) return json(res, 404, { error: 'not found' });
      a.status = 'resolved'; a.updated = Date.now(); save(); push('alert', a); return json(res, 200, { ok: true }); }
    return json(res, 404, { error: 'not found' });
  }
  let p = decodeURIComponent(url.pathname); if (p === '/') p = '/index.html'; if (p === '/police') p = '/police.html';
  const f = path.join(PUB, path.normalize(p));
  if (!f.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (e, d) => { if (e) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(d); });
}).listen(PORT, () => console.log(`SOS site: http://localhost:${PORT}   Police dashboard: http://localhost:${PORT}/police  (key: ${KEY})`));
