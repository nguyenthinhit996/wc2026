const express = require('express');
const session = require('express-session');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = 3000;

const DATA_DIR = path.join(__dirname, 'data');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const PLAYERS_FILE = path.join(DATA_DIR, 'players.json');
const MATCHES_FILE = path.join(DATA_DIR, 'matches.json');
const PREDICTIONS_FILE = path.join(DATA_DIR, 'predictions.json');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  secret: 'worldcup-mini-game-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 8 } // 8 giờ
}));

/* ---------- Helpers đọc/ghi file ---------- */
function readJSON(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

// Backup cả 3 file trước mỗi thao tác ghi của admin
function backupAll() {
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  for (const f of [PLAYERS_FILE, MATCHES_FILE, PREDICTIONS_FILE]) {
    const base = path.basename(f, '.json');
    fs.copyFileSync(f, path.join(BACKUP_DIR, `${base}_${ts}.json`));
  }
  return ts;
}

/* ---------- Tính tuần (11h trưa Thứ 6 -> 11h trưa Thứ 6 tuần sau, giờ VN) ---------- */
// Mốc cắt tuần: 11:00 trưa Thứ 6 (giờ VN). So với kickoff_time của trận.
// Trận bắt đầu trước 11h trưa Thứ 6 thuộc tuần trước; từ 11h trưa Thứ 6 trở đi sang tuần mới.
// Key = ngày Thứ 6 đầu tuần dạng "YYYY-MM-DD".
function isoWeek(kickoffTime) {
  const d = new Date(kickoffTime);
  // lùi 11 giờ để mốc 11h trưa trở thành ranh giới 00h, rồi quy về giờ VN
  const shifted = new Date(d.getTime() + 7 * 3600 * 1000 - 11 * 3600 * 1000);
  const day = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()));
  // getUTCDay(): CN=0, T2=1, ..., T6=5, T7=6
  const back = (day.getUTCDay() - 5 + 7) % 7; // số ngày lùi về Thứ 6
  const friday = new Date(day.getTime() - back * 864e5);
  const y = friday.getUTCFullYear();
  const m = String(friday.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(friday.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

/* ---------- Trận đã khóa bình chọn chưa (theo GIỜ SERVER) ---------- */
// Khóa ngay tại thời điểm trận bắt đầu. So giờ hệ thống server với kickoff_time.
function isLocked(match) {
  return Date.now() >= new Date(match.kickoff_time).getTime();
}

/* ---------- Đã đủ thời gian để nhập kết quả chưa? ---------- */
// Chỉ cho nhập kết quả sau khi trận bắt đầu ít nhất 3 giờ (đảm bảo trận đã kết thúc).
const RESULT_DELAY_MS = 3 * 3600 * 1000;
function canEnterResult_old(match) {
  return Date.now() >= new Date(match.kickoff_time).getTime() + RESULT_DELAY_MS;
}

function canEnterResult(match) {
  const VN_OFFSET_MS = 7 * 60 * 60 * 1000; // UTC+7
  const nowVN = Date.now() + VN_OFFSET_MS;
  const kickoffVN = new Date(match.kickoff_time).getTime() + VN_OFFSET_MS;
  return nowVN >= kickoffVN + RESULT_DELAY_MS;
}

/* ---------- Chấm điểm 1 dự đoán ---------- */
// +3 nếu đúng tỷ số (ưu tiên, độc lập với cửa); +1 nếu đúng cửa; 0 nếu sai.
function scorePrediction(pred, match) {
  if (match.status !== 'finished' || !match.actual_result) return 0;
  // Đúng tỷ số -> +3 (kể cả khi cửa chọn khác với cửa thực)
  if (pred.predicted_score && match.actual_score &&
      pred.predicted_score.trim() === match.actual_score.trim()) {
    return 3;
  }
  // Đúng cửa -> +1
  if (pred.predicted_result === match.actual_result) return 1;
  return 0;
}

/* ---------- Tính bảng xếp hạng ---------- */
function computeLeaderboard(type, weekFilter) {
  const players = readJSON(PLAYERS_FILE).filter(p => p.role === 'player');
  const matches = readJSON(MATCHES_FILE);
  const predictions = readJSON(PREDICTIONS_FILE);
  const matchById = Object.fromEntries(matches.map(m => [m.match_id, m]));

  const scores = {}; // player_id -> { points, exactCount, correctCount }
  for (const p of players) scores[p.id] = { points: 0, exact: 0, correct: 0 };

  for (const pred of predictions) {
    const m = matchById[pred.match_id];
    if (!m || m.status !== 'finished') continue;
    if (type === 'week' && weekFilter && isoWeek(m.kickoff_time) !== weekFilter) continue;
    if (!scores[pred.player_id]) continue;
    const pts = scorePrediction(pred, m);
    scores[pred.player_id].points += pts;
    if (pts === 3) scores[pred.player_id].exact += 1;
    else if (pts === 1) scores[pred.player_id].correct += 1;
  }

  // Chỉ trả TÊN, không lộ ID
  const board = players.map(p => ({
    name: p.name,
    points: scores[p.id].points,
    exact: scores[p.id].exact,
    correct: scores[p.id].correct
  }));
  board.sort((a, b) => b.points - a.points || b.exact - a.exact);
  let rank = 0, prev = null;
  board.forEach((row, i) => {
    if (prev === null || row.points !== prev) { rank = i + 1; prev = row.points; }
    row.rank = rank; // đồng điểm -> cùng hạng
  });
  return board;
}

// Các tuần của World Cup 2026 — tuần tính Thứ 6 -> Thứ 5 tuần sau (giờ VN).
// Key là ngày Thứ 6 đầu mỗi tuần. Giải kéo dài 11/6 - 19/7/2026.
const TOURNAMENT_WEEKS = [
  '2026-06-05', '2026-06-12', '2026-06-19', '2026-06-26',
  '2026-07-03', '2026-07-10', '2026-07-17'
];

// Danh sách tuần cho dropdown BXH: gộp tuần predefine + tuần có trận trong data (phòng khi lịch đổi).
function availableWeeks() {
  const matches = readJSON(MATCHES_FILE);
  const fromData = matches.map(m => isoWeek(m.kickoff_time));
  return [...new Set([...TOURNAMENT_WEEKS, ...fromData])].sort();
}

/* ---------- Middleware ---------- */
function requireLogin(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: 'Chưa đăng nhập' });
  next();
}
function requireAdmin(req, res, next) {
  if (!req.session.user || req.session.user.role !== 'admin')
    return res.status(403).json({ error: 'Chỉ admin được thao tác' });
  next();
}

