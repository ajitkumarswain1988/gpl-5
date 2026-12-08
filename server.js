const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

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
const STORAGE_DIR = process.env.DATA_STORAGE_DIR
  ? path.resolve(process.env.DATA_STORAGE_DIR)
  : process.platform !== 'win32'
    ? path.join(os.homedir(), 'gpl5-storage')
    : ROOT_DIR;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(STORAGE_DIR, 'data');
const UPLOADS_DIR = path.join(STORAGE_DIR, 'uploads');
const DATA_FILE = path.join(DATA_DIR, 'players.json');
const BACKUP_FILE = path.join(DATA_DIR, 'players.backup.json');

const VALID_ROLES = [
  'Batting',
  'Bowling',
  'Batting All rounder',
  'Bowling Allrounder',
  'wicketkeeper'
];

const VALID_JERSEY_SIZES = ['S', 'M', 'L', 'XL', 'XXL', 'XXXL'];
const VALID_FOOD_PREFERENCES = ['Veg', 'Non-Veg'];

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
  const payload = JSON.stringify(players, null, 2);
  if (fs.existsSync(DATA_FILE)) {
    fs.copyFileSync(DATA_FILE, BACKUP_FILE);
  }
  const tmpFile = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmpFile, payload, 'utf8');
  fs.renameSync(tmpFile, DATA_FILE);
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
  const foodPreference = (query.foodPreference || '').trim();
  const branch = (query.branch || '').trim().toLowerCase();

  return players.filter((p) => {
    if (role && p.role !== role) return false;
    if (jerseySize && p.jerseySize !== jerseySize) return false;
    if (foodPreference && p.foodPreference !== foodPreference) return false;
    if (branch && !p.branchName.toLowerCase().includes(branch)) return false;
    if (search) {
      const haystack = [
        p.playerName,
        p.branchName,
        p.mobileNumber,
        p.email,
        p.role,
        p.jerseySize,
        p.foodPreference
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

function requireAdminApi(req, res, next) {
  const session = getSession(req);
  if (!session) {
    return res.status(401).json({ error: 'Admin authentication required.' });
  }
  req.adminSession = session;
  next();
}

const app = express();
app.use(express.json({ limit: '10mb' }));

// Auth: Login
app.post('/api/login', (req, res) => {
  const username = (req.body?.username || '').trim();
  const password = req.body?.password || '';

  if (!safeEqual(username, ADMIN_USER) || !safeEqual(password, ADMIN_PASS)) {
    return res.status(401).json({ error: 'Invalid admin username or password.' });
  }

  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, {
    username: ADMIN_USER,
    expiresAt: Date.now() + SESSION_TTL_MS
  });

  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  );
  return res.json({ ok: true, username: ADMIN_USER });
});

// Auth: Logout
app.post('/api/logout', (req, res) => {
  const session = getSession(req);
  if (session) {
    sessions.delete(session.token);
  }
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
  return res.json({ ok: true });
});

// Auth: Session status
app.get('/api/session', (req, res) => {
  const session = getSession(req);
  return res.json(session ? { authenticated: true, username: session.username } : { authenticated: false });
});

// API (Public): Player registration only
app.post('/api/players', (req, res) => {
  const body = req.body || {};
  const playerName = (body.playerName || '').trim();
  const branchName = (body.branchName || '').trim();
  const dob = (body.dob || '').trim();
  const mobileNumber = (body.mobileNumber || '').trim();
  const role = (body.role || '').trim();
  const jerseySize = (body.jerseySize || '').trim();
  const email = (body.email || '').trim();
  const foodPreference = (body.foodPreference || '').trim();
  const photoData = body.photo;

  if (!playerName || !branchName || !dob || !mobileNumber || !role || !jerseySize || !email || !foodPreference || !photoData) {
    return res.status(400).json({ error: 'All fields including Photo are required.' });
  }
  if (!VALID_ROLES.includes(role)) {
    return res.status(400).json({ error: 'Invalid player role selected.' });
  }
  if (!VALID_JERSEY_SIZES.includes(jerseySize)) {
    return res.status(400).json({ error: 'Invalid jersey size selected.' });
  }
  if (!VALID_FOOD_PREFERENCES.includes(foodPreference)) {
    return res.status(400).json({ error: 'Invalid food preference selected.' });
  }

  const normalizedMobile = mobileNumber.replace(/\D/g, '');
  if (!/^\d{10}$/.test(normalizedMobile)) {
    return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  const players = readPlayers();
  const normalizedEmail = email.toLowerCase();
  const emailExists = players.some((p) => (p.email || '').trim().toLowerCase() === normalizedEmail);
  const mobileExists = players.some((p) => (p.mobileNumber || '').replace(/\D/g, '') === normalizedMobile);

  if (emailExists && mobileExists) {
    return res.status(409).json({
      error: 'This Email address and Mobile Number are already active in the registration report.'
    });
  }
  if (emailExists) {
    return res.status(409).json({
      error: 'This Email address is already active in the registration report. Duplicate email is not allowed.'
    });
  }
  if (mobileExists) {
    return res.status(409).json({
      error: 'This Mobile Number is already active in the registration report. Duplicate mobile number is not allowed.'
    });
  }

  const id = crypto.randomUUID().slice(0, 8).toUpperCase();
  const photoUrl = saveBase64Photo(photoData, id);
  if (!photoUrl) {
    return res.status(400).json({ error: 'Invalid photo format. Please upload PNG, JPG, WEBP, or GIF.' });
  }

  const newPlayer = {
    id,
    playerName,
    branchName,
    dob,
    mobileNumber: normalizedMobile,
    role,
    jerseySize,
    foodPreference,
    photoUrl,
    email,
    registeredAt: new Date().toISOString()
  };

  players.unshift(newPlayer);
  writePlayers(players);

  return res.status(201).json({
    player: {
      id: newPlayer.id,
      playerName: newPlayer.playerName,
      branchName: newPlayer.branchName,
      role: newPlayer.role,
      jerseySize: newPlayer.jerseySize,
      foodPreference: newPlayer.foodPreference
    }
  });
});

// API (Admin Only): Get all players
app.get('/api/players', requireAdminApi, (req, res) => {
  const players = readPlayers();
  const filtered = filterPlayers(players, req.query);
  return res.json({ players: filtered, total: players.length });
});

// API (Admin Only): Get stats
app.get('/api/stats', requireAdminApi, (req, res) => {
  const players = readPlayers();
  const byRole = Object.fromEntries(VALID_ROLES.map((r) => [r, 0]));
  const byJerseySize = Object.fromEntries(VALID_JERSEY_SIZES.map((s) => [s, 0]));
  const byFoodPreference = Object.fromEntries(VALID_FOOD_PREFERENCES.map((f) => [f, 0]));
  const branches = new Set();

  for (const p of players) {
    if (byRole[p.role] !== undefined) byRole[p.role]++;
    if (byJerseySize[p.jerseySize] !== undefined) byJerseySize[p.jerseySize]++;
    if (byFoodPreference[p.foodPreference] !== undefined) byFoodPreference[p.foodPreference]++;
    if (p.branchName) branches.add(p.branchName.trim());
  }

  return res.json({
    totalPlayers: players.length,
    totalBranches: branches.size,
    byRole,
    byJerseySize,
    byFoodPreference
  });
});

// API (Admin Only): Delete player
app.delete('/api/players/:id', requireAdminApi, (req, res) => {
  const id = req.params.id;
  const players = readPlayers();
  const idx = players.findIndex((p) => p.id === id);
  if (idx === -1) {
    return res.status(404).json({ error: 'Player not found.' });
  }
  const [removed] = players.splice(idx, 1);
  writePlayers(players);

  if (removed.photoUrl) {
    const photoPath = path.join(UPLOADS_DIR, path.basename(removed.photoUrl));
    if (fs.existsSync(photoPath)) {
      fs.unlinkSync(photoPath);
    }
  }
  return res.json({ deleted: id });
});

// API (Admin Only): Export CSV Report
app.get('/api/report/csv', requireAdminApi, (req, res) => {
  const players = filterPlayers(readPlayers(), req.query);
  const headers = [
    'ID',
    'Name of the Player',
    'Branch Name',
    'DOB',
    'Mobile Number',
    'Role',
    'Jersey Size',
    'Food Preference',
    'Email address',
    'Photo URL',
    'Submitted Date & Time'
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
      p.foodPreference || '',
      p.email,
      p.photoUrl,
      p.registeredAt
    ]
      .map(escapeCsv)
      .join(',')
  );
  const csv = [headers.join(','), ...rows].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="gpl5-players-report.csv"');
  return res.send(csv);
});

// Static (Admin Only): Player Photos
app.get('/uploads/:file', (req, res) => {
  const session = getSession(req);
  if (!session) {
    return res.status(401).send('Unauthorized');
  }
  const safeName = path.basename(req.params.file);
  const filePath = path.join(UPLOADS_DIR, safeName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).send('Not Found');
  }
  return res.sendFile(filePath);
});

// Protected HTML routes (must be registered before express.static)
app.get(['/admin', '/admin.html'], (req, res) => {
  if (!getSession(req)) {
    return res.redirect('/login');
  }
  return res.sendFile(path.join(PUBLIC_DIR, 'admin.html'));
});

app.get(['/login', '/login.html'], (req, res) => {
  if (getSession(req)) {
    return res.redirect('/admin');
  }
  return res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
});

app.get(['/', '/register'], (req, res) => {
  return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.use(express.static(PUBLIC_DIR));

app.use((req, res) => {
  res.status(404).send('Not Found');
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`GPL-5 Server running at http://localhost:${PORT}`);
});
