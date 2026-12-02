const crypto = require('crypto');
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 8;
const OMOK_SIZE = 15;
const OMOK_TURN_DEFAULT = 30; // 오목은 한 수에 30초
const maxPlayersOf = (room) => (room.game === 'omok' ? 2 : MAX_PLAYERS);
const MAX_SPECTATORS = 20;
const REQUEST_TIMEOUT_MS = 30000; // 입장 요청·초대에 답을 기다리는 시간
const GRANT_MS = 60000; // 수락 후 실제 입장까지 유효한 시간
// 보드 크기 n×n (방장이 설정)
const SIZE_DEFAULT = 5;
const SIZE_MIN = 3;
const SIZE_MAX = 7;
// 몇 줄 빙고면 승리인지 (방장이 설정, 최대는 보드의 전체 줄 수 2n+2)
const WIN_LINES_DEFAULT = 3;
// 한 사람의 차례 시간 (방장이 방 만들 때 / 대기실에서 설정)
const TURN_SECONDS_DEFAULT = 10;
const TURN_SECONDS_MIN = 5;
const TURN_SECONDS_MAX = 30;
const MAX_WORD_LEN = 20;
const RECONNECT_GRACE_SECONDS = 60; // 연결이 끊긴 플레이어의 자리를 유지하는 시간
const MAX_LOG = 50;
const MAX_PASSWORD_LEN = 20;
const REACTIONS = ['um', 'gg', 'what', 'out', 'honey']; // public/stickers/<id>.webp
// 이모티콘 쿨타임: 한 사람이 이모티콘을 다시 보낼 수 있는 간격 (방장이 방 설정에서 정함, 0이면 제한 없음)
const REACTION_COOLDOWN_DEFAULT = 10;
const REACTION_COOLDOWN_MIN = 0;
const REACTION_COOLDOWN_MAX = 60;
const DEFAULT_RANGE = { min: 1, max: 50 }; // 숫자 모드 기본 범위
const MAX_NUMBER = 999;
const RESULT_SECONDS = 5; // 게임 종료 후 결과를 보여주는 시간 (이후 대기실로 자동 복귀)
const LOBBY_CHAT_MAX = 50; // 방 밖(홈) 채팅 보관 개수
// 채팅 도배 방지: 5초 동안 5개까지는 바로 보낼 수 있고, 넘으면 안내
const CHAT_WINDOW_MS = 5000;
const CHAT_MAX_IN_WINDOW = 5;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));
// 웹폰트를 외부 CDN 없이 직접 제공 (@fontsource 패키지)
app.use('/fonts', express.static(path.join(__dirname, 'node_modules/@fontsource'), { maxAge: '30d' }));

/** @type {Map<string, object>} */
const rooms = new Map();
/** 방 밖(홈·방 찾기 화면) 채팅 */
const lobbyChat = [];
/** 방 밖에서 기다리는 사용자의 닉네임 (socket.id → name). 초대 목록에 사용 */
const waitingNames = new Map();
function waitingUsers() {
  const ids = io.sockets.adapter.rooms.get('browse') || new Set();
  return [...ids].filter((id) => waitingNames.get(id)).map((id) => ({ id, name: waitingNames.get(id) }));
}

/** 방장이 수락·초대한 사람에게 주는 1회용 입장권 */
function makeGrant(room, socketId) {
  const token = crypto.randomBytes(12).toString('hex');
  room.grants.set(token, { socketId, at: Date.now() });
  return token;
}

// ---------- 유틸 ----------
function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * 비교용 정규화: 띄어쓰기(모든 공백)와 대소문자를 무시한다.
 * 예) "살인의 추억" === "살인의추억", "Iron Man" === "ironman"
 */
function norm(value) {
  return String(value).normalize('NFC').replace(/\s+/g, '').toLowerCase();
}

/** n×n 보드의 모든 줄 (가로 n, 세로 n, 대각선 2) */
const linesCache = new Map();
function linesFor(n) {
  if (!linesCache.has(n)) {
    const idx = [...Array(n).keys()];
    const lines = [];
    for (const r of idx) lines.push(idx.map((c) => r * n + c));
    for (const c of idx) lines.push(idx.map((r) => r * n + c));
    lines.push(idx.map((i) => i * n + i));
    lines.push(idx.map((i) => i * n + (n - 1 - i)));
    linesCache.set(n, lines);
  }
  return linesCache.get(n);
}
const maxLines = (n) => 2 * n + 2;

function calledSet(room) {
  return new Set(room.called.map(norm));
}

/** 칸이 모두 체크된 줄의 번호 목록 */
function completedLineIdx(room, board, set) {
  if (!board) return [];
  return linesFor(room.size).flatMap((line, i) => (line.every((idx) => set.has(norm(board[idx]))) ? [i] : []));
}

function cleanName(name) {
  const n = String(name || '').trim().slice(0, 12);
  return n || '플레이어';
}

function cleanPassword(pw) {
  return String(pw ?? '').trim().slice(0, MAX_PASSWORD_LEN);
}

function cleanInt(v, min, max) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function newPlayer(id, name) {
  return {
    id, // 현재 소켓 id (재접속하면 바뀜)
    key: crypto.randomUUID(), // 재접속용 비밀 키 (본인에게만 전달)
    connected: true,
    dropTimer: null,
    name: cleanName(name),
    board: null, // 직접 작성해서 제출해야 준비 완료
    draft: null, // 보드 크기·모드가 바뀌어 다시 작성할 때 채워둘 이전 단어
    finished: false,
    rank: null,
  };
}

// ---------- 방 상태 ----------
function activePlayers(room) {
  return room.players.filter((p) => !p.finished);
}

function publicState(room, forId) {
  const set = calledSet(room);
  const me = room.players.find((p) => p.id === forId);
  const spectating = !me && room.spectators.some((s) => s.id === forId);
  const current = room.players[room.turnIndex];
  const lines = linesFor(room.size);
  return {
    code: room.code,
    hostId: room.hostId,
    hasPassword: !!room.password,
    // 비밀번호 원문은 방장에게만 전달 (설정 화면에 표시)
    password: forId === room.hostId ? room.password : undefined,
    state: room.state,
    mode: room.mode,
    topic: room.topic,
    range: room.range,
    size: room.size,
    turnSeconds: room.turnSeconds,
    reactionCooldown: room.reactionCooldown,
    called: room.called,
    turnPlayerId: room.state === 'playing' && current ? current.id : null,
    // 클라이언트 시계와 무관하도록 남은 시간(ms)으로 전달
    turnMsLeft: room.turnEndsAt ? Math.max(0, room.turnEndsAt - Date.now()) : null,
    // 게임 종료 후 대기실로 자동 복귀까지 남은 시간
    resultMsLeft: room.resultEndsAt ? Math.max(0, room.resultEndsAt - Date.now()) : null,
    linesToWin: room.winLines,
    // 지난 판 단어 (주제 빙고, 대기실에서만)
    lastRound: room.mode === 'word' && room.state === 'lobby' ? room.lastRound || null : null,
    maxPlayers: maxPlayersOf(room),
    game: room.game || 'bingo',
    omok: room.game === 'omok' ? omokPublic(room) : null,
    solo: !!room.solo,
    botLevel: room.botLevel || null,
    spectating,
    allowSpectate: room.allowSpectate,
    allowRequests: room.allowRequests,
    spectators: room.spectators.map((s) => ({ id: s.id, name: s.name })),
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      bot: !!p.bot,
      ready: room.game === 'omok' ? true : !!p.board,
      color: room.game === 'omok' && room.omok ? (room.omok.black === p.id ? 'b' : room.omok.white === p.id ? 'w' : null) : null,
      lines: completedLineIdx(room, p.board, set).length,
      finished: p.finished,
      rank: p.rank,
    })),
    me: me
      ? {
          id: me.id,
          board: me.board,
          draft: me.board ? null : me.draft,
          marked: me.board ? me.board.map((v) => set.has(norm(v))) : [],
          completed: completedLineIdx(room, me.board, set).map((i) => lines[i]),
        }
      : null,
    log: room.log.slice(-30),
  };
}