/* ---------- Chuẩn hóa giờ về GMT+7 (giờ Việt Nam) ---------- */
// Nếu chuỗi đã có timezone (Z hoặc ±hh:mm) -> giữ nguyên (đã rõ thời điểm).
// Nếu là giờ "trần" không offset -> hiểu là giờ VN, gắn +07:00.
function normalizeVN(timeStr) {
  if (!timeStr) return timeStr;
  const s = String(timeStr).trim();
  const hasTZ = /Z$|[+-]\d{2}:?\d{2}$/.test(s);
  if (hasTZ) return s;
  // chấp nhận "YYYY-MM-DDTHH:mm[:ss]" hoặc "YYYY-MM-DD HH:mm[:ss]"
  let core = s.replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(core)) core += ':00';
  return core + '+07:00';
}


const VALID_RESULTS = ['team1', 'draw', 'team2'];
function validateMatch(m, idx) {
  const errs = [];
  if (!m.match_id || typeof m.match_id !== 'string') errs.push(`Trận #${idx}: thiếu match_id`);
  if (!m.team1) errs.push(`Trận #${idx} (${m.match_id}): thiếu team1`);
  if (!m.team2) errs.push(`Trận #${idx} (${m.match_id}): thiếu team2`);
  if (!m.kickoff_time || isNaN(Date.parse(m.kickoff_time)))
    errs.push(`Trận #${idx} (${m.match_id}): kickoff_time không hợp lệ`);
  if (m.status && !['upcoming', 'finished'].includes(m.status))
    errs.push(`Trận #${idx} (${m.match_id}): status phải là upcoming/finished`);
  if (m.actual_result && !VALID_RESULTS.includes(m.actual_result))
    errs.push(`Trận #${idx} (${m.match_id}): actual_result phải là team1/draw/team2`);
  if (m.actual_score && !/^\d{1,2}-\d{1,2}$/.test(m.actual_score.trim()))
    errs.push(`Trận #${idx} (${m.match_id}): actual_score sai định dạng (vd 2-1)`);
  return errs;
}

