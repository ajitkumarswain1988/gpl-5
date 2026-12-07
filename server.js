const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Load .env variables without overriding existing host/platform environment variables
(function loadEnvFile() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
})();

const PORT = process.env.PORT || 3000;
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'gpl5@2027';
const SESSION_COOKIE = 'gpl5_session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const UPLOADS_DIR = path.join(ROOT_DIR, 'uploads');
const DATA_FILE = path.join(DATA_DIR, 'players.json');

const VALID_ROLES = [
  'Batting',
  'Bowling',
  'Batting All rounder',
  'Bowling Allrounder',
  'wicketkeeper'
];

const VALID_JERSEY_SIZES = ['S', 'M', 'L', 'XL', 'XXL', 'XXXL'];

// Active admin sessions: token -> { username, expiresAt }
const sessions = new Map();

for (const dir of [PUBLIC_DIR, DATA_DIR, UPLOADS_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
if (!fs.existsSync(DATA_FILE)) {
  fs.writeFileSync(DATA_FILE, '[]', 'utf8');
}

function readPlayers() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

function writePlayers(players) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(players, null, 2), 'utf8');
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

function getSession(req) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    sessions.delete(token);
    return null;
  }
  return { token, ...session };
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders
  });
  res.end(body);
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function parseJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function saveBase64Photo(dataUrl, playerId) {
  if (!dataUrl || typeof dataUrl !== 'string') {
    return null;
  }
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i);
  if (!match) {
    return null;
  }
  const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
  const buffer = Buffer.from(match[2], 'base64');
  const filename = `${playerId}.${ext}`;
  const filePath = path.join(UPLOADS_DIR, filename);
  fs.writeFileSync(filePath, buffer);
  return `/uploads/${filename}`;
}

function filterPlayers(players, query) {
  const search = (query.search || '').trim().toLowerCase();
  const role = (query.role || '').trim();
  const jerseySize = (query.jerseySize || '').trim();
  const branch = (query.branch || '').trim().toLowerCase();

  return players.filter((p) => {
    if (role && p.role !== role) return false;
    if (jerseySize && p.jerseySize !== jerseySize) return false;
    if (branch && !p.branchName.toLowerCase().includes(branch)) return false;
    if (search) {
      const haystack = [
        p.playerName,
        p.branchName,
        p.mobileNumber,
        p.email,
        p.role,
        p.jerseySize
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(search)) return false;
    }
    return true;
  });
}