function broadcast(room) {
  for (const p of room.players) if (!p.bot) io.to(p.id).emit('state', publicState(room, p.id));
  for (const s of room.spectators) io.to(s.id).emit('state', publicState(room, s.id));
  notifyBrowse();
}

// ---------- 방 찾기 ----------
function roomList() {
  const order = { lobby: 0, playing: 1, ended: 2 };
  return [...rooms.values()]
    .filter((r) => !r.solo) // 혼자 하기 방은 목록에 없음
    .map((r) => ({
      // 방 코드는 목록에 노출하지 않고, 목록 입장용 별도 id 만 전달
      id: r.listId,
      locked: !!r.password,
      hostName: r.players.find((p) => p.id === r.hostId)?.name || '',
      count: r.players.length,
      max: maxPlayersOf(r),
      game: r.game || 'bingo',
      spectators: r.spectators.length,
      state: r.state,
      mode: r.mode,
      topic: r.topic,
      size: r.size,
      winLines: r.winLines,
      allowSpectate: r.allowSpectate,
      allowRequests: r.allowRequests,
    }))
    .sort((a, b) => order[a.state] - order[b.state] || b.count - a.count);
}

function browseInfo() {
  const list = roomList();
  return {
    rooms: list,
    online: io.engine.clientsCount, // 현재 사이트 접속자 수
    playing: [...rooms.values()].reduce((n, r) => n + r.players.filter((p) => !p.bot).length, 0), // 방에 들어가 있는 사람 수
  };
}

// 방 목록을 보고 있는 사람들에게 변경 사항 전달 (짧은 시간에 여러 번 바뀌면 한 번만)
let browseTimer = null;
function notifyBrowse() {
  if (browseTimer) return;
  browseTimer = setTimeout(() => {
    browseTimer = null;
    io.to('browse').emit('rooms', browseInfo());
  }, 300);
}

// extra: 채팅·이모티콘은 말풍선으로 그리도록 누가 보냈는지 함께 기록 ({ chat: { from, name, msg } } / { sticker: { from, name, id } })
function addLog(room, text, extra) {
  room.log.push({ t: Date.now(), text, ...(extra || {}) });
  if (room.log.length > MAX_LOG) room.log.splice(0, room.log.length - MAX_LOG);
}

function clearTurnTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
  room.turnEndsAt = null;
}

// ---------- 오목 ----------
function omokPublic(room) {
  const o = room.omok;
  if (!o) return { size: OMOK_SIZE, stones: '.'.repeat(OMOK_SIZE * OMOK_SIZE), black: null, white: null, last: null, winLine: null, moves: 0 };
  return { size: o.size, stones: o.stones.join(''), black: o.black, white: o.white, last: o.last, winLine: o.winLine, moves: o.moves };
}
/** idx에 놓은 돌로 5개 이상 이어졌으면 그 줄(칸 번호들)을 돌려줌 */
function omokFive(o, idx) {
  const n = o.size, c = o.stones[idx];
  const r0 = Math.floor(idx / n), c0 = idx % n;
  for (const [dr, dc] of [[0, 1], [1, 0], [1, 1], [1, -1]]) {
    const line = [idx];
    for (const sgn of [1, -1]) {
      let r = r0 + dr * sgn, cc = c0 + dc * sgn;
      while (r >= 0 && r < n && cc >= 0 && cc < n && o.stones[r * n + cc] === c) {
        line.push(r * n + cc); r += dr * sgn; cc += dc * sgn;
      }
    }
    if (line.length >= 5) return line.sort((a, b) => a - b);
  }
  return null;
}
function startOmok(room) {
  const [a, b] = room.players;
  // 첫 판은 무작위, 이후엔 흑·백을 번갈아
  let black = Math.random() < 0.5 ? a : b;
  if (room.lastBlack) black = room.lastBlack === a.id ? b : a;
  const white = black === a ? b : a;
  room.lastBlack = black.id;
  room.omok = { size: OMOK_SIZE, stones: Array(OMOK_SIZE * OMOK_SIZE).fill('.'), black: black.id, white: white.id, last: null, winLine: null, moves: 0 };
  room.state = 'playing';
  room.called = [];
  for (const p of room.players) { p.finished = false; p.rank = null; }
  room.turnIndex = room.players.indexOf(black);
  addLog(room, `게임 시작! 오목 · 흑: ${black.name} · 백: ${white.name}`);
  startTurnTimer(room);
}
function endOmok(room, winner, reason) {
  clearTurnTimer(room);
  room.state = 'ended';
  for (const p of room.players) {
    p.finished = true;
    p.rank = winner ? (p === winner ? 1 : 2) : 1;
  }
  addLog(room, winner ? `🏁 ${winner.name}님 승리!${reason ? ` (${reason})` : ''}` : '🏁 무승부! 판이 가득 찼어요.');
  room.resultEndsAt = Date.now() + RESULT_SECONDS * 1000;
  clearTimeout(room.resultTimer);
  room.resultTimer = setTimeout(() => {
    if (rooms.get(room.code) === room && room.state === 'ended') { resetToLobby(room); broadcast(room); }
  }, RESULT_SECONDS * 1000);
}
function omokNext(room) {
  room.turnIndex = (room.turnIndex + 1) % room.players.length;
  startTurnTimer(room);
}

function omokPlace(room, p, i) {
  const o = room.omok;
  const c = o.black === p.id ? 'b' : 'w';
  o.stones[i] = c;
  o.last = i;
  o.moves++;
  const line = omokFive(o, i);
  if (line) { o.winLine = line; endOmok(room, p, '오목 완성'); }
  else if (!o.stones.includes('.')) endOmok(room, null);
  else omokNext(room);
}
/**
 * 오목 컴퓨터: 빈 칸마다 「내가 두면 얼마나 이어지나(공격)」와 「상대가 두면 얼마나 이어지나(수비)」를 점수로 매겨 고름
 * - 쉬움: 돌 근처에서 점수를 약하게 보고 자주 엉뚱한 수
 * - 보통: 공격·수비를 보지만 가끔 놓침
 * - 어려움: 공격·수비 모두 끝까지 계산 (4목·열린 3목을 꼭 막음)
 */
