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
const TEAMS_FILE = path.join(DATA_DIR, 'teams.json');
const TEAMS_BACKUP_FILE = path.join(DATA_DIR, 'teams.backup.json');
const SPORTS_MEET_FILE = path.join(DATA_DIR, 'sports-meet.json');
const SPORTS_MEET_BACKUP_FILE = path.join(DATA_DIR, 'sports-meet.backup.json');

const SPORTS_MEET_JERSEYS = ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL', '4XL'];
const SPORTS_MEET_FOODS = ['Vegetarian', 'Non-Vegetarian'];
const SPORTS_MEET_CATEGORIES = ['Skipping Rope', 'Badminton', 'Lemon & Spoon Race', 'Musical Chair'];
const SPORTS_MEET_DEADLINE_MS = new Date('2026-12-21T09:00:00+05:30').getTime();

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

function defaultTeamsState() {
  return {
    status: 'draft',
    finalizedAt: null,
    finalizedBy: null,
    updatedAt: null,
    updatedBy: null,
    teams: [
      { id: 'team1', name: 'Team 1', playerIds: [] },
      { id: 'team2', name: 'Team 2', playerIds: [] },
      { id: 'team3', name: 'Team 3', playerIds: [] }
    ],
    history: [],
    auditLog: []
  };
}

if (!fs.existsSync(TEAMS_FILE)) {
  fs.writeFileSync(TEAMS_FILE, JSON.stringify(defaultTeamsState(), null, 2), 'utf8');
}
if (!fs.existsSync(SPORTS_MEET_FILE)) {
  fs.writeFileSync(SPORTS_MEET_FILE, '[]', 'utf8');
}

