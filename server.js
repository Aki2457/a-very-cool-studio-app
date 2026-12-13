#!/usr/bin/env node
/*
 * Game API Bridge — real HTTPS API + auto-generated Docs page for your Roblox game.
 *
 * Zero dependencies. Node.js 18+.
 *
 *   BRIDGE_KEY=... API_KEY=... PORT=3000 node server.js
 *
 * How it works
 *   1. Your Roblox server script (ApiBridge.server.lua) DETECTS every API module
 *      in ServerScriptService/ApiModules and POSTs a manifest to /bridge/register.
 *   2. This server auto-builds a Docs page at  /  from that manifest.
 *   3. Anyone calls  POST /api/<ApiName>/<MethodName>  with the API key.
 *      The call is queued; the game polls /bridge/poll, runs the handler
 *      in-game, POSTs the result to /bridge/result, and the caller gets it back.
 *      (Roblox servers cannot receive inbound HTTP, so polling is the bridge.)
 *
 * Deploy anywhere that gives you HTTPS (Render, Railway, Fly.io, a VPS behind
 * Caddy/Nginx...). Roblox HttpService requires https:// URLs in live games.
 */
'use strict';

const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const BRIDGE_KEY = process.env.BRIDGE_KEY || ''; // game <-> this server
const API_KEY = process.env.API_KEY || '';       // callers -> this server
const CALL_TIMEOUT_MS = Number(process.env.CALL_TIMEOUT_MS || 25000);
const GAME_ONLINE_MS = 15000; // game counts as online if seen within this window

if (!BRIDGE_KEY || !API_KEY) {
  console.warn('[warn] BRIDGE_KEY / API_KEY not set — running in DEV mode, auth disabled.');
  console.warn('       Set both before deploying publicly!');
}

// ---------------------------------------------------------------- state
const games = new Map();   // jobId -> { gameName, placeId, apis, lastSeen }
const queue = [];          // pending calls waiting for a game to poll
const pending = new Map(); // callId -> { resolve, timer, api, method }

function latestGame() {
  let best = null;
  for (const g of games.values()) if (!best || g.lastSeen > best.lastSeen) best = g;
  return best;
}
function gameOnline() {
  const g = latestGame();
  return !!g && Date.now() - g.lastSeen < GAME_ONLINE_MS;
}
function findMethod(apiName, methodName) {
  const g = latestGame();
  if (!g) return null;
  const api = (g.apis || []).find(a => a.name === apiName);
  if (!api) return null;
  const method = (api.methods || []).find(m => m.name === methodName);
  return method ? { api, method } : null;
}