function omokBotPick(room, bot) {
  const o = room.omok, n = o.size;
  const me = o.black === bot.id ? 'b' : 'w', op = me === 'b' ? 'w' : 'b';
  const empty = [];
  for (let i = 0; i < n * n; i++) if (o.stones[i] === '.') empty.push(i);
  if (o.moves === 0) return Math.floor(n / 2) * n + Math.floor(n / 2);
  // 돌 주변 2칸 이내만 후보
  const near = empty.filter((i) => {
    const r = Math.floor(i / n), c = i % n;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
      const rr = r + dr, cc = c + dc;
      if (rr >= 0 && rr < n && cc >= 0 && cc < n && o.stones[rr * n + cc] !== '.') return true;
    }
    return false;
  });
  const cand = near.length ? near : empty;
  const lineScore = (i, color) => {
    const r0 = Math.floor(i / n), c0 = i % n;
    let total = 0;
    for (const [dr, dc] of [[0, 1], [1, 0], [1, 1], [1, -1]]) {
      let cnt = 1, open = 0;
      for (const sgn of [1, -1]) {
        let r = r0 + dr * sgn, c = c0 + dc * sgn;
        while (r >= 0 && r < n && c >= 0 && c < n && o.stones[r * n + c] === color) { cnt++; r += dr * sgn; c += dc * sgn; }
        if (r >= 0 && r < n && c >= 0 && c < n && o.stones[r * n + c] === '.') open++;
      }
      if (cnt >= 5) total += 1e6;
      else if (cnt === 4) total += open === 2 ? 1e5 : open === 1 ? 1e4 : 0;
      else if (cnt === 3) total += open === 2 ? 5e3 : open === 1 ? 400 : 0;
      else if (cnt === 2) total += open === 2 ? 200 : open === 1 ? 40 : 0;
      else total += open * 5;
    }
    return total;
  };
  const lvl = room.botLevel;
  if (lvl === 'easy' && Math.random() < 0.45) return cand[Math.floor(Math.random() * cand.length)];
  if (lvl === 'normal' && Math.random() < 0.12) return cand[Math.floor(Math.random() * cand.length)];
  const defW = lvl === 'hard' ? 0.95 : lvl === 'normal' ? 0.8 : 0.4;
  let best = [], bestScore = -Infinity;
  for (const i of cand) {
    const sc = lineScore(i, me) + lineScore(i, op) * defW + Math.random() * (lvl === 'hard' ? 1 : 30);
    if (sc > bestScore) { bestScore = sc; best = [i]; } else if (sc === bestScore) best.push(i);
  }
  return best[Math.floor(Math.random() * best.length)];
}

// ---------- 혼자 하기: 컴퓨터 플레이어 ----------
const BOT_NAMES = ['젤리봇', '말랑봇', '통통봇'];
const BOT_LEVELS = { easy: '쉬움', normal: '보통', hard: '어려움' };
function randomBoard(room) {
  const { min, max } = room.range;
  const pool = [];
  for (let v = min; v <= max; v++) pool.push(String(v));
  return shuffle(pool).slice(0, room.size * room.size);
}
function fillBotBoards(room) {
  if (room.game === 'omok') return;
  for (const p of room.players) if (p.bot) p.board = randomBoard(room);
}
/**
 * 컴퓨터가 부를 값 고르기
 * - 쉬움: 아무거나
 * - 보통: 내 줄을 채우는 쪽을 주로 고르되 가끔 실수
 * - 어려움: 내 줄이 가장 많이 차는 값, 같으면 상대 보드에 덜 도움이 되는 값
 */
function botPick(room, bot) {
  const options = callableValues(room, bot);
  if (!options.length) return undefined;
  const lvl = room.botLevel;
  if (lvl === 'easy' || (lvl === 'normal' && Math.random() < 0.3)) return options[Math.floor(Math.random() * options.length)];
  const set = calledSet(room);
  const lines = linesFor(room.size);
  const gain = (board, value) => {
    const idx = board.findIndex((v) => norm(v) === norm(value));
    if (idx === -1) return 0;
    let g = 0;
    for (const line of lines) {
      if (!line.includes(idx)) continue;
      const have = line.filter((i) => set.has(norm(board[i]))).length;
      g += have === line.length - 1 ? 100 : (have + 1) ** 2; // 줄 완성이면 크게
    }
    return g;
  };
  const others = room.players.filter((p) => p !== bot && !p.finished && p.board);
  let best = [], bestScore = -Infinity;
  for (const v of options) {
    let score = gain(bot.board, v);
    if (lvl === 'hard') score -= others.reduce((n, p) => n + gain(p.board, v), 0) * 0.35;
    if (score > bestScore) { bestScore = score; best = [v]; } else if (score === bestScore) best.push(v);
  }
  return best[Math.floor(Math.random() * best.length)];
}

/** 플레이어가 부를 수 있는 값: 자기 보드에서 아직 불리지 않은 것 (숫자·주제 모드 공통) */
function callableValues(room, player) {
  const set = calledSet(room);
  return (player.board || []).filter((v) => !set.has(norm(v)));
}

function startTurnTimer(room) {
  clearTurnTimer(room);
  room.turnEndsAt = Date.now() + room.turnSeconds * 1000;
  const cur = room.players[room.turnIndex];
  if (room.game === 'omok' && cur?.bot) {
    const think = 700 + Math.random() * 900;
    room.timer = setTimeout(() => {
      if (room.state !== 'playing' || room.players[room.turnIndex] !== cur) return;
      omokPlace(room, cur, omokBotPick(room, cur));
      broadcast(room);
    }, think);
    return;
  }
  if (room.game === 'omok') {
    room.timer = setTimeout(() => {
      if (room.state !== 'playing' || room.players[room.turnIndex] !== cur) return;
      addLog(room, `⏰ ${cur.name}님 시간 초과 — 차례가 넘어갑니다`);
      omokNext(room);
      broadcast(room);
    }, room.turnSeconds * 1000);
    return;
  }
  if (cur?.bot) {
    const think = 900 + Math.random() * 1300; // 0.9~2.2초 생각
    room.timer = setTimeout(() => {
      if (room.state !== 'playing' || room.players[room.turnIndex] !== cur) return;
      const value = botPick(room, cur);
      if (value === undefined) { nextTurn(room); broadcast(room); return; }
      doCall(room, value);
    }, think);
    return;
  }
  room.timer = setTimeout(() => {
    // 시간 초과 시 부를 수 있는 값 중 무작위로 자동 호출
    const current = room.players[room.turnIndex];
    if (room.state !== 'playing' || !current) return;
    const options = callableValues(room, current);
    if (!options.length) { nextTurn(room); broadcast(room); return; }
    const value = options[Math.floor(Math.random() * options.length)];
    addLog(room, `⏰ ${current.name}님 시간 초과 — 자동 호출`);
    doCall(room, value);
  }, room.turnSeconds * 1000);
}

/** fromIndex 다음 사람 중 아직 끝나지 않았고 부를 값이 남은 사람에게 차례. 없으면 false */
function advanceTurn(room, fromIndex) {
  const n = room.players.length;
  for (let step = 1; step <= n; step++) {
    const idx = (fromIndex + step) % n;
    const p = room.players[idx];
    if (!p.finished && callableValues(room, p).length) {
      room.turnIndex = idx;
      return true;
    }
  }
  return false;
}

/** 다음 차례로 넘기고 타이머 시작. 부를 수 있는 사람이 없으면 게임 종료 */
function nextTurn(room, fromIndex = room.turnIndex) {
  if (advanceTurn(room, fromIndex)) startTurnTimer(room);
  else endGame(room);
}

function endGame(room) {
  clearTurnTimer(room);
  room.state = 'ended';
  // 남은 사람: 완성한 줄이 많은 순으로 이어서 순위 (줄 수가 같으면 공동 순위)
  const set = calledSet(room);
  const rest = activePlayers(room)
    .map((p) => ({ p, lines: completedLineIdx(room, p.board, set).length }))
    .sort((a, b) => b.lines - a.lines);
  const base = room.players.filter((p) => p.finished).length;
  rest.forEach((x, i) => {
    x.p.finished = true;
    x.p.rank = i > 0 && x.lines === rest[i - 1].lines ? rest[i - 1].p.rank : base + i + 1;
  });
  // 주제 빙고: 이번 판에 각자 쓴 단어를 남겨 다음 판 준비 때 참고할 수 있게 함
  if (room.mode === 'word') {
    room.lastRound = {
      topic: room.topic,
      called: [...room.called],
      boards: room.players.filter((p) => p.board).map((p) => ({ id: p.id, name: p.name, rank: p.rank, words: [...p.board] })),
    };
  }
  if (rest.length === 1) addLog(room, `🏁 게임 종료! 마지막까지 남은 플레이어: ${rest[0].p.name}`);
  else addLog(room, '🏁 게임 종료!');
  // 잠시 결과를 보여준 뒤 같은 인원 그대로 대기실로
  room.resultEndsAt = Date.now() + RESULT_SECONDS * 1000;
  clearTimeout(room.resultTimer);
  room.resultTimer = setTimeout(() => {
    if (rooms.get(room.code) === room && room.state === 'ended') { resetToLobby(room); broadcast(room); }
  }, RESULT_SECONDS * 1000);
}