function readSportsMeet() {
  try {
    const raw = fs.readFileSync(SPORTS_MEET_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeSportsMeet(list) {
  const payload = JSON.stringify(list, null, 2);
  if (fs.existsSync(SPORTS_MEET_FILE)) {
    fs.copyFileSync(SPORTS_MEET_FILE, SPORTS_MEET_BACKUP_FILE);
  }
  const tmpFile = `${SPORTS_MEET_FILE}.tmp`;
  fs.writeFileSync(tmpFile, payload, 'utf8');
  fs.renameSync(tmpFile, SPORTS_MEET_FILE);
}

function filterSportsMeet(list, query) {
  const search = (query.search || '').trim().toLowerCase();
  const department = (query.department || '').trim().toLowerCase();
  const foodPreference = (query.foodPreference || '').trim();
  const jerseySize = (query.jerseySize || '').trim();
  const category = (query.category || '').trim();

  return list.filter((r) => {
    if (department && r.department.trim().toLowerCase() !== department) return false;
    if (foodPreference && r.foodPreference !== foodPreference) return false;
    if (jerseySize && r.jerseySize !== jerseySize) return false;
    if (category && !(Array.isArray(r.sportsCategories) && r.sportsCategories.includes(category))) return false;
    if (search) {
      const hay = [r.registrationId, r.name, r.designation, r.department, r.jerseySize, r.foodPreference, ...(r.sportsCategories || [])]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });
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

function readTeamsState() {
  try {
    const raw = fs.readFileSync(TEAMS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.teams) || parsed.teams.length !== 3) {
      return defaultTeamsState();
    }
    return {
      ...defaultTeamsState(),
      ...parsed,
      history: Array.isArray(parsed.history) ? parsed.history : [],
      auditLog: Array.isArray(parsed.auditLog) ? parsed.auditLog : []
    };
  } catch {
    return defaultTeamsState();
  }
}

function writeTeamsState(state) {
  const payload = JSON.stringify(state, null, 2);
  if (fs.existsSync(TEAMS_FILE)) {
    fs.copyFileSync(TEAMS_FILE, TEAMS_BACKUP_FILE);
  }
  const tmpFile = `${TEAMS_FILE}.tmp`;
  fs.writeFileSync(tmpFile, payload, 'utf8');
  fs.renameSync(tmpFile, TEAMS_FILE);
}

function appendAudit(state, adminId, action, details) {
  const now = new Date();
  state.auditLog.unshift({
    id: crypto.randomUUID().slice(0, 8).toUpperCase(),
    timestamp: now.toISOString(),
    date: now.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
    time: now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }),
    adminId,
    action,
    details
  });
}

function validateTeamsPayload(teamsInput, players) {
  if (!Array.isArray(teamsInput) || teamsInput.length !== 3) {
    return { error: 'Exactly 3 teams (team1, team2, team3) are required.' };
  }
  const expectedIds = ['team1', 'team2', 'team3'];
  const validPlayerIds = new Set(players.map((p) => p.id));
  const seenPlayers = new Set();
  const normalizedTeams = [];

  for (let i = 0; i < 3; i++) {
    const expectedId = expectedIds[i];
    const t = teamsInput.find((item) => item && item.id === expectedId);
    if (!t) {
      return { error: `Missing required team slot: ${expectedId}.` };
    }
    const name = String(t.name || '').trim();
    if (!name || name.length > 50) {
      return { error: `Team name for ${expectedId} must be between 1 and 50 characters.` };
    }
    if (!Array.isArray(t.playerIds)) {
      return { error: `Invalid player list for ${name}.` };
    }
    const cleanIds = [];
    for (const rawId of t.playerIds) {
      const pid = String(rawId || '').trim();
      if (!validPlayerIds.has(pid)) {
        return { error: `Unknown or deleted player ID: ${pid}.` };
      }
      if (seenPlayers.has(pid)) {
        return { error: `Duplicate player allocation is not allowed (Player ID: ${pid}).` };
      }
      seenPlayers.add(pid);
      cleanIds.push(pid);
    }
    normalizedTeams.push({ id: expectedId, name, playerIds: cleanIds });
  }

  return { teams: normalizedTeams, allocatedSet: seenPlayers };
}

function buildTeamsResponse(state, players) {
  const playerMap = new Map(players.map((p) => [p.id, p]));
  const allocatedIds = new Set();
  const teams = state.teams.map((t) => {
    const validIds = (t.playerIds || []).filter((id) => {
      if (!playerMap.has(id) || allocatedIds.has(id)) return false;
      allocatedIds.add(id);
      return true;
    });
    return {
      id: t.id,
      name: t.name,
      playerIds: validIds,
      players: validIds.map((id) => playerMap.get(id)),
      count: validIds.length
    };
  });

  const unassignedPlayers = players.filter((p) => !allocatedIds.has(p.id));
  return {
    status: state.status,
    finalizedAt: state.finalizedAt,
    finalizedBy: state.finalizedBy,
    updatedAt: state.updatedAt,
    updatedBy: state.updatedBy,
    totalPlayers: players.length,
    allocatedCount: allocatedIds.size,
    unassignedCount: unassignedPlayers.length,
    teams,
    unassignedPlayers,
    history: state.history,
    auditLog: state.auditLog
  };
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
  if (!session || session.role !== 'admin') {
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
    role: 'admin',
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

  // Keep team allocation consistent without deleting other team data
  const teamsState = readTeamsState();
  let removedFromTeam = null;
  for (const team of teamsState.teams) {
    const pIdx = team.playerIds.indexOf(id);
    if (pIdx !== -1) {
      team.playerIds.splice(pIdx, 1);
      removedFromTeam = team.name;
    }
  }
  if (removedFromTeam) {
    appendAudit(
      teamsState,
      req.adminSession.username,
      'PLAYER_REMOVED_FROM_ROSTER',
      `Removed ${removed.playerName} (${id}) from ${removedFromTeam} after roster deletion`
    );
    writeTeamsState(teamsState);
  }

  return res.json({ deleted: id });
});

// ==========================================
// Team Allocation Module (Strictly Admin-Only)
// ==========================================

app.get('/api/teams', requireAdminApi, (req, res) => {
  const players = readPlayers();
  const state = readTeamsState();
  return res.json(buildTeamsResponse(state, players));
});

app.post('/api/teams/draft', requireAdminApi, (req, res) => {
  const state = readTeamsState();
  if (state.status === 'finalized') {
    return res.status(409).json({
      error: 'Allocation is finalized. Use Transfer Player or Reallocate All Players to modify.'
    });
  }

  const players = readPlayers();
  const validation = validateTeamsPayload(req.body?.teams, players);
  if (validation.error) {
    return res.status(400).json({ error: validation.error });
  }

  const now = new Date().toISOString();
  state.teams = validation.teams;
  state.status = 'draft';
  state.updatedAt = now;
  state.updatedBy = req.adminSession.username;

  const summary = state.teams.map((t) => `${t.name}: ${t.playerIds.length}`).join(', ');
  appendAudit(state, req.adminSession.username, 'SAVE_DRAFT', `Saved draft (${summary})`);
  writeTeamsState(state);

  return res.json(buildTeamsResponse(state, players));
});

app.post('/api/teams/finalize', requireAdminApi, (req, res) => {
  const state = readTeamsState();
  if (state.status === 'finalized') {
    return res.status(409).json({ error: 'Team allocation is already finalized.' });
  }

  const players = readPlayers();
  if (players.length === 0) {
    return res.status(400).json({ error: 'Cannot finalize with 0 registered players.' });
  }

  const validation = validateTeamsPayload(req.body?.teams, players);
  if (validation.error) {
    return res.status(400).json({ error: validation.error });
  }

  const unassignedCount = players.length - validation.allocatedSet.size;
  if (unassignedCount > 0) {
    return res.status(400).json({
      error: `All eligible registered players must be allocated before finalizing (${unassignedCount} unassigned remaining).`
    });
  }

  const now = new Date();
  const iso = now.toISOString();
  state.teams = validation.teams;
  state.status = 'finalized';
  state.finalizedAt = iso;
  state.finalizedBy = req.adminSession.username;
  state.updatedAt = iso;
  state.updatedBy = req.adminSession.username;

  const summary = state.teams.map((t) => `${t.name}: ${t.playerIds.length}`).join(' | ');
  state.history.unshift({
    id: crypto.randomUUID().slice(0, 8).toUpperCase(),
    timestamp: iso,
    date: now.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
    time: now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }),
    adminId: req.adminSession.username,
    action: 'FINALIZED',
    summary
  });
  appendAudit(state, req.adminSession.username, 'FINALIZE_ALLOCATION', `Finalized teams (${summary})`);
  writeTeamsState(state);

  return res.json(buildTeamsResponse(state, players));
});