/* ==================== API ==================== */

// Đăng nhập bằng ID bí mật
app.post('/api/login', (req, res) => {
  const { id } = req.body;
  const players = readJSON(PLAYERS_FILE);
  const user = players.find(p => p.id === String(id || '').trim());
  if (!user) return res.status(401).json({ error: 'ID không tồn tại' });
  req.session.user = { id: user.id, name: user.name, role: user.role };
  res.json({ name: user.name, role: user.role });
});

app.post('/api/logout', (req, res) => { req.session.destroy(() => res.json({ ok: true })); });

app.get('/api/me', (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Chưa đăng nhập' });
  const { name, role } = req.session.user;
  res.json({ name, role });
});

// Danh sách trận (kèm week tính sẵn). Không trả dự đoán người khác.
app.get('/api/matches', requireLogin, (req, res) => {
  const matches = readJSON(MATCHES_FILE).map(m => ({
    ...m,
    week: isoWeek(m.kickoff_time),
    locked: isLocked(m),
    can_enter_result: canEnterResult(m)
  }));
  matches.sort((a, b) => new Date(a.kickoff_time) - new Date(b.kickoff_time));
  res.json({ server_now: new Date().toISOString(), matches });
});

// Dự đoán của chính mình
app.get('/api/predictions/me', requireLogin, (req, res) => {
  const preds = readJSON(PREDICTIONS_FILE).filter(p => p.player_id === req.session.user.id);
  res.json(preds);
});

// Người chơi gửi/sửa dự đoán - khóa theo kickoff_time
app.post('/api/predictions', requireLogin, (req, res) => {
  if (req.session.user.role !== 'player')
    return res.status(403).json({ error: 'Admin không tham gia dự đoán' });
  const { match_id, predicted_result, predicted_score } = req.body;
  const matches = readJSON(MATCHES_FILE);
  const match = matches.find(m => m.match_id === match_id);
  if (!match) return res.status(404).json({ error: 'Không tìm thấy trận' });
  if (isLocked(match))
    return res.status(400).json({ error: 'Trận đã bắt đầu, không thể bình chọn hoặc sửa dự đoán' });
  if (!VALID_RESULTS.includes(predicted_result))
    return res.status(400).json({ error: 'Cửa dự đoán không hợp lệ' });
  const score = (predicted_score || '').trim();
  if (score && !/^\d{1,2}-\d{1,2}$/.test(score))
    return res.status(400).json({ error: 'Tỷ số sai định dạng (vd 2-1)' });

  const preds = readJSON(PREDICTIONS_FILE);
  const i = preds.findIndex(p => p.player_id === req.session.user.id && p.match_id === match_id);
  const entry = {
    player_id: req.session.user.id,
    match_id,
    predicted_result,
    predicted_score: score || null,
    submitted_at: new Date().toISOString()
  };
  if (i >= 0) preds[i] = entry; else preds.push(entry);
  writeJSON(PREDICTIONS_FILE, preds);
  res.json({ ok: true });
});

// BXH
app.get('/api/leaderboard', requireLogin, (req, res) => {
  const type = req.query.type === 'week' ? 'week' : 'season';
  const week = req.query.week || null;
  res.json({
    type,
    week,
    weeks: availableWeeks(),
    board: computeLeaderboard(type, week)
  });
});

/* ---------- Admin ---------- */