/**
 * 대기실로: 인원·방 설정은 유지, 게임 기록 초기화.
 * 숫자 모드는 보드를 새로 작성, 주제 모드는 이전 판 단어를 그대로 유지(바로 다시 시작 가능).
 */
function resetToLobby(room) {
  clearTimeout(room.resultTimer);
  room.resultTimer = null;
  room.resultEndsAt = null;
  clearTurnTimer(room);
  room.state = 'lobby';
  room.called = [];
  if (room.game === 'omok') room.omok = null;
  for (const p of room.players) {
    p.finished = false;
    p.rank = null;
    if (room.mode === 'number') p.board = null;
  }
  if (room.solo) fillBotBoards(room);
  addLog(room, room.mode === 'number'
    ? '대기실로 돌아왔습니다. 보드를 새로 작성해 준비하세요.'
    : '대기실로 돌아왔습니다. 이전 판 단어가 그대로 있어요. (수정 가능)');
}

/** 목표 줄 수 이상 완성한 사람을 자동으로 빙고 처리. 같은 호출에서 동시에 완성하면 공동 순위 */
function checkWinners(room) {
  const set = calledSet(room);
  const winners = activePlayers(room).filter((p) => completedLineIdx(room, p.board, set).length >= room.winLines);
  if (winners.length) {
    const rank = room.players.filter((p) => p.finished).length + 1;
    for (const p of winners) { p.finished = true; p.rank = rank; }
    addLog(room, `🎉 ${winners.map((p) => p.name).join(', ')} — ${rank}등 빙고!`);
  }
  if (activePlayers(room).length <= 1) { endGame(room); return true; }
  return false;
}

function doCall(room, value) {
  const caller = room.players[room.turnIndex];
  room.called.push(value);
  addLog(room, `${caller.name}: ${value}`, { call: true });
  if (!checkWinners(room)) nextTurn(room);
  broadcast(room);
}

/** 방이 사라질 때 남은 관전자들을 내보냄 */
function closeRoom(room) {
  clearTurnTimer(room);
  clearTimeout(room.resultTimer);
  rooms.delete(room.code);
  for (const s of room.spectators) io.to(s.id).emit('left', '플레이어가 모두 나가서 방이 닫혔습니다.');
  room.spectators = [];
  notifyBrowse();
}

function removePlayer(room, socketId) {
  const idx = room.players.findIndex((p) => p.id === socketId);
  if (idx === -1) return;
  const [left] = room.players.splice(idx, 1);
  if (left.dropTimer) clearTimeout(left.dropTimer);
  addLog(room, `${left.name}님이 나갔습니다.`);

  if (room.players.length === 0 || room.players.every((p) => p.bot)) return closeRoom(room);
  if (room.hostId === socketId) {
    room.hostId = room.players[0].id;
    addLog(room, `${room.players[0].name}님이 새 방장이 되었습니다.`);
  }

  if (room.state === 'playing' && room.game === 'omok') {
    endOmok(room, room.players[0], `${left.name}님이 나가서`);
    broadcast(room);
    return;
  }
  if (room.state === 'playing') {
    const wasTurn = idx === room.turnIndex;
    if (idx < room.turnIndex) room.turnIndex--;
    if (activePlayers(room).length <= 1) {
      endGame(room);
    } else if (wasTurn) {
      nextTurn(room, (room.turnIndex - 1 + room.players.length) % room.players.length);
    }
  }
  broadcast(room);
}

/** 단어 보드 검증. 오류 메시지 또는 정리된 배열 반환 */
function validateWords(words, cells) {
  if (!Array.isArray(words) || words.length !== cells) return { error: `${cells}칸을 모두 채워야 합니다.` };
  const cleaned = words.map((w) => String(w ?? '').trim().replace(/\s+/g, ' '));
  if (cleaned.some((w) => !w)) return { error: '빈 칸이 있습니다.' };
  if (cleaned.some((w) => w.length > MAX_WORD_LEN)) return { error: `단어는 ${MAX_WORD_LEN}자 이하여야 합니다.` };
  const seen = new Map();
  for (const w of cleaned) {
    const k = norm(w);
    if (seen.has(k)) return { error: `중복된 단어가 있습니다: "${seen.get(k)}" / "${w}"` };
    seen.set(k, w);
  }
  return { words: cleaned };
}

/** 숫자 보드 검증: 범위 안의 서로 다른 정수 n×n 개 */
function validateNumbers(nums, range, cells) {
  if (!Array.isArray(nums) || nums.length !== cells) return { error: `${cells}칸을 모두 채워야 합니다.` };
  if (nums.some((v) => String(v ?? '').trim() === '')) return { error: '빈 칸이 있습니다.' };
  const list = nums.map((v) => Number(String(v).trim()));
  if (list.some((n) => !Number.isInteger(n) || n < range.min || n > range.max)) {
    return { error: `${range.min}~${range.max} 사이의 정수만 쓸 수 있습니다.` };
  }
  if (new Set(list).size !== cells) return { error: '같은 숫자를 두 번 쓸 수 없습니다.' };
  return { nums: list };
}

function cleanRange(r, cells) {
  const min = Math.floor(Number(r?.min));
  const max = Math.floor(Number(r?.max));
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { error: '숫자 범위를 입력하세요.' };
  if (min < 1 || max > MAX_NUMBER) return { error: `범위는 1~${MAX_NUMBER} 안에서 정할 수 있습니다.` };
  if (max - min + 1 < cells) return { error: `범위 안에 숫자가 ${cells}개 이상 있어야 합니다.` };
  return { range: { min, max } };
}

/** 보드를 다시 작성해야 할 때: 주제 모드 단어는 초안으로 남겨둠 */
function clearBoards(room) {
  for (const p of room.players) {
    if (p.board && room.mode === 'word') p.draft = p.board;
    p.board = null;
  }
  if (room.solo) fillBotBoards(room); // 컴퓨터는 바로 다시 준비
}