function escapeCsv(val) {
  const str = String(val ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function serveStatic(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml'
  };
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;
  const query = Object.fromEntries(url.searchParams.entries());
  const session = getSession(req);

  // Auth: Login
  if (req.method === 'POST' && pathname === '/api/login') {
    try {
      const body = await parseJsonBody(req);
      const username = (body.username || '').trim();
      const password = body.password || '';

      if (!safeEqual(username, ADMIN_USER) || !safeEqual(password, ADMIN_PASS)) {
        return sendJson(res, 401, { error: 'Invalid admin username or password.' });
      }

      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, {
        username: ADMIN_USER,
        expiresAt: Date.now() + SESSION_TTL_MS
      });

      return sendJson(
        res,
        200,
        { ok: true, username: ADMIN_USER },
        {
          'Set-Cookie': `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
        }
      );
    } catch {
      return sendJson(res, 400, { error: 'Invalid login request.' });
    }
  }

  // Auth: Logout
  if (req.method === 'POST' && pathname === '/api/logout') {
    if (session) {
      sessions.delete(session.token);
    }
    return sendJson(
      res,
      200,
      { ok: true },
      {
        'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`
      }
    );
  }

  // Auth: Session status
  if (req.method === 'GET' && pathname === '/api/session') {
    return sendJson(res, 200, session ? { authenticated: true, username: session.username } : { authenticated: false });
  }

  // API (Public): Player registration only
  if (req.method === 'POST' && pathname === '/api/players') {
    try {
      const body = await parseJsonBody(req);
      const playerName = (body.playerName || '').trim();
      const branchName = (body.branchName || '').trim();
      const dob = (body.dob || '').trim();
      const mobileNumber = (body.mobileNumber || '').trim();
      const role = (body.role || '').trim();
      const jerseySize = (body.jerseySize || '').trim();
      const email = (body.email || '').trim();
      const photoData = body.photo;

      if (!playerName || !branchName || !dob || !mobileNumber || !role || !jerseySize || !email || !photoData) {
        return sendJson(res, 400, { error: 'All fields including Photo are required.' });
      }
      if (!VALID_ROLES.includes(role)) {
        return sendJson(res, 400, { error: 'Invalid player role selected.' });
      }
      if (!VALID_JERSEY_SIZES.includes(jerseySize)) {
        return sendJson(res, 400, { error: 'Invalid jersey size selected.' });
      }
      const normalizedMobile = mobileNumber.replace(/\D/g, '');
      if (!/^\d{10}$/.test(normalizedMobile)) {
        return sendJson(res, 400, { error: 'Please enter a valid 10-digit mobile number.' });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return sendJson(res, 400, { error: 'Please enter a valid email address.' });
      }

      const players = readPlayers();
      const normalizedEmail = email.toLowerCase();
      const emailExists = players.some((p) => (p.email || '').trim().toLowerCase() === normalizedEmail);
      const mobileExists = players.some((p) => (p.mobileNumber || '').replace(/\D/g, '') === normalizedMobile);

      if (emailExists && mobileExists) {
        return sendJson(res, 409, {
          error: 'This Email address and Mobile Number are already active in the registration report.'
        });
      }
      if (emailExists) {
        return sendJson(res, 409, {
          error: 'This Email address is already active in the registration report. Duplicate email is not allowed.'
        });
      }
      if (mobileExists) {
        return sendJson(res, 409, {
          error: 'This Mobile Number is already active in the registration report. Duplicate mobile number is not allowed.'
        });
      }

      const id = crypto.randomUUID().slice(0, 8).toUpperCase();
      const photoUrl = saveBase64Photo(photoData, id);
      if (!photoUrl) {
        return sendJson(res, 400, { error: 'Invalid photo format. Please upload PNG, JPG, WEBP, or GIF.' });
      }

      const newPlayer = {
        id,
        playerName,
        branchName,
        dob,
        mobileNumber: normalizedMobile,
        role,
        jerseySize,
        photoUrl,
        email,
        registeredAt: new Date().toISOString()
      };

      players.unshift(newPlayer);
      writePlayers(players);

      return sendJson(res, 201, {
        player: {
          id: newPlayer.id,
          playerName: newPlayer.playerName,
          branchName: newPlayer.branchName,
          role: newPlayer.role,
          jerseySize: newPlayer.jerseySize
        }
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || 'Failed to register player.' });
    }
  }

  // API (Admin Only): Get all players
  if (req.method === 'GET' && pathname === '/api/players') {
    if (!session) {
      return sendJson(res, 401, { error: 'Admin authentication required.' });
    }
    const players = readPlayers();
    const filtered = filterPlayers(players, query);
    return sendJson(res, 200, { players: filtered, total: players.length });
  }

  // API (Admin Only): Get stats
  if (req.method === 'GET' && pathname === '/api/stats') {
    if (!session) {
      return sendJson(res, 401, { error: 'Admin authentication required.' });
    }
    const players = readPlayers();
    const byRole = Object.fromEntries(VALID_ROLES.map((r) => [r, 0]));
    const byJerseySize = Object.fromEntries(VALID_JERSEY_SIZES.map((s) => [s, 0]));
    const branches = new Set();

    for (const p of players) {
      if (byRole[p.role] !== undefined) byRole[p.role]++;
      if (byJerseySize[p.jerseySize] !== undefined) byJerseySize[p.jerseySize]++;
      if (p.branchName) branches.add(p.branchName.trim());
    }

    return sendJson(res, 200, {
      totalPlayers: players.length,
      totalBranches: branches.size,
      byRole,
      byJerseySize
    });
  }

  // API (Admin Only): Delete player
  if (req.method === 'DELETE' && pathname.startsWith('/api/players/')) {
    if (!session) {
      return sendJson(res, 401, { error: 'Admin authentication required.' });
    }
    const id = pathname.split('/').pop();
    const players = readPlayers();
    const idx = players.findIndex((p) => p.id === id);
    if (idx === -1) {
      return sendJson(res, 404, { error: 'Player not found.' });
    }
    const [removed] = players.splice(idx, 1);
    writePlayers(players);

    if (removed.photoUrl) {
      const photoPath = path.join(ROOT_DIR, removed.photoUrl.replace(/^\//, ''));
      if (fs.existsSync(photoPath)) {
        fs.unlinkSync(photoPath);
      }
    }
    return sendJson(res, 200, { deleted: id });
  }

  // API (Admin Only): Export CSV Report
  if (req.method === 'GET' && pathname === '/api/report/csv') {
    if (!session) {
      return sendJson(res, 401, { error: 'Admin authentication required.' });
    }
    const players = filterPlayers(readPlayers(), query);
    const headers = [
      'ID',
      'Name of the Player',
      'Branch Name',
      'DOB',
      'Mobile Number',
      'Role',
      'Jersey Size',
      'Email address',
      'Photo URL',
      'Registered At'
    ];
    const rows = players.map((p) =>
      [
        p.id,
        p.playerName,
        p.branchName,
        p.dob,
        p.mobileNumber,
        p.role,
        p.jerseySize,
        p.email,
        p.photoUrl,
        p.registeredAt
      ]
        .map(escapeCsv)
        .join(',')
    );
    const csv = [headers.join(','), ...rows].join('\r\n');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="gpl5-players-report.csv"'
    });
    return res.end(csv);
  }

  // Static (Admin Only): Player Photos
  if (req.method === 'GET' && pathname.startsWith('/uploads/')) {
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Unauthorized');
      return;
    }
    const safeName = path.basename(pathname);
    return serveStatic(res, path.join(UPLOADS_DIR, safeName));
  }

  // Pages
  if (req.method === 'GET') {
    if (pathname === '/admin' || pathname === '/admin.html') {
      if (!session) {
        return redirect(res, '/login');
      }
      return serveStatic(res, path.join(PUBLIC_DIR, 'admin.html'));
    }

    if (pathname === '/login' || pathname === '/login.html') {
      if (session) {
        return redirect(res, '/admin');
      }
      return serveStatic(res, path.join(PUBLIC_DIR, 'login.html'));
    }

    let target = pathname === '/' || pathname === '/register' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = path.join(PUBLIC_DIR, target);
    if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return serveStatic(res, filePath);
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`GPL-5 Server running at http://localhost:${PORT}`);
});