app.patch('/api/teams/rename', requireAdminApi, (req, res) => {
  const teamId = String(req.body?.teamId || '').trim();
  const newName = String(req.body?.name || '').trim();
  if (!['team1', 'team2', 'team3'].includes(teamId)) {
    return res.status(400).json({ error: 'Invalid team ID.' });
  }
  if (!newName || newName.length > 50) {
    return res.status(400).json({ error: 'Team name must be between 1 and 50 characters.' });
  }

  const state = readTeamsState();
  const team = state.teams.find((t) => t.id === teamId);
  if (!team) {
    return res.status(404).json({ error: 'Team not found.' });
  }

  const oldName = team.name;
  if (oldName === newName) {
    return res.json(buildTeamsResponse(state, readPlayers()));
  }

  team.name = newName;
  state.updatedAt = new Date().toISOString();
  state.updatedBy = req.adminSession.username;
  appendAudit(state, req.adminSession.username, 'RENAME_TEAM', `Renamed "${oldName}" to "${newName}"`);
  writeTeamsState(state);

  return res.json(buildTeamsResponse(state, readPlayers()));
});

app.post('/api/teams/transfer', requireAdminApi, (req, res) => {
  const playerId = String(req.body?.playerId || '').trim();
  const fromTeamId = String(req.body?.fromTeamId || '').trim();
  const toTeamId = String(req.body?.toTeamId || '').trim();

  if (!playerId || !fromTeamId || !toTeamId) {
    return res.status(400).json({ error: 'playerId, fromTeamId, and toTeamId are required.' });
  }
  if (fromTeamId === toTeamId) {
    return res.status(400).json({ error: 'Source and destination teams must be different.' });
  }

  const players = readPlayers();
  const player = players.find((p) => p.id === playerId);
  if (!player) {
    return res.status(404).json({ error: 'Player not found.' });
  }

  const state = readTeamsState();
  const fromTeam = state.teams.find((t) => t.id === fromTeamId);
  const toTeam = state.teams.find((t) => t.id === toTeamId);
  if (!fromTeam || !toTeam) {
    return res.status(400).json({ error: 'Invalid source or destination team.' });
  }

  const idx = fromTeam.playerIds.indexOf(playerId);
  if (idx === -1) {
    return res.status(400).json({ error: `${player.playerName} is not currently in ${fromTeam.name}.` });
  }
  if (toTeam.playerIds.includes(playerId)) {
    return res.status(409).json({ error: `${player.playerName} is already in ${toTeam.name}.` });
  }

  fromTeam.playerIds.splice(idx, 1);
  toTeam.playerIds.push(playerId);

  const now = new Date();
  const iso = now.toISOString();
  state.updatedAt = iso;
  state.updatedBy = req.adminSession.username;

  const msg = `Transferred ${player.playerName} (${player.id}) from ${fromTeam.name} to ${toTeam.name}`;
  appendAudit(state, req.adminSession.username, 'TRANSFER_PLAYER', msg);
  if (state.status === 'finalized') {
    state.history.unshift({
      id: crypto.randomUUID().slice(0, 8).toUpperCase(),
      timestamp: iso,
      date: now.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
      time: now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }),
      adminId: req.adminSession.username,
      action: 'TRANSFER',
      summary: msg
    });
  }
  writeTeamsState(state);

  return res.json(buildTeamsResponse(state, players));
});