// ---------- 소켓 이벤트 ----------
io.on('connection', (socket) => {
  let room = null; // 플레이어 또는 관전자로 들어가 있는 방

  const fail = (msg) => socket.emit('errorMsg', msg);
  const ackOf = (ack) => (typeof ack === 'function' ? ack : () => {});
  const me = () => room && room.players.find((p) => p.id === socket.id);
  const spec = () => room && room.spectators.find((s) => s.id === socket.id);
  // 지금 실제로 어떤 방의 플레이어·관전자인지 (강퇴·방 닫힘 후엔 false)
  const inAnyRoom = () => !!(room && rooms.get(room.code) === room && (me() || spec()));
  const sendSession = (p) => {
    socket.leave('browse');
    socket.emit('session', { code: room.code, key: p.key });
  };

  notifyBrowse(); // 접속자 수 갱신

  // 홈·방 찾기 화면 구독 (방 목록 + 방 밖 채팅)
  socket.on('browse', ({ name } = {}) => {
    if (inAnyRoom()) return;
    room = null;
    if (name) waitingNames.set(socket.id, cleanName(name));
    socket.join('browse');
    socket.emit('rooms', browseInfo());
    socket.emit('lobbyChatHistory', lobbyChat);
  });
  socket.on('unbrowse', () => socket.leave('browse'));
  // 닉네임 등록 (초대받을 수 있도록)
  socket.on('setName', (name) => {
    const n = String(name || '').trim().slice(0, 12);
    if (n) waitingNames.set(socket.id, n); else waitingNames.delete(socket.id);
  });

  // 채팅 속도 제한 (방 안·방 밖 공통). 넘으면 false
  const chatTimes = [];
  const chatAllowed = () => {
    const now = Date.now();
    while (chatTimes.length && now - chatTimes[0] > CHAT_WINDOW_MS) chatTimes.shift();
    if (chatTimes.length >= CHAT_MAX_IN_WINDOW) return false;
    chatTimes.push(now);
    return true;
  };
  const SLOW_DOWN = '채팅을 너무 빨리 보내고 있어요. 잠시 후 다시 보내 주세요.';

  // 방 밖 채팅: 닉네임만 있으면 게임을 하지 않아도 대화 가능
  socket.on('lobbyChat', ({ name, text } = {}, ack) => {
    const reply = ackOf(ack);
    if (inAnyRoom()) return reply({ ok: false });
    const t = String(text || '').trim().slice(0, 100);
    const n = String(name || '').trim().slice(0, 12);
    if (!t || !n) return reply({ ok: false });
    if (!chatAllowed()) return reply({ ok: false, error: SLOW_DOWN });
    reply({ ok: true });
    const now = Date.now();
    const msg = { name: n, text: t, t: now };
    lobbyChat.push(msg);
    if (lobbyChat.length > LOBBY_CHAT_MAX) lobbyChat.shift();
    io.to('browse').emit('lobbyChat', msg);
  });

  // 방에 플레이어로 속한 상태에서만 실행되는 핸들러 (다른 창에 자리를 넘긴 소켓 등은 무시)
  const inRoom = (fn) => (...args) => {
    if (!room || !me()) return;
    fn(...args);
  };

  // 혼자 하기: 컴퓨터 1~3명과 숫자 빙고 (목록에 안 보이는 방)
  socket.on('createSolo', ({ name, bots, level, game } = {}) => {
    if (inAnyRoom()) return fail('이미 방에 참여 중입니다.');
    const code = makeCode();
    const n = SIZE_DEFAULT;
    const isOmok = game === 'omok';
    const count = isOmok ? 1 : cleanInt(bots, 1, 3) ?? 1;
    room = {
      code,
      listId: crypto.randomBytes(8).toString('hex'),
      solo: true,
      game: isOmok ? 'omok' : 'bingo',
      botLevel: BOT_LEVELS[level] ? level : 'normal',
      password: '',
      hostId: socket.id,
      state: 'lobby',
      mode: 'number',
      topic: '',
      size: n,
      winLines: Math.min(WIN_LINES_DEFAULT, maxLines(n)),
      range: { min: 1, max: Math.max(DEFAULT_RANGE.max, n * n * 2) },
      turnSeconds: isOmok ? OMOK_TURN_DEFAULT : TURN_SECONDS_DEFAULT,
      reactionCooldown: REACTION_COOLDOWN_DEFAULT,
      allowSpectate: false,
      allowRequests: false,
      grants: new Map(),
      banned: new Set(),
      players: [],
      spectators: [],
      called: [],
      turnIndex: 0,
      turnEndsAt: null,
      timer: null,
      log: [],
    };
    rooms.set(code, room);
    const p = newPlayer(socket.id, name);
    room.players.push(p);
    for (let i = 0; i < count; i++) {
      const b = newPlayer(`bot:${code}:${i}`, BOT_NAMES[i]);
      b.bot = true;
      room.players.push(b);
    }
    fillBotBoards(room);
    socket.join(code);
    sendSession(p);
    addLog(room, isOmok ? `혼자 하기 · 오목 · 컴퓨터 (${BOT_LEVELS[room.botLevel]})` : `혼자 하기 · 컴퓨터 ${count}명 (${BOT_LEVELS[room.botLevel]})`);
    broadcast(room);
  });

  socket.on('createRoom', ({ name, password, turnSeconds, size, winLines, allowSpectate = true, allowRequests = true, game } = {}) => {
    const isOmok = game === 'omok';
    if (inAnyRoom()) return fail('이미 방에 참여 중입니다.');
    const code = makeCode();
    const n = cleanInt(size, SIZE_MIN, SIZE_MAX) ?? SIZE_DEFAULT;
    room = {
      code,
      listId: crypto.randomBytes(8).toString('hex'),
      password: cleanPassword(password),
      hostId: socket.id,
      state: 'lobby',
      game: isOmok ? 'omok' : 'bingo',
      mode: 'number', // 'number' | 'word'
      topic: '',
      size: n,
      winLines: cleanInt(winLines, 1, maxLines(n)) ?? Math.min(WIN_LINES_DEFAULT, maxLines(n)),
      range: { min: 1, max: Math.max(DEFAULT_RANGE.max, n * n * 2) },
      turnSeconds: cleanInt(turnSeconds, TURN_SECONDS_MIN, TURN_SECONDS_MAX) ?? (isOmok ? OMOK_TURN_DEFAULT : TURN_SECONDS_DEFAULT),
      reactionCooldown: REACTION_COOLDOWN_DEFAULT, // 초
      allowSpectate: !!allowSpectate, // 관전 허용
      allowRequests: !!allowRequests, // 입장 요청 허용
      grants: new Map(), // 수락·초대로 받은 1회용 입장권
      banned: new Set(), // 강퇴된 소켓
      players: [],
      spectators: [],
      called: [],
      turnIndex: 0,
      turnEndsAt: null,
      timer: null,
      log: [],
    };
    rooms.set(code, room);
    const p = newPlayer(socket.id, name);
    room.players.push(p);
    socket.join(code);
    sendSession(p);
    addLog(room, isOmok ? `${cleanName(name)}님이 오목 방을 만들었습니다.` : `${cleanName(name)}님이 방을 만들었습니다. (${n}×${n}, ${room.winLines}빙고 승리)`);
    broadcast(room);
  });

  // 입장: 코드(code) 또는 방 찾기 목록의 id(roomId) 중 하나로. spectate: true 면 관전
  // grant: 방장이 입장 요청을 수락했거나 초대해서 받은 입장권 → 비밀번호·인원·진행 중 제한 없이 입장
  //        (대기실이고 자리가 있으면 플레이어, 아니면 관전자)
  socket.on('joinRoom', ({ code, roomId, name, password, spectate, grant } = {}, ack) => {
    { const t = code ? rooms.get(String(code).toUpperCase()) : [...rooms.values()].find((r) => r.listId === String(roomId)); if (t?.solo) { const msg = '혼자 하기 방에는 들어갈 수 없어요.'; fail(msg); return ackOf(ack)({ ok: false, error: msg }); } }
    const reply = ackOf(ack);
    const reject = (error, extra = {}) => { if (!extra.needPassword) fail(error); reply({ ok: false, error, ...extra }); };
    if (inAnyRoom()) return reject('이미 방에 참여 중입니다.');
    room = null;
    const target = roomId
      ? [...rooms.values()].find((r) => r.listId === String(roomId))
      : rooms.get(String(code || '').trim().toUpperCase());
    if (!target) return reject('방을 찾을 수 없습니다.');
    if (target.banned.has(socket.id)) return reject('이 방에서 강퇴되어 들어갈 수 없어요.');
    const g = grant && target.grants.get(String(grant));
    const granted = g && g.socketId === socket.id && Date.now() - g.at < GRANT_MS;
    if (grant && !granted) return reject('입장 허가가 만료되었어요. 다시 요청해 주세요.');
    if (granted) {
      target.grants.delete(String(grant));
      spectate = !(target.state === 'lobby' && target.players.length < maxPlayersOf(target));
    } else if (spectate) {
      if (!target.allowSpectate) return reject('이 방은 관전을 허용하지 않아요.');
      if (target.spectators.length >= MAX_SPECTATORS) return reject(`관전 인원이 가득 찼습니다. (최대 ${MAX_SPECTATORS}명)`);
    } else {
      if (target.state !== 'lobby') return reject(target.allowSpectate ? '이미 게임이 진행 중입니다. 「관전」으로 들어갈 수 있어요.' : '이미 게임이 진행 중입니다.');
      if (target.players.length >= maxPlayersOf(target)) return reject(target.game === 'omok' ? (target.allowSpectate ? '오목은 2명까지예요. 「관전」으로 들어갈 수 있어요.' : '오목은 2명까지예요.') : `방이 가득 찼습니다. (최대 ${MAX_PLAYERS}명)`);
    }
    // 비밀번호는 방 찾기 목록(roomId)으로 들어올 때만 확인.
    // 코드는 목록에 공개되지 않으므로, 코드를 아는 사람은 초대받은 것으로 보고 바로 입장.
    if (!granted && target.password && roomId) {
      if (password == null || password === '') return reject('비밀번호가 필요한 방입니다.', { needPassword: true });
      if (String(password).trim() !== target.password) {
        return reject('비밀번호가 틀렸습니다.', { needPassword: true, wrong: true });
      }
    }
    reply({ ok: true, spectate: !!spectate });
    room = target;
    socket.leave('browse');
    socket.join(room.code);
    if (spectate) {
      room.spectators.push({ id: socket.id, name: cleanName(name) });
      addLog(room, `👀 ${cleanName(name)}님이 관전을 시작했습니다.`);
    } else {
      const p = newPlayer(socket.id, name);
      room.players.push(p);
      sendSession(p);
      addLog(room, `${cleanName(name)}님이 입장했습니다.`);
    }
    broadcast(room);
  });

  // ---------- 입장 요청 (방 밖 사용자 → 방장) ----------
  const myRequests = new Map(); // roomCode → timer
  socket.on('requestJoin', ({ roomId, name } = {}, ack) => {
    const reply = ackOf(ack);
    if (inAnyRoom()) return reply({ ok: false, error: '이미 방에 참여 중입니다.' });
    const target = [...rooms.values()].find((r) => r.listId === String(roomId));
    if (!target) return reply({ ok: false, error: '방을 찾을 수 없습니다.' });
    if (!target.allowRequests) return reply({ ok: false, error: '이 방은 입장 요청을 받지 않아요.' });
    if (target.banned.has(socket.id)) return reply({ ok: false, error: '이 방에서 강퇴되어 들어갈 수 없어요.' });
    if (myRequests.has(target.code)) return reply({ ok: false, error: '이미 요청을 보냈어요. 방장의 답을 기다려 주세요.' });
    const n = cleanName(name);
    const timer = setTimeout(() => {
      myRequests.delete(target.code);
      io.to(target.hostId).emit('joinRequestCancel', { reqId: socket.id });
      socket.emit('requestResult', { ok: false, reason: 'timeout' });
    }, REQUEST_TIMEOUT_MS);
    myRequests.set(target.code, timer);
    target.pendingRequests = target.pendingRequests || new Map();
    target.pendingRequests.set(socket.id, { name: n, cancel: () => { clearTimeout(timer); myRequests.delete(target.code); } });
    io.to(target.hostId).emit('joinRequest', { reqId: socket.id, name: n, playing: target.state !== 'lobby' });
    reply({ ok: true });
  });

  // 방장: 입장 요청 수락 / 거절
  socket.on('answerRequest', ({ reqId, accept } = {}) => {
    if (!room || !me() || room.hostId !== socket.id) return;
    const req = room.pendingRequests?.get(reqId);
    if (!req) return fail('이미 취소된 요청이에요.');
    room.pendingRequests.delete(reqId);
    req.cancel();
    if (!accept) {
      io.to(reqId).emit('requestResult', { ok: false, reason: 'declined' });
      return;
    }
    const grant = makeGrant(room, reqId);
    io.to(reqId).emit('requestResult', { ok: true, roomId: room.listId, grant });
  });

  // ---------- 초대 (방장 → 방 밖 사용자) ----------
  socket.on('waitingUsers', (_, ack) => {
    const reply = ackOf(ack);
    if (!room || !me() || room.hostId !== socket.id) return reply({ ok: false });
    reply({ ok: true, users: waitingUsers().filter((u) => !room.banned.has(u.id)) });
  });
  socket.on('invite', ({ targetId } = {}, ack) => {
    const reply = ackOf(ack);
    if (!room || !me() || room.hostId !== socket.id) return reply({ ok: false });
    if (!waitingUsers().some((u) => u.id === targetId)) return reply({ ok: false, error: '그 사용자는 지금 초대할 수 없어요.' });
    if (room.banned.has(targetId)) return reply({ ok: false, error: '강퇴한 사용자는 초대할 수 없어요.' });
    const grant = makeGrant(room, targetId);
    io.to(targetId).emit('invited', {
      fromId: socket.id, hostName: me().name, roomId: room.listId, grant,
      mode: room.mode, topic: room.topic, playing: room.state !== 'lobby',
    });
    reply({ ok: true });
  });
  // 초대받은 사람이 거절하면 방장에게 알림
  socket.on('declineInvite', ({ fromId } = {}) => {
    const n = waitingNames.get(socket.id) || '상대방';
    io.to(fromId).emit('errorMsg', `${n}님이 초대를 거절했어요.`);
  });

  // ---------- 강퇴 (방장) ----------
  socket.on('kick', ({ targetId } = {}, ack) => {
    const reply = ackOf(ack);
    if (!room || !me() || room.hostId !== socket.id) return reply({ ok: false });
    if (targetId === socket.id) return reply({ ok: false, error: '자기 자신은 강퇴할 수 없어요.' });
    if (room.players.find((x) => x.id === targetId)?.bot) return reply({ ok: false, error: '컴퓨터는 강퇴할 수 없어요.' });
    const r = room;
    const p = r.players.find((x) => x.id === targetId);
    const s = r.spectators.find((x) => x.id === targetId);
    if (!p && !s) return reply({ ok: false, error: '방에 없는 사용자예요.' });
    r.banned.add(targetId);
    const target = io.sockets.sockets.get(targetId);
    target?.leave(r.code);
    io.to(targetId).emit('kicked', '방장에 의해 강퇴되었어요.');
    if (p) {
      addLog(r, `🚫 ${p.name}님이 강퇴되었습니다.`);
      if (p.dropTimer) clearTimeout(p.dropTimer);
      removePlayer(r, targetId); // 로그 "나갔습니다" 포함, broadcast
    } else {
      r.spectators = r.spectators.filter((x) => x !== s);
      addLog(r, `🚫 관전자 ${s.name}님이 강퇴되었습니다.`);
      broadcast(r);
    }
    reply({ ok: true });
  });

  // 관전자 → 플레이어로 참가 (대기실에서 자리가 있을 때)
  socket.on('joinAsPlayer', (_, ack) => {
    const reply = ackOf(ack);
    const s = spec();
    if (!s) return reply({ ok: false });
    if (room.state !== 'lobby') return reply({ ok: false, error: '게임이 끝나고 대기실에서 참가할 수 있어요.' });
    if (room.players.length >= maxPlayersOf(room)) return reply({ ok: false, error: '방이 가득 찼습니다.' });
    room.spectators = room.spectators.filter((x) => x !== s);
    const p = newPlayer(socket.id, s.name);
    room.players.push(p);
    sendSession(p);
    addLog(room, `${p.name}님이 게임에 참가했습니다.`);
    reply({ ok: true });
    broadcast(room);
  });

  // 새로고침·일시적 연결 끊김 후 원래 자리로 복귀 (플레이어만)
  socket.on('resume', ({ code, key } = {}, ack) => {
    const reply = ackOf(ack);
    if (inAnyRoom()) return reply({ ok: true });
    const target = rooms.get(String(code || '').toUpperCase());
    const p = target && target.players.find((x) => x.key === key);
    if (!p) return reply({ ok: false });

    // 같은 자리에 다른 창이 연결돼 있으면 그 창은 내보낸다
    if (p.connected && p.id !== socket.id) {
      const old = io.sockets.sockets.get(p.id);
      if (old) {
        old.emit('kicked', '다른 창에서 같은 자리로 접속했습니다.');
        old.disconnect(true);
      }
    }
    if (p.dropTimer) clearTimeout(p.dropTimer);
    p.dropTimer = null;

    const oldId = p.id;
    p.id = socket.id;
    p.connected = true;
    if (target.hostId === oldId) target.hostId = socket.id;
    room = target;
    socket.leave('browse');
    socket.join(room.code);
    addLog(room, `${p.name}님이 다시 연결되었습니다.`);
    reply({ ok: true });
    broadcast(room);
  });

  // 방장: 게임 모드 / 주제 / 숫자 범위 / 보드 크기 / 승리 줄 수 / 차례 시간 / 비밀번호
  socket.on('setSettings', ({ mode, topic, password, range, turnSeconds, reactionCooldown, size, winLines, allowSpectate, allowRequests } = {}, ack) => {
    const reply = ackOf(ack);
    if (!room || !me() || room.state !== 'lobby' || room.hostId !== socket.id) return reply({ ok: false });
    const reject = (error) => { fail(error); reply({ ok: false, error }); };

    if (room.game === 'omok') { size = undefined; winLines = undefined; range = undefined; }
    // 1) 값 검증 (하나라도 틀리면 아무것도 바꾸지 않음)
    let n = room.size;
    if (size !== undefined) {
      n = cleanInt(size, SIZE_MIN, SIZE_MAX);
      if (n === null) return reject(`보드 크기는 ${SIZE_MIN}~${SIZE_MAX} 사이로 정해주세요.`);
    }
    let win = room.winLines;
    if (winLines !== undefined) {
      win = cleanInt(winLines, 1, maxLines(n));
      if (win === null) return reject(`${n}×${n} 보드는 1~${maxLines(n)}줄 빙고까지 정할 수 있어요.`);
    } else if (win > maxLines(n)) win = maxLines(n);
    let newRange = room.range;
    if (range !== undefined) {
      const r = cleanRange(range, n * n);
      if (r.error) return reject(r.error);
      newRange = r.range;
    } else if (newRange.max - newRange.min + 1 < n * n) {
      newRange = { min: newRange.min, max: Math.min(MAX_NUMBER, newRange.min + n * n * 2 - 1) };
    }
    let t = room.turnSeconds;
    if (turnSeconds !== undefined) {
      t = cleanInt(turnSeconds, TURN_SECONDS_MIN, TURN_SECONDS_MAX);
      if (t === null) return reject(`차례 시간은 ${TURN_SECONDS_MIN}~${TURN_SECONDS_MAX}초 사이로 정해주세요.`);
    }
    let cd = room.reactionCooldown;
    if (reactionCooldown !== undefined) {
      cd = cleanInt(reactionCooldown, REACTION_COOLDOWN_MIN, REACTION_COOLDOWN_MAX);
      if (cd === null) return reject(`이모티콘 쿨타임은 ${REACTION_COOLDOWN_MIN}~${REACTION_COOLDOWN_MAX}초 사이로 정해주세요.`);
    }

    // 2) 적용
    if (n !== room.size) {
      room.size = n;
      clearBoards(room);
      addLog(room, `보드 크기: ${n}×${n} (보드를 다시 작성하세요)`);
    }
    if (win !== room.winLines) {
      room.winLines = win;
      addLog(room, `🏆 ${win}줄 빙고하면 승리`);
    }
    if (newRange.min !== room.range.min || newRange.max !== room.range.max) {
      room.range = newRange;
      if (room.mode === 'number') clearBoards(room);
      addLog(room, `숫자 범위: ${newRange.min} ~ ${newRange.max}${room.mode === 'number' ? ' (보드를 다시 작성하세요)' : ''}`);
    }
    if (t !== room.turnSeconds) {
      room.turnSeconds = t;
      addLog(room, `⏱️ 차례 시간: ${t}초`);
    }
    if (cd !== room.reactionCooldown) {
      room.reactionCooldown = cd;
      addLog(room, cd ? `이모티콘 쿨타임: ${cd}초` : '이모티콘 쿨타임: 없음');
    }
    if (room.game === 'omok') { mode = undefined; topic = undefined; }
    if (room.solo) { mode = undefined; topic = undefined; password = undefined; allowSpectate = undefined; allowRequests = undefined; }
    if (typeof allowSpectate === 'boolean' && allowSpectate !== room.allowSpectate) {
      room.allowSpectate = allowSpectate;
      addLog(room, allowSpectate ? '👀 관전을 허용합니다.' : '👀 관전을 허용하지 않습니다.');
    }
    if (typeof allowRequests === 'boolean' && allowRequests !== room.allowRequests) {
      room.allowRequests = allowRequests;
      addLog(room, allowRequests ? '🙋 입장 요청을 받습니다.' : '🙋 입장 요청을 받지 않습니다.');
    }
    if (typeof password === 'string') {
      const pw = cleanPassword(password);
      if (pw !== room.password) {
        addLog(room, pw ? (room.password ? '방 비밀번호가 변경되었습니다.' : '🔒 방에 비밀번호가 설정되었습니다.') : '🔓 방 비밀번호가 해제되었습니다.');
        room.password = pw;
      }
    }
    if ((mode === 'number' || mode === 'word') && mode !== room.mode) {
      for (const p of room.players) { if (room.mode === 'word' && p.board) p.draft = p.board; p.board = null; }
      room.mode = mode;
      addLog(room, mode === 'word' ? '주제 모드로 변경되었습니다.' : '숫자 모드로 변경되었습니다.');
    }
    if (typeof topic === 'string') {
      const tp = topic.trim().slice(0, 20);
      if (tp !== room.topic) {
        room.topic = tp;
        if (tp) addLog(room, `주제: ${tp}`);
      }
    }
    reply({ ok: true });
    broadcast(room);
  });

  // 작성한 보드의 배치만 섞기
  socket.on('shuffleBoard', inRoom(() => {
    if (room.state !== 'lobby') return;
    const p = me();
    if (p.board) p.board = shuffle(p.board);
    broadcast(room);
  }));

  // 보드 제출 (숫자: 범위 안 서로 다른 n×n 개 / 주제: 단어 n×n 개)
  // ack 콜백으로 성공/실패를 알려준다 (내용이 그대로여도 성공 응답)
  socket.on('setBoard', inRoom((board, ack) => {
    const reply = ackOf(ack);
    const reject = (msg) => { fail(msg); reply({ ok: false, error: msg }); };
    if (room.state !== 'lobby') return reject('대기실에서만 보드를 바꿀 수 있습니다.');
    const cells = room.size * room.size;
    if (room.mode === 'number') {
      const { error, nums } = validateNumbers(board, room.range, cells);
      if (error) return reject(error);
      me().board = nums;
    } else {
      const { error, words } = validateWords(board, cells);
      if (error) return reject(error);
      me().board = words;
    }
    me().draft = null;
    reply({ ok: true });
    broadcast(room);
  }));

  // 주제 모드: 다른 사람들이 작성한 단어 가져오기 (내 보드에 없는 것만, 무작위 순서)
  socket.on('borrowWords', inRoom((_, ack) => {
    const reply = ackOf(ack);
    if (room.mode !== 'word' || room.state !== 'lobby') return reply({ ok: false });
    const pool = new Map();
    for (const p of room.players) {
      if (p.id === socket.id) continue;
      for (const w of p.board || p.draft || []) pool.set(norm(w), w);
    }
    if (!pool.size) return reply({ ok: false, error: '아직 다른 사람이 작성한 단어가 없어요.' });
    reply({ ok: true, words: shuffle([...pool.values()]) });
  }));

  socket.on('startGame', () => {
    if (!room || !me()) return;
    if (room.hostId !== socket.id) return fail('방장만 시작할 수 있습니다.');
    if (room.state !== 'lobby') return;
    if (room.players.length < 2) return fail('2명 이상이어야 시작할 수 있습니다.');
    if (room.game === 'omok') { startOmok(room); broadcast(room); return; }
    if (room.mode === 'word' && !room.topic) return fail('주제를 입력하세요.');
    const notReady = room.players.filter((p) => !p.board);
    if (notReady.length) return fail(`아직 준비하지 않은 플레이어: ${notReady.map((p) => p.name).join(', ')}`);
    room.state = 'playing';
    room.called = [];
    for (const p of room.players) { p.finished = false; p.rank = null; }
    room.turnIndex = Math.floor(Math.random() * room.players.length);
    const what = room.mode === 'word' ? `[주제: ${room.topic}] ` : `[숫자 ${room.range.min}~${room.range.max}] `;
    addLog(room, `게임 시작! ${what}${room.size}×${room.size}, ${room.winLines}빙고 승리 · 첫 차례: ${room.players[room.turnIndex].name}`);
    startTurnTimer(room);
    broadcast(room);
  });

  // 숫자 또는 단어 호출
  socket.on('call', (value) => {
    if (!room || room.state !== 'playing') return;
    const caller = room.players[room.turnIndex];
    if (caller?.id !== socket.id) return fail('당신의 차례가 아닙니다.');
    const set = calledSet(room);
    // 숫자·주제 모두 자기 보드에 있는 값만 부를 수 있음 (단어는 띄어쓰기 무시 비교)
    const key = norm(value ?? '');
    const found = caller.board.find((v) => norm(v) === key);
    if (found === undefined) return fail(room.mode === 'number' ? '내 보드에 있는 숫자만 부를 수 있습니다.' : '내 보드에 있는 단어만 부를 수 있습니다.');
    if (set.has(key)) return fail('이미 호출되었습니다.');
    doCall(room, found);
  });

  // 오목: 돌 놓기
  socket.on('place', (idx) => {
    if (!room || room.game !== 'omok' || room.state !== 'playing' || !room.omok) return;
    const o = room.omok;
    const p = room.players[room.turnIndex];
    if (p?.id !== socket.id) return fail('당신의 차례가 아닙니다.');
    const i = Number(idx);
    if (!Number.isInteger(i) || i < 0 || i >= o.stones.length) return;
    if (o.stones[i] !== '.') return fail('이미 돌이 있는 자리예요.');
    omokPlace(room, p, i);
    broadcast(room);
  });

  // 방장: 결과 화면에서 기다리지 않고 바로 대기실로
  socket.on('backToLobby', () => {
    if (!room || !me() || room.hostId !== socket.id || room.state !== 'ended') return;
    resetToLobby(room);
    broadcast(room);
  });

  // 방 안 채팅: 플레이어와 관전자 모두. 관전자는 (관전자) 표시
  socket.on('chat', (text, ack) => {
    const reply = ackOf(ack);
    const p = me();
    const s = !p && spec();
    if (!p && !s) return reply({ ok: false });
    const t = String(text || '').trim().slice(0, 100);
    if (!t) return reply({ ok: false });
    if (!chatAllowed()) return reply({ ok: false, error: SLOW_DOWN });
    reply({ ok: true });
    const who = p ? p.name : `(관전자) ${s.name}`;
    addLog(room, `💬 ${who}: ${t}`, { chat: { from: socket.id, name: who, msg: t } });
    broadcast(room);
  });

  // 빠른 반응 스티커: 방 전체에 전달 (기록은 남기지 않음). 관전자도 가능
  let lastReactionAt = 0;
  socket.on('react', (id, ack) => {
    const reply = ackOf(ack);
    const p = me();
    const s = !p && spec();
    if ((!p && !s) || !REACTIONS.includes(id)) return reply({ ok: false });
    const now = Date.now();
    const cooldownMs = (room.reactionCooldown ?? REACTION_COOLDOWN_DEFAULT) * 1000;
    const wait = cooldownMs - (now - lastReactionAt);
    if (wait > 0) return reply({ ok: false, waitMs: wait });
    lastReactionAt = now;
    const who = p ? p.name : `(관전자) ${s.name}`;
    io.to(room.code).emit('reaction', { id, from: socket.id, name: who });
    // 채팅에도 이모티콘으로 남김
    addLog(room, `${who}: (이모티콘)`, { sticker: { from: socket.id, name: who, id } });
    broadcast(room);
    reply({ ok: true, waitMs: cooldownMs });
  });

  function leaveAsSpectator() {
    const s = spec();
    if (!s) return false;
    room.spectators = room.spectators.filter((x) => x !== s);
    addLog(room, `👀 ${s.name}님이 관전을 그만뒀습니다.`);
    broadcast(room);
    return true;
  }

  // 나가기 버튼: 즉시 퇴장
  socket.on('leaveRoom', () => {
    if (room && !leaveAsSpectator() && me()) {
      socket.leave(room.code);
      removePlayer(room, socket.id);
    }
    if (room) socket.leave(room.code);
    room = null;
    socket.emit('left');
  });

  // 연결 끊김: 플레이어는 바로 내보내지 않고 일정 시간 자리를 유지. 관전자는 바로 퇴장
  socket.on('disconnect', () => {
    notifyBrowse(); // 접속자 수 갱신
    waitingNames.delete(socket.id);
    // 답을 기다리던 입장 요청 취소 → 방장 팝업도 닫힘
    for (const [code, t] of myRequests) {
      clearTimeout(t);
      const r = rooms.get(code);
      if (r) { r.pendingRequests?.delete(socket.id); io.to(r.hostId).emit('joinRequestCancel', { reqId: socket.id }); }
    }
    if (!room) return;
    if (leaveAsSpectator()) { room = null; return; }
    const p = me();
    const r = room;
    room = null;
    if (!p) return; // 이미 다른 창이 자리를 가져간 경우
    p.connected = false;
    addLog(r, `${p.name}님의 연결이 끊겼습니다. (${RECONNECT_GRACE_SECONDS}초 대기)`);
    p.dropTimer = setTimeout(() => {
      p.dropTimer = null;
      if (!p.connected) removePlayer(r, p.id);
    }, RECONNECT_GRACE_SECONDS * 1000);
    broadcast(r);
  });
});

server.listen(PORT, () => {
  console.log(`Bingo server running on http://localhost:${PORT}`);
});