// ---------------------------------------------------------------- helpers
// CORS: lets a browser page on another origin (e.g. a Muse Space control
// panel) read /docs.json + /health and call /api/... with the API key.
// Auth is still the X-Api-Key / X-Bridge-Key header — CORS is not auth.
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Api-Key, X-Bridge-Key, Authorization',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 1_000_000) { reject(new Error('body too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('invalid JSON body')); }
    });
    req.on('error', reject);
  });
}
function keyOk(req, expected, header) {
  if (!expected) return true; // dev mode
  const given = req.headers[header] ||
    (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!given || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
const esc = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------------------------------------------------------------- docs page
function docsPage(origin) {
  const g = latestGame();
  const online = gameOnline();
  const apis = g ? (g.apis || []) : [];

  const apiSections = apis.map(api => {
    const methods = (api.methods || []).map(m => {
      const params = (m.params || []).map(p => `
          <tr><td><code>${esc(p.name)}</code></td><td>${esc(p.type || 'any')}</td>
          <td>${p.required ? 'required' : 'optional'}</td><td>${esc(p.description || '')}</td></tr>`).join('');
      const exampleArgs = {};
      for (const p of m.params || []) {
        exampleArgs[p.name] = p.type === 'number' ? 100 : p.type === 'boolean' ? true : 'example';
      }
      const curl = `curl -X POST ${origin}/api/${api.name}/${m.name} \\
  -H "X-Api-Key: YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '${JSON.stringify({ args: exampleArgs })}'`;
      const luau = `-- From another Roblox server script, calling this API over real HTTPS:
local HttpService = game:GetService("HttpService")
local res = HttpService:RequestAsync({
\tUrl = "${origin}/api/${api.name}/${m.name}",
\tMethod = "POST",
\tHeaders = { ["X-Api-Key"] = "YOUR_API_KEY", ["Content-Type"] = "application/json" },
\tBody = HttpService:JSONEncode({ args = ${JSON.stringify(exampleArgs)} }),
})
print(res.StatusCode, res.Body)`;
      return `
      <section class="method" id="${esc(api.name)}-${esc(m.name)}">
        <h3><span class="verb">POST</span> <code>/api/${esc(api.name)}/${esc(m.name)}</code></h3>
        <p>${esc(m.description || '')}</p>
        ${params ? `<table><thead><tr><th>Param</th><th>Type</th><th></th><th>Description</th></tr></thead><tbody>${params}</tbody></table>` : '<p class="muted">No parameters.</p>'}
        ${m.returns ? `<p><strong>Returns:</strong> ${esc(m.returns)}</p>` : ''}
        <h4>Call it with curl</h4><pre>${esc(curl)}</pre>
        <h4>Call it from Luau</h4><pre>${esc(luau)}</pre>
        <h4>Try it</h4>
        <textarea id="args-${esc(api.name)}-${esc(m.name)}" rows="3">${esc(JSON.stringify(exampleArgs, null, 2))}</textarea>
        <button onclick="tryIt('${esc(api.name)}','${esc(m.name)}')">Send request</button>
        <pre id="out-${esc(api.name)}-${esc(m.name)}" class="out"></pre>
      </section>`;
    }).join('');

    return `
    <section class="api">
      <h2>${esc(api.name)}</h2>
      <p>${esc(api.description || '')}</p>
      ${methods || '<p class="muted">No methods detected.</p>'}
    </section>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(g ? g.gameName : 'Game')} API Docs</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;line-height:1.55;color:#1a1a2e;background:#fafafa}
  code{background:#ececf4;padding:.1em .35em;border-radius:4px}
  pre{background:#16162a;color:#e8e8f5;padding:1rem;border-radius:8px;overflow-x:auto;font-size:.85em}
  pre.out:empty{display:none}
  table{border-collapse:collapse;width:100%;margin:.5rem 0}
  th,td{border:1px solid #d5d5e5;padding:.4rem .6rem;text-align:left;font-size:.92em}
  .verb{background:#2e9e5b;color:#fff;padding:.15em .5em;border-radius:4px;font-size:.8em;font-weight:700}
  .api{background:#fff;border:1px solid #e2e2ef;border-radius:12px;padding:1rem 1.4rem;margin:1.2rem 0}
  .method{border-top:1px solid #eee;padding-top:.6rem;margin-top:1rem}
  .muted{color:#777}.online{color:#2e9e5b;font-weight:700}.offline{color:#c0392b;font-weight:700}
  textarea{width:100%;font-family:monospace;border:1px solid #ccc;border-radius:8px;padding:.6rem;box-sizing:border-box}
  button{background:#3b5bdb;color:#fff;border:0;padding:.55rem 1.1rem;border-radius:8px;cursor:pointer;margin:.5rem 0}
  input{padding:.5rem;border:1px solid #ccc;border-radius:8px;width:min(420px,90%)}
</style></head><body>
<h1>${esc(g ? g.gameName : 'Your Game')} — API Docs</h1>
<p class="muted">Auto-generated from the APIs detected in your game. Add an API module in-game,
restart the server, and it appears here by itself.</p>
<p>Game status: ${online
    ? `<span class="online">● online</span> (place ${esc(g.placeId || '?')}, job ${esc(String(g.jobId || '').slice(0, 8))}…)`
    : '<span class="offline">● offline</span> — start your game server (or Studio play session with HTTP requests allowed) and this page fills in.'}</p>

<h2>How to call the APIs</h2>
<ol>
  <li>Every call is <code>POST ${esc(origin)}/api/&lt;ApiName&gt;/&lt;MethodName&gt;</code></li>
  <li>Send your key in the <code>X-Api-Key</code> header (or <code>Authorization: Bearer …</code>).</li>
  <li>Send parameters as JSON: <code>{"args": {"paramName": value}}</code></li>
  <li>You get back <code>{"ok": true, "result": …}</code>, or <code>{"ok": false, "error": "…"}</code>
      with 401 (bad key), 404 (unknown API/method), 503 (game offline) or 504 (game didn't answer in time).</li>
</ol>
<p><label>API key for “Try it” (kept only in this page):<br>
<input id="apikey" type="password" placeholder="YOUR_API_KEY"></label></p>

<h2>Detected APIs (${apis.length})</h2>
${apis.length ? apiSections : '<p class="muted">None detected yet. Put ModuleScripts in <code>ServerScriptService/ApiModules</code> (see the example APIs) and make sure <code>ApiBridge.server.lua</code> is running with HTTP requests allowed in Game Settings → Security.</p>'}

<p class="muted">Machine-readable version: <a href="/docs.json">/docs.json</a> · Health: <a href="/health">/health</a></p>
<script>
async function tryIt(api, method) {
  const out = document.getElementById('out-' + api + '-' + method);
  let args;
  try { args = JSON.parse(document.getElementById('args-' + api + '-' + method).value || '{}'); }
  catch (e) { out.textContent = 'Args are not valid JSON: ' + e.message; return; }
  out.textContent = 'Calling the game…';
  try {
    const res = await fetch('/api/' + api + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': document.getElementById('apikey').value },
      body: JSON.stringify({ args }),
    });
    out.textContent = res.status + ' ' + JSON.stringify(await res.json(), null, 2);
  } catch (e) { out.textContent = 'Request failed: ' + e.message; }
}
</script>
</body></html>`;
}

function docsJson(origin) {
  const g = latestGame();
  return {
    game: g ? { name: g.gameName, placeId: g.placeId, online: gameOnline(), lastSeen: new Date(g.lastSeen).toISOString() } : null,
    baseUrl: origin,
    auth: 'Send X-Api-Key header (or Authorization: Bearer <key>)',
    callFormat: 'POST /api/<ApiName>/<MethodName>  body: {"args": {...}}  ->  {"ok": true, "result": ...}',
    apis: g ? g.apis : [],
  };
}

// ---------------------------------------------------------------- server
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const origin = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || 'localhost:' + PORT}`;
  const path = url.pathname;

  try {
    // ---- CORS preflight (browser control panels / Spaces) ----
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      return res.end();
    }

    // ---- docs + health (public) ----
    if (req.method === 'GET' && (path === '/' || path === '/docs')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...CORS_HEADERS });
      return res.end(docsPage(origin));
    }
    if (req.method === 'GET' && (path === '/docs.json' || path === '/openapi.json')) {
      return sendJson(res, 200, docsJson(origin));
    }
    if (req.method === 'GET' && path === '/health') {
      const g = latestGame();
      return sendJson(res, 200, {
        ok: true, gameOnline: gameOnline(),
        game: g ? g.gameName : null,
        detectedApis: g ? (g.apis || []).map(a => a.name) : [],
        queuedCalls: queue.length,
      });
    }

    // ---- game bridge (BRIDGE_KEY) ----
    if (path.startsWith('/bridge/')) {
      if (!keyOk(req, BRIDGE_KEY, 'x-bridge-key')) {
        return sendJson(res, 401, { ok: false, error: 'bad or missing X-Bridge-Key' });
      }
      if (req.method === 'POST' && path === '/bridge/register') {
        const body = await readBody(req);
        const jobId = String(body.jobId || 'studio');
        games.set(jobId, {
          jobId, gameName: body.gameName || 'Roblox Game',
          placeId: body.placeId, apis: Array.isArray(body.apis) ? body.apis : [],
          lastSeen: Date.now(),
        });
        console.log(`[register] ${body.gameName} job=${jobId.slice(0, 8)} apis=${(body.apis || []).map(a => a.name).join(', ') || '(none)'}`);
        return sendJson(res, 200, { ok: true, detectedApis: (body.apis || []).length, docs: origin + '/' });
      }
      if (req.method === 'GET' && path === '/bridge/poll') {
        const jobId = url.searchParams.get('jobId') || 'studio';
        const g = games.get(jobId) || latestGame();
        if (g) g.lastSeen = Date.now();
        const calls = queue.splice(0, queue.length);
        return sendJson(res, 200, { ok: true, calls });
      }
      if (req.method === 'POST' && path === '/bridge/result') {
        const body = await readBody(req);
        const p = pending.get(body.id);
        if (p) {
          pending.delete(body.id);
          clearTimeout(p.timer);
          p.resolve(body);
        }
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 404, { ok: false, error: 'unknown bridge endpoint' });
    }

    // ---- public API calls (API_KEY) ----
    const m = path.match(/^\/api\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/);
    if (m && (req.method === 'POST' || req.method === 'GET')) {
      if (!keyOk(req, API_KEY, 'x-api-key')) {
        return sendJson(res, 401, { ok: false, error: 'bad or missing X-Api-Key' });
      }
      const [, apiName, methodName] = m;
      if (!gameOnline()) {
        return sendJson(res, 503, { ok: false, error: 'game server is offline (no poll in the last 15s)' });
      }
      if (!findMethod(apiName, methodName)) {
        const g = latestGame();
        return sendJson(res, 404, {
          ok: false, error: `unknown API/method: ${apiName}/${methodName}`,
          detectedApis: (g.apis || []).map(a => ({
            name: a.name, methods: (a.methods || []).map(x => x.name),
          })),
        });
      }
      let args = {};
      if (req.method === 'POST') {
        const body = await readBody(req);
        args = body.args ?? body; // accept {"args":{...}} or the args object directly
      } else {
        args = Object.fromEntries(url.searchParams);
      }
      const id = crypto.randomUUID();
      const result = await new Promise(resolve => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ ok: false, error: 'game did not answer in time', timeout: true });
        }, CALL_TIMEOUT_MS);
        pending.set(id, { resolve, timer, api: apiName, method: methodName });
        queue.push({ id, api: apiName, method: methodName, args });
      });
      if (result.timeout) return sendJson(res, 504, { ok: false, error: result.error });
      return sendJson(res, result.ok ? 200 : 500,
        result.ok ? { ok: true, result: result.result ?? null }
                  : { ok: false, error: result.error || 'in-game handler error' });
    }

    return sendJson(res, 404, { ok: false, error: 'not found — see the docs at /' });
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: String(err.message || err) });
  }
});

server.listen(PORT, () => {
  console.log(`Game API Bridge listening on http://localhost:${PORT}`);
  console.log(`Docs page:  http://localhost:${PORT}/`);
  console.log('Waiting for your game to register its APIs…');
});