// Nhập/sửa kết quả trận (auto-backup trước)
app.post('/api/admin/result', requireAdmin, (req, res) => {
  const { match_id, actual_result, actual_score } = req.body;
  const clear = !actual_result; // không có kết quả -> coi như xóa, đưa về upcoming
  if (actual_result && !VALID_RESULTS.includes(actual_result))
    return res.status(400).json({ error: 'Kết quả không hợp lệ' });
  const score = (actual_score || '').trim();
  if (score && !/^\d{1,2}-\d{1,2}$/.test(score))
    return res.status(400).json({ error: 'Tỷ số sai định dạng (vd 2-1)' });

  const matches = readJSON(MATCHES_FILE);
  const m = matches.find(x => x.match_id === match_id);
  if (!m) return res.status(404).json({ error: 'Không tìm thấy trận' });

  // Chỉ chặn khi NHẬP kết quả mới; xóa kết quả thì luôn cho phép (để sửa lỗi nhập lộn).
  if (!clear && !canEnterResult(m))
    return res.status(400).json({ error: 'Chỉ được nhập kết quả sau khi trận bắt đầu ít nhất 3 giờ (đảm bảo trận đã kết thúc)' });

  backupAll();
  m.actual_result = actual_result || null;
  m.actual_score = score || null;
  m.status = clear ? 'upcoming' : 'finished';
  writeJSON(MATCHES_FILE, matches);
  res.json({ ok: true });
});

// Thêm/sửa 1 trận thủ công
app.post('/api/admin/match', requireAdmin, (req, res) => {
  const m = req.body;
  const errs = validateMatch(m, 0);
  if (errs.length) return res.status(400).json({ error: errs.join('; ') });
  backupAll();
  const matches = readJSON(MATCHES_FILE);
  const i = matches.findIndex(x => x.match_id === m.match_id);
  const entry = {
    match_id: m.match_id,
    round: m.round || '',
    team1: m.team1,
    team2: m.team2,
    kickoff_time: normalizeVN(m.kickoff_time),
    status: m.status || 'upcoming',
    actual_result: m.actual_result || null,
    actual_score: m.actual_score || null
  };
  if (i >= 0) matches[i] = { ...matches[i], ...entry }; else matches.push(entry);
  writeJSON(MATCHES_FILE, matches);
  res.json({ ok: true });
});

// Import JSON trận đấu - validate -> preview hoặc commit (merge theo match_id)
app.post('/api/admin/import', requireAdmin, upload.single('file'), (req, res) => {
  let payload;
  try {
    const raw = req.file ? req.file.buffer.toString('utf8') : req.body.data;
    payload = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) {
    return res.status(400).json({ error: 'File JSON không parse được: ' + e.message });
  }
  if (!Array.isArray(payload))
    return res.status(400).json({ error: 'JSON phải là mảng các trận đấu' });

  const errs = [];
  payload.forEach((m, i) => errs.push(...validateMatch(m, i + 1)));
  if (errs.length) return res.status(400).json({ error: 'Lỗi schema', details: errs });

  const matches = readJSON(MATCHES_FILE);
  const existingIds = new Set(matches.map(m => m.match_id));
  let added = 0, updated = 0;
  payload.forEach(m => { existingIds.has(m.match_id) ? updated++ : added++; });

  // commit=false -> chỉ preview
  if (!req.body.commit || req.body.commit === 'false') {
    return res.json({ preview: true, added, updated, total: payload.length });
  }

  // commit -> backup rồi merge
  backupAll();
  const byId = Object.fromEntries(matches.map(m => [m.match_id, m]));
  payload.forEach(m => {
    byId[m.match_id] = {
      match_id: m.match_id,
      round: m.round || (byId[m.match_id] ? byId[m.match_id].round : ''),
      team1: m.team1,
      team2: m.team2,
      kickoff_time: normalizeVN(m.kickoff_time),
      status: m.status || (m.actual_result ? 'finished' : 'upcoming'),
      actual_result: m.actual_result || null,
      actual_score: m.actual_score || null
    };
  });
  writeJSON(MATCHES_FILE, Object.values(byId));
  res.json({ ok: true, added, updated });
});

// Export toàn bộ data (backup thủ công, tải về máy)
app.get('/api/admin/export', requireAdmin, (req, res) => {
  const bundle = {
    exported_at: new Date().toISOString(),
    players: readJSON(PLAYERS_FILE),
    matches: readJSON(MATCHES_FILE),
    predictions: readJSON(PREDICTIONS_FILE)
  };
  res.setHeader('Content-Disposition', `attachment; filename="worldcup-backup-${Date.now()}.json"`);
  res.setHeader('Content-Type', 'application/json');
  res.send(JSON.stringify(bundle, null, 2));
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));

app.listen(PORT, () => console.log(`World Cup game chạy tại http://localhost:${PORT}`));
