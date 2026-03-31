#!/usr/bin/env node
/**
 * Familiar — REST API + Dashboard Server
 *
 * Serves dashboard at / and REST API at /api/*
 * Protected by session-based auth (login page)
 *
 * Port: 18790
 * Auth: admin / (password set via FAMILIAR_PASSWORD env or defaults to 'familiar')
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
  createUser, loadUser, saveUser, listUsers,
  userDir, addToQueue, getPendingItems, getQueue,
  saveQueue, getUserStats
} = require('./user-manager');
const { getApprovalQueue, approveItem } = require('./posting-engine');
const { createTool, listTools, removeTool } = require('./tool-creator');

const PORT = process.env.FAMILIAR_PORT || 18790;
const ADMIN_USER = process.env.FAMILIAR_USER || 'admin';
const ADMIN_PASS = process.env.FAMILIAR_PASSWORD || 'familiar';

// In-memory session store: token -> { createdAt }
const sessions = new Map();

function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

function isAuthenticated(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/familiar_session=([a-f0-9]+)/);
  if (!match) return false;
  const session = sessions.get(match[1]);
  if (!session) return false;
  // Sessions expire after 7 days
  if (Date.now() - session.createdAt > 7 * 24 * 60 * 60 * 1000) {
    sessions.delete(match[1]);
    return false;
  }
  return true;
}

function json(res, data, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  });
  res.end(JSON.stringify(data, null, 2));
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try { resolve(JSON.parse(body)); }
      catch {
        // Try form-encoded
        try {
          const params = new URLSearchParams(body);
          resolve(Object.fromEntries(params.entries()));
        } catch { resolve({}); }
      }
    });
  });
}

const LOGIN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Familiar — Login</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: #0a0a0f;
      color: #e2e8f0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .card {
      background: #12121a;
      border: 1px solid #1e1e2e;
      border-radius: 16px;
      padding: 40px;
      width: 100%;
      max-width: 380px;
    }
    .logo {
      font-size: 28px;
      font-weight: 800;
      background: linear-gradient(135deg, #7c3aed, #2563eb);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      text-align: center;
      margin-bottom: 8px;
    }
    .tagline {
      text-align: center;
      color: #64748b;
      font-size: 13px;
      margin-bottom: 32px;
    }
    label {
      display: block;
      font-size: 13px;
      color: #94a3b8;
      margin-bottom: 6px;
      font-weight: 500;
    }
    input {
      width: 100%;
      background: #0a0a0f;
      border: 1px solid #1e1e2e;
      border-radius: 8px;
      padding: 10px 14px;
      color: #e2e8f0;
      font-size: 14px;
      margin-bottom: 16px;
      outline: none;
      transition: border-color 0.15s;
    }
    input:focus { border-color: #7c3aed; }
    button {
      width: 100%;
      background: linear-gradient(135deg, #7c3aed, #2563eb);
      color: white;
      border: none;
      border-radius: 8px;
      padding: 11px;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
      margin-top: 4px;
      transition: opacity 0.15s;
    }
    button:hover { opacity: 0.9; }
    .error {
      background: #450a0a;
      border: 1px solid #ef4444;
      color: #fca5a5;
      border-radius: 8px;
      padding: 10px 14px;
      font-size: 13px;
      margin-bottom: 16px;
    }
    .bolt { font-size: 36px; text-align: center; display: block; margin-bottom: 4px; }
  </style>
</head>
<body>
  <div class="card">
    <span class="bolt">⚡</span>
    <div class="logo">Familiar</div>
    <div class="tagline">Your AI Social Presence</div>
    {{ERROR}}
    <form method="POST" action="/login">
      <label>Username</label>
      <input type="text" name="username" autofocus autocomplete="username" />
      <label>Password</label>
      <div style="position:relative;">
        <input type="password" name="password" id="pw" autocomplete="current-password" style="padding-right:42px;" />
        <button type="button" onclick="togglePw()" id="eye-btn" style="position:absolute;right:10px;top:50%;transform:translateY(-50%);background:none;border:none;cursor:pointer;color:#64748b;font-size:16px;padding:0;width:auto;">👁</button>
      </div>
      <button type="submit">Sign In</button>
    </form>
    <script>
      function togglePw() {
        const pw = document.getElementById('pw');
        const btn = document.getElementById('eye-btn');
        if (pw.type === 'password') {
          pw.type = 'text';
          btn.style.color = '#7c3aed';
        } else {
          pw.type = 'password';
          btn.style.color = '#64748b';
        }
      }
    </script>
  </div>
</body>
</html>`;

const dashboardHtml = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(200, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    });
    res.end();
    return;
  }

  // Login page (GET)
  if (url === '/login' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(LOGIN_HTML.replace('{{ERROR}}', ''));
    return;
  }

  // Login form (POST)
  if (url === '/login' && req.method === 'POST') {
    const body = await readBody(req);
    if (body.username === ADMIN_USER && body.password === ADMIN_PASS) {
      const token = generateToken();
      sessions.set(token, { createdAt: Date.now() });
      res.writeHead(302, {
        'Location': '/',
        'Set-Cookie': `familiar_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800`,
      });
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(LOGIN_HTML.replace('{{ERROR}}', '<div class="error">Invalid username or password.</div>'));
    }
    return;
  }

  // Logout
  if (url === '/logout') {
    const cookie = req.headers.cookie || '';
    const match = cookie.match(/familiar_session=([a-f0-9]+)/);
    if (match) sessions.delete(match[1]);
    res.writeHead(302, {
      'Location': '/login',
      'Set-Cookie': 'familiar_session=; Path=/; Max-Age=0',
    });
    res.end();
    return;
  }

  // Auth gate — redirect to login if not authenticated
  if (!isAuthenticated(req)) {
    res.writeHead(302, { 'Location': '/login' });
    res.end();
    return;
  }

  // Serve dashboard at /
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(dashboardHtml);
    return;
  }

  // === API Routes ===
  const parts = url.replace(/^\/api/, '').split('/').filter(Boolean);
  const apiUrl = '/' + parts.join('/');

  try {
    // GET /api/users
    if (req.method === 'GET' && apiUrl === '/users') {
      return json(res, listUsers().map(u => ({
        id: u.id,
        name: u.profile.name,
        handle: u.xApi.myHandle,
        active: u.status.active,
        mode: u.settings.autoMode ? 'auto' : 'approval',
        stats: getUserStats(u.id),
      })));
    }

    // POST /api/users
    if (req.method === 'POST' && apiUrl === '/users') {
      const body = await readBody(req);
      const user = createUser(body);
      return json(res, user, 201);
    }

    // /api/users/:id/*
    if (parts[0] === 'users' && parts[1]) {
      const userId = parts[1];
      const user = loadUser(userId);
      if (!user) return json(res, { error: 'User not found' }, 404);

      if (req.method === 'GET' && parts.length === 2) {
        return json(res, user);
      }

      if (req.method === 'PUT' && parts.length === 2) {
        const body = await readBody(req);
        const updated = { ...user, ...body };
        saveUser(updated);
        return json(res, updated);
      }

      if (req.method === 'GET' && parts[2] === 'stats') {
        return json(res, getUserStats(userId));
      }

      if (req.method === 'GET' && parts[2] === 'queue' && parts[3]) {
        return json(res, getQueue(userId, parts[3]));
      }

      if (req.method === 'POST' && parts[2] === 'queue' && parts[3]) {
        const body = await readBody(req);
        const item = addToQueue(userId, parts[3], body);
        return json(res, item, 201);
      }

      if (req.method === 'GET' && parts[2] === 'approval') {
        return json(res, getApprovalQueue(userId));
      }

      if (req.method === 'POST' && parts[2] === 'approval' && parts[4] === 'approve') {
        const ok = approveItem(userId, parts[3]);
        return json(res, { ok });
      }

      if (req.method === 'POST' && parts[2] === 'approval' && parts[4] === 'reject') {
        const p = path.join(userDir(userId), 'state/approval-queue.json');
        let queue = [];
        try { queue = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
        queue = queue.filter(i => i.id !== parts[3]);
        fs.writeFileSync(p, JSON.stringify(queue, null, 2));
        return json(res, { ok: true });
      }

      if (req.method === 'GET' && parts[2] === 'logs' && parts[3]) {
        const logMap = {
          tweets: 'logs/tweet-log.json',
          memes: 'logs/meme-log.json',
          replies: 'logs/reply-log.json',
        };
        const logFile = logMap[parts[3]];
        if (!logFile) return json(res, { error: 'Unknown log type' }, 400);
        try {
          const data = JSON.parse(fs.readFileSync(path.join(userDir(userId), logFile), 'utf8'));
          return json(res, data);
        } catch {
          return json(res, { error: 'Log not found' }, 404);
        }
      }
    }

    // === Tool Routes ===

    // GET /api/tools — list all custom tools
    if (req.method === 'GET' && apiUrl === '/tools') {
      const tools = listTools();
      return json(res, tools);
    }

    // POST /api/tools — create a new tool
    if (req.method === 'POST' && apiUrl === '/tools') {
      const body = await readBody(req);
      const { name, description, code } = body;
      if (!name || !description || !code) return json(res, { error: 'name, description, code required' }, 400);
      const tool = createTool(name, description, code);
      return json(res, { ok: true, name: tool.name });
    }

    // DELETE /api/tools/:name — remove a tool
    if (req.method === 'DELETE' && parts[0] === 'tools' && parts[1]) {
      removeTool(parts[1]);
      return json(res, { ok: true });
    }

    json(res, { error: 'Not found' }, 404);

  } catch (e) {
    console.error('API error:', e.message);
    json(res, { error: e.message }, 500);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ Familiar running on port ${PORT}`);
  console.log(`   Dashboard: http://localhost:${PORT}`);
  console.log(`   Login: ${ADMIN_USER} / ${ADMIN_PASS}`);
});