app.post('/api/teams/reallocate', requireAdminApi, (req, res) => {
  const mode = req.body?.mode === 'clear' ? 'clear' : 'unlock';
  const state = readTeamsState();
  const players = readPlayers();

  if (mode === 'clear') {
    for (const t of state.teams) {
      t.playerIds = [];
    }
  }
  state.status = 'draft';
  const now = new Date();
  const iso = now.toISOString();
  state.updatedAt = iso;
  state.updatedBy = req.adminSession.username;

  const desc =
    mode === 'clear'
      ? 'Cleared all team assignments and unlocked draft for full reallocation'
      : 'Unlocked finalized allocation back to draft for redistribution';
  state.history.unshift({
    id: crypto.randomUUID().slice(0, 8).toUpperCase(),
    timestamp: iso,
    date: now.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
    time: now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }),
    adminId: req.adminSession.username,
    action: 'REALLOCATE',
    summary: desc
  });
  appendAudit(state, req.adminSession.username, 'REALLOCATE_ALL', desc);
  writeTeamsState(state);

  return res.json(buildTeamsResponse(state, players));
});

app.get('/api/teams/export/csv', requireAdminApi, (req, res) => {
  const players = readPlayers();
  const state = readTeamsState();
  const data = buildTeamsResponse(state, players);

  const headers = [
    'Team',
    'Player ID',
    'Name of the Player',
    'Branch Name',
    'Role',
    'Jersey Size',
    'Food Preference',
    'Mobile Number',
    'Email address'
  ];

  const rows = [];
  for (const team of data.teams) {
    for (const p of team.players) {
      rows.push(
        [
          team.name,
          p.id,
          p.playerName,
          p.branchName,
          p.role,
          p.jerseySize,
          p.foodPreference || '',
          p.mobileNumber,
          p.email
        ]
          .map(escapeCsv)
          .join(',')
      );
    }
  }

  const csv = [headers.join(','), ...rows].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="gpl5-team-allocation.csv"');
  return res.send(csv);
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

// ==========================================
// G U Annual Sports Meet cum Picnic Module
// ==========================================

app.post('/api/sports-meet/register', (req, res) => {
  if (Date.now() > SPORTS_MEET_DEADLINE_MS) {
    return res.status(403).json({
      error: 'Registration closed on 21-12-2026 (Monday - 9:00 AM).'
    });
  }
  const body = req.body || {};
  const name = String(body.name || '').trim();
  const designation = String(body.designation || '').trim();
  const department = String(body.department || '').trim();
  const jerseySize = String(body.jerseySize || '').trim();
  const foodPreference = String(body.foodPreference || '').trim();
  const rawCats = Array.isArray(body.sportsCategories) ? body.sportsCategories : [];
  const sportsCategories = [...new Set(rawCats.map((c) => String(c || '').trim()).filter((c) => SPORTS_MEET_CATEGORIES.includes(c)))];

  if (!name || !designation || !department || !jerseySize || !foodPreference) {
    return res.status(400).json({ error: 'All participant details are mandatory.' });
  }
  if (!SPORTS_MEET_JERSEYS.includes(jerseySize)) {
    return res.status(400).json({ error: 'Please select a valid Jersey Size.' });
  }
  if (!SPORTS_MEET_FOODS.includes(foodPreference)) {
    return res.status(400).json({ error: 'Please select a valid Food Preference.' });
  }
  if (sportsCategories.length === 0) {
    return res.status(400).json({ error: 'Please select at least one sports category.' });
  }

  const list = readSportsMeet();
  const normName = name.toLowerCase();
  const normDept = department.toLowerCase();
  const duplicate = list.some(
    (r) => r.name.trim().toLowerCase() === normName && r.department.trim().toLowerCase() === normDept
  );
  if (duplicate) {
    return res.status(409).json({
      error: `Duplicate registration: "${name}" from "${department}" is already registered.`
    });
  }

  const registrationId = `GSM-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const entry = {
    registrationId,
    name,
    designation,
    department,
    jerseySize,
    foodPreference,
    sportsCategories,
    submittedAt: new Date().toISOString()
  };

  list.unshift(entry);
  writeSportsMeet(list);

  return res.status(201).json({
    message: 'Your registration for G U Annual Sports Meet cum Picnic has been submitted successfully!',
    registration: entry
  });
});

app.get('/api/sports-meet/registrations', requireAdminApi, (req, res) => {
  const list = readSportsMeet();
  const filtered = filterSportsMeet(list, req.query);
  return res.json({ registrations: filtered, total: list.length });
});

app.get('/api/sports-meet/stats', requireAdminApi, (req, res) => {
  const list = readSportsMeet();
  const byJerseySize = Object.fromEntries(SPORTS_MEET_JERSEYS.map((s) => [s, 0]));
  const byCategory = Object.fromEntries(SPORTS_MEET_CATEGORIES.map((c) => [c, 0]));
  const byDepartment = {};
  let vegetarianCount = 0;
  let nonVegetarianCount = 0;

  for (const r of list) {
    if (r.foodPreference === 'Vegetarian') vegetarianCount++;
    else if (r.foodPreference === 'Non-Vegetarian') nonVegetarianCount++;
    if (byJerseySize[r.jerseySize] !== undefined) byJerseySize[r.jerseySize]++;
    const deptKey = (r.department || 'Unspecified').trim();
    byDepartment[deptKey] = (byDepartment[deptKey] || 0) + 1;
    for (const c of r.sportsCategories || []) {
      if (byCategory[c] !== undefined) byCategory[c]++;
    }
  }

  return res.json({
    totalParticipants: list.length,
    vegetarianCount,
    nonVegetarianCount,
    byJerseySize,
    byDepartment,
    byCategory,
    departments: Object.keys(byDepartment).sort((a, b) => a.localeCompare(b))
  });
});

app.put('/api/sports-meet/registrations/:id', requireAdminApi, (req, res) => {
  const id = req.params.id;
  const body = req.body || {};
  const name = String(body.name || '').trim();
  const designation = String(body.designation || '').trim();
  const department = String(body.department || '').trim();
  const jerseySize = String(body.jerseySize || '').trim();
  const foodPreference = String(body.foodPreference || '').trim();
  const rawCats = Array.isArray(body.sportsCategories) ? body.sportsCategories : [];
  const sportsCategories = [...new Set(rawCats.map((c) => String(c || '').trim()).filter((c) => SPORTS_MEET_CATEGORIES.includes(c)))];

  if (!name || !designation || !department || !jerseySize || !foodPreference) {
    return res.status(400).json({ error: 'All participant details are mandatory.' });
  }
  if (!SPORTS_MEET_JERSEYS.includes(jerseySize)) {
    return res.status(400).json({ error: 'Invalid Jersey Size.' });
  }
  if (!SPORTS_MEET_FOODS.includes(foodPreference)) {
    return res.status(400).json({ error: 'Invalid Food Preference.' });
  }
  if (sportsCategories.length === 0) {
    return res.status(400).json({ error: 'At least one sports category must be selected.' });
  }

  const list = readSportsMeet();
  const idx = list.findIndex((r) => r.registrationId === id);
  if (idx === -1) {
    return res.status(404).json({ error: 'Registration not found.' });
  }

  const normName = name.toLowerCase();
  const normDept = department.toLowerCase();
  const duplicate = list.some(
    (r, i) => i !== idx && r.name.trim().toLowerCase() === normName && r.department.trim().toLowerCase() === normDept
  );
  if (duplicate) {
    return res.status(409).json({
      error: `Another participant named "${name}" in "${department}" already exists.`
    });
  }

  list[idx] = {
    ...list[idx],
    name,
    designation,
    department,
    jerseySize,
    foodPreference,
    sportsCategories,
    updatedAt: new Date().toISOString()
  };
  writeSportsMeet(list);
  return res.json({ registration: list[idx] });
});

app.delete('/api/sports-meet/registrations/:id', requireAdminApi, (req, res) => {
  const id = req.params.id;
  const list = readSportsMeet();
  const idx = list.findIndex((r) => r.registrationId === id);
  if (idx === -1) {
    return res.status(404).json({ error: 'Registration not found.' });
  }
  list.splice(idx, 1);
  writeSportsMeet(list);
  return res.json({ deleted: id });
});

app.get('/api/sports-meet/export/excel', requireAdminApi, (req, res) => {
  const list = filterSportsMeet(readSportsMeet(), req.query);
  const headers = [
    'Registration ID',
    'Name',
    'Designation',
    'Department (Dept.)',
    'Jersey Size',
    'Food Preference',
    'Sports Categories',
    'Submitted Date & Time'
  ];
  const rows = list.map((r) =>
    [
      r.registrationId,
      r.name,
      r.designation,
      r.department,
      r.jerseySize,
      r.foodPreference,
      (r.sportsCategories || []).join(', '),
      r.submittedAt
    ]
      .map(escapeCsv)
      .join(',')
  );
  const csv = '\uFEFF' + [headers.join(','), ...rows].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="gu-sports-meet-registrations.csv"');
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
  const session = getSession(req);
  if (!session || session.role !== 'admin') {
    return res.redirect('/login');
  }
  return res.sendFile(path.join(PUBLIC_DIR, 'admin.html'));
});

app.get(['/teams', '/teams.html'], (req, res) => {
  const session = getSession(req);
  if (!session || session.role !== 'admin') {
    return res.redirect('/login');
  }
  return res.sendFile(path.join(PUBLIC_DIR, 'teams.html'));
});

app.get(['/audit', '/audit.html'], (req, res) => {
  const session = getSession(req);
  if (!session || session.role !== 'admin') {
    return res.redirect('/login');
  }
  return res.sendFile(path.join(PUBLIC_DIR, 'audit.html'));
});

app.get(['/sports-meet/admin', '/sports-meet-admin.html'], (req, res) => {
  const session = getSession(req);
  if (!session || session.role !== 'admin') {
    return res.redirect('/login');
  }
  return res.sendFile(path.join(PUBLIC_DIR, 'sports-meet-admin.html'));
});

app.get(['/sports-meet', '/sports-meet.html'], (req, res) => {
  return res.sendFile(path.join(PUBLIC_DIR, 'sports-meet.html'));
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
