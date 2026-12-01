const crypto = require('crypto');
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 8;
const LINES_TO_WIN = 3;
// 한 사람의 차례 시간 (방장이 방 만들 때 / 대기실에서 설정)
const TURN_SECONDS_DEFAULT = 10;
const TURN_SECONDS_MIN = 5;
const TURN_SECONDS_MAX = 30;
const MAX_WORD_LEN = 20;
const RECONNECT_GRACE_SECONDS = 60; // 연결이 끊긴 플레이어의 자리를 유지하는 시간
const MAX_LOG = 50;
const MAX_PASSWORD_LEN = 20;
const REACTIONS = ['um', 'gg', 'what', 'out', 'honey']; // public/stickers/<id>.webp
const REACTION_COOLDOWN_MS = 10000; // 한 사람이 이모티콘을 보낼 수 있는 간격 (10초)
const DEFAULT_RANGE = { min: 1, max: 50 }; // 숫자 모드 기본 범위
const MAX_NUMBER = 999;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));
// 웹폰트를 외부 CDN 없이 직접 제공 (@fontsource 패키지)
app.use('/fonts', express.static(path.join(__dirname, 'node_modules/@fontsource'), { maxAge: '30d' }));

/** @type {Map<string, object>} */
const rooms = new Map();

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

const LINES = (() => {
  const lines = [];
  for (let r = 0; r < 5; r++) lines.push([0, 1, 2, 3, 4].map((c) => r * 5 + c));
  for (let c = 0; c < 5; c++) lines.push([0, 1, 2, 3, 4].map((r) => r * 5 + c));
  lines.push([0, 6, 12, 18, 24]);
  lines.push([4, 8, 12, 16, 20]);
  return lines;
})();

function calledSet(room) {
  return new Set(room.called.map(norm));
}

/** 칸이 모두 체크된 줄의 번호 목록 (선언 여부와 무관) */
function completedLineIdx(board, set) {
  if (!board) return [];
  return LINES.flatMap((line, i) => (line.every((idx) => set.has(norm(board[idx]))) ? [i] : []));
}

function cleanName(name) {
  const n = String(name || '').trim().slice(0, 12);
  return n || '플레이어';
}

function cleanPassword(pw) {
  return String(pw ?? '').trim().slice(0, MAX_PASSWORD_LEN);
}

function newPlayer(room, id, name) {
  return {
    id, // 현재 소켓 id (재접속하면 바뀜)
    key: crypto.randomUUID(), // 재접속용 비밀 키 (본인에게만 전달)
    connected: true,
    dropTimer: null,
    name: cleanName(name),
    board: null, // 직접 작성해서 제출해야 준비 완료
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
  const current = room.players[room.turnIndex];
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
    turnSeconds: room.turnSeconds,
    called: room.called,
    turnPlayerId: room.state === 'playing' && current ? current.id : null,
    // 클라이언트 시계와 무관하도록 남은 시간(ms)으로 전달
    turnMsLeft: room.turnEndsAt ? Math.max(0, room.turnEndsAt - Date.now()) : null,
    // 게임 종료 후 대기실로 자동 복귀까지 남은 시간
    resultMsLeft: room.resultEndsAt ? Math.max(0, room.resultEndsAt - Date.now()) : null,
    linesToWin: LINES_TO_WIN,
    maxPlayers: MAX_PLAYERS,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      ready: !!p.board,
      lines: completedLineIdx(p.board, set).length,
      finished: p.finished,
      rank: p.rank,
    })),
    me: me
      ? {
          id: me.id,
          board: me.board,
          marked: me.board ? me.board.map((v) => set.has(norm(v))) : [],
          // 완성된 줄 (자동 판정)
          completed: completedLineIdx(me.board, set).map((i) => LINES[i]),
        }
      : null,
    log: room.log.slice(-30),
  };
}

function broadcast(room) {
  for (const p of room.players) {
    io.to(p.id).emit('state', publicState(room, p.id));
  }
  notifyBrowse();
}

// ---------- 방 찾기 ----------
function roomList() {
  const order = { lobby: 0, playing: 1, ended: 2 };
  return [...rooms.values()]
    .map((r) => ({
      // 방 코드는 목록에 노출하지 않고, 목록 입장용 별도 id 만 전달
      id: r.listId,
      locked: !!r.password,
      hostName: r.players.find((p) => p.id === r.hostId)?.name || '',
      count: r.players.length,
      max: MAX_PLAYERS,
      state: r.state,
      mode: r.mode,
      topic: r.topic,
    }))
    .sort((a, b) => order[a.state] - order[b.state] || b.count - a.count);
}

function browseInfo() {
  const list = roomList();
  return {
    rooms: list,
    online: io.engine.clientsCount, // 현재 사이트 접속자 수
    playing: list.reduce((n, r) => n + r.count, 0), // 방에 들어가 있는 사람 수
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

function addLog(room, text) {
  room.log.push({ t: Date.now(), text });
  if (room.log.length > MAX_LOG) room.log.splice(0, room.log.length - MAX_LOG);
}

function clearTurnTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
  room.turnEndsAt = null;
}

/** 플레이어가 부를 수 있는 값: 자기 보드에서 아직 불리지 않은 것 (숫자·주제 모드 공통) */
function callableValues(room, player) {
  const set = calledSet(room);
  return (player.board || []).filter((v) => !set.has(norm(v)));
}

function startTurnTimer(room) {
  clearTurnTimer(room);
  room.turnEndsAt = Date.now() + room.turnSeconds * 1000;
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

const RESULT_SECONDS = 5; // 게임 종료 후 결과를 보여주는 시간 (이후 대기실로 자동 복귀)

function endGame(room) {
  clearTurnTimer(room);
  room.state = 'ended';
  // 남은 사람: 완성한 줄이 많은 순으로 이어서 순위 (줄 수가 같으면 공동 순위)
  const set = calledSet(room);
  const rest = activePlayers(room)
    .map((p) => ({ p, lines: completedLineIdx(p.board, set).length }))
    .sort((a, b) => b.lines - a.lines);
  const base = room.players.filter((p) => p.finished).length;
  rest.forEach((x, i) => {
    x.p.finished = true;
    x.p.rank = i > 0 && x.lines === rest[i - 1].lines ? rest[i - 1].p.rank : base + i + 1;
  });
  if (rest.length === 1) addLog(room, `🏁 게임 종료! 마지막까지 남은 플레이어: ${rest[0].p.name}`);
  else addLog(room, '🏁 게임 종료!');
  // 잠시 결과를 보여준 뒤 같은 인원 그대로 대기실(초기 상태)로
  room.resultEndsAt = Date.now() + RESULT_SECONDS * 1000;
  clearTimeout(room.resultTimer);
  room.resultTimer = setTimeout(() => {
    if (rooms.get(room.code) === room && room.state === 'ended') { resetToLobby(room); broadcast(room); }
  }, RESULT_SECONDS * 1000);
}

/** 대기실 초기 상태로: 인원·방 설정은 유지, 게임 기록과 보드는 초기화 (각자 다시 준비) */
function resetToLobby(room) {
  clearTimeout(room.resultTimer);
  room.resultTimer = null;
  room.resultEndsAt = null;
  clearTurnTimer(room);
  room.state = 'lobby';
  room.called = [];
  for (const p of room.players) {
    p.finished = false;
    p.rank = null;
    p.board = null;
  }
  addLog(room, '대기실로 돌아왔습니다. 보드를 새로 작성해 준비하세요.');
}

/** 3줄 이상 완성한 사람을 자동으로 빙고 처리. 같은 호출에서 동시에 완성하면 공동 순위 */
function checkWinners(room) {
  const set = calledSet(room);
  const winners = activePlayers(room).filter((p) => completedLineIdx(p.board, set).length >= LINES_TO_WIN);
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
  addLog(room, `${caller.name}: ${value}`);
  if (!checkWinners(room)) nextTurn(room);
  broadcast(room);
}

function removePlayer(room, socketId) {
  const idx = room.players.findIndex((p) => p.id === socketId);
  if (idx === -1) return;
  const [left] = room.players.splice(idx, 1);
  if (left.dropTimer) clearTimeout(left.dropTimer);
  addLog(room, `${left.name}님이 나갔습니다.`);

  if (room.players.length === 0) {
    clearTurnTimer(room);
    clearTimeout(room.resultTimer);
    rooms.delete(room.code);
    notifyBrowse();
    return;
  }
  if (room.hostId === socketId) {
    room.hostId = room.players[0].id;
    addLog(room, `${room.players[0].name}님이 새 방장이 되었습니다.`);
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
function validateWords(words) {
  if (!Array.isArray(words) || words.length !== 25) return { error: '25칸을 모두 채워야 합니다.' };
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

/** 숫자 보드 검증: 범위 안의 서로 다른 정수 25개 */
function validateNumbers(nums, range) {
  if (!Array.isArray(nums) || nums.length !== 25) return { error: '25칸을 모두 채워야 합니다.' };
  if (nums.some((v) => String(v ?? '').trim() === '')) return { error: '빈 칸이 있습니다.' };
  const list = nums.map((v) => Number(String(v).trim()));
  if (list.some((n) => !Number.isInteger(n) || n < range.min || n > range.max)) {
    return { error: `${range.min}~${range.max} 사이의 정수만 쓸 수 있습니다.` };
  }
  if (new Set(list).size !== 25) return { error: '같은 숫자를 두 번 쓸 수 없습니다.' };
  return { nums: list };
}

/** 차례 시간: 5~30초 정수. 잘못된 값이면 null */
function cleanTurnSeconds(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < TURN_SECONDS_MIN || n > TURN_SECONDS_MAX) return null;
  return n;
}

function cleanRange(r) {
  const min = Math.floor(Number(r?.min));
  const max = Math.floor(Number(r?.max));
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { error: '숫자 범위를 입력하세요.' };
  if (min < 1 || max > MAX_NUMBER) return { error: `범위는 1~${MAX_NUMBER} 안에서 정할 수 있습니다.` };
  if (max - min + 1 < 25) return { error: '범위 안에 숫자가 25개 이상 있어야 합니다.' };
  return { range: { min, max } };
}

// ---------- 소켓 이벤트 ----------
io.on('connection', (socket) => {
  let room = null;

  const fail = (msg) => socket.emit('errorMsg', msg);
  const me = () => room && room.players.find((p) => p.id === socket.id);
  const sendSession = (p) => {
    socket.leave('browse');
    socket.emit('session', { code: room.code, key: p.key });
  };

  notifyBrowse(); // 접속자 수 갱신

  // 방 찾기 화면 구독 / 해제
  socket.on('browse', () => {
    if (room) return;
    socket.join('browse');
    socket.emit('rooms', browseInfo());
  });
  socket.on('unbrowse', () => socket.leave('browse'));

  // 방에 속한 상태에서만 실행되는 핸들러 (다른 창에 자리를 넘긴 소켓 등은 무시)
  const inRoom = (fn) => (...args) => {
    if (!room || !me()) return;
    fn(...args);
  };

  socket.on('createRoom', ({ name, password, turnSeconds } = {}) => {
    if (room) return fail('이미 방에 참여 중입니다.');
    const code = makeCode();
    room = {
      code,
      listId: crypto.randomBytes(8).toString('hex'),
      password: cleanPassword(password),
      hostId: socket.id,
      state: 'lobby',
      mode: 'number', // 'number' | 'word'
      topic: '',
      range: { ...DEFAULT_RANGE },
      turnSeconds: cleanTurnSeconds(turnSeconds) ?? TURN_SECONDS_DEFAULT,
      players: [],
      called: [],
      turnIndex: 0,
      turnEndsAt: null,
      timer: null,
      log: [],
    };
    rooms.set(code, room);
    const p = newPlayer(room, socket.id, name);
    room.players.push(p);
    socket.join(code);
    sendSession(p);
    addLog(room, `${cleanName(name)}님이 방을 만들었습니다.`);
    broadcast(room);
  });

  // 입장: 코드(code) 또는 방 찾기 목록의 id(roomId) 중 하나로
  socket.on('joinRoom', ({ code, roomId, name, password } = {}, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const reject = (error, extra = {}) => { if (!extra.needPassword) fail(error); reply({ ok: false, error, ...extra }); };
    if (room) return reject('이미 방에 참여 중입니다.');
    const target = roomId
      ? [...rooms.values()].find((r) => r.listId === String(roomId))
      : rooms.get(String(code || '').trim().toUpperCase());
    if (!target) return reject('방을 찾을 수 없습니다.');
    if (target.state !== 'lobby') return reject('이미 게임이 진행 중입니다.');
    if (target.players.length >= MAX_PLAYERS) return reject(`방이 가득 찼습니다. (최대 ${MAX_PLAYERS}명)`);
    // 비밀번호는 방 찾기 목록(roomId)으로 들어올 때만 확인.
    // 코드는 목록에 공개되지 않으므로, 코드를 아는 사람은 초대받은 것으로 보고 바로 입장.
    if (target.password && roomId) {
      if (password == null || password === '') return reject('비밀번호가 필요한 방입니다.', { needPassword: true });
      if (String(password).trim() !== target.password) {
        return reject('비밀번호가 틀렸습니다.', { needPassword: true, wrong: true });
      }
    }
    reply({ ok: true });
    room = target;
    const p = newPlayer(room, socket.id, name);
    room.players.push(p);
    socket.join(room.code);
    sendSession(p);
    addLog(room, `${cleanName(name)}님이 입장했습니다.`);
    broadcast(room);
  });

  // 새로고침·일시적 연결 끊김 후 원래 자리로 복귀
  socket.on('resume', ({ code, key } = {}, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    if (room) return reply({ ok: true });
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

  // 방장: 게임 모드 / 주제 / 숫자 범위 / 비밀번호 설정
  socket.on('setSettings', ({ mode, topic, password, range, turnSeconds } = {}, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    if (!room || !me() || room.state !== 'lobby' || room.hostId !== socket.id) return reply({ ok: false });
    if (turnSeconds !== undefined) {
      const t = cleanTurnSeconds(turnSeconds);
      if (t === null) {
        const error = `차례 시간은 ${TURN_SECONDS_MIN}~${TURN_SECONDS_MAX}초 사이로 정해주세요.`;
        fail(error);
        return reply({ ok: false, error });
      }
      if (t !== room.turnSeconds) {
        room.turnSeconds = t;
        addLog(room, `⏱️ 차례 시간: ${t}초`);
      }
    }
    if (range !== undefined) {
      const r = cleanRange(range);
      if (r.error) { fail(r.error); return reply({ ok: false, error: r.error }); }
      if (r.range.min !== room.range.min || r.range.max !== room.range.max) {
        room.range = r.range;
        // 범위가 바뀌면 숫자 보드를 다시 작성해야 함
        if (room.mode === 'number') for (const p of room.players) p.board = null;
        addLog(room, `숫자 범위: ${r.range.min} ~ ${r.range.max} (보드를 다시 작성하세요)`);
      }
    }
    if (typeof password === 'string') {
      const pw = cleanPassword(password);
      if (pw !== room.password) {
        addLog(room, pw ? (room.password ? '방 비밀번호가 변경되었습니다.' : '🔒 방에 비밀번호가 설정되었습니다.') : '🔓 방 비밀번호가 해제되었습니다.');
        room.password = pw;
      }
    }
    if (mode === 'number' || mode === 'word') {
      if (mode !== room.mode) {
        room.mode = mode;
        for (const p of room.players) p.board = null;
        addLog(room, mode === 'word' ? '주제 모드로 변경되었습니다.' : '숫자 모드로 변경되었습니다.');
      }
    }
    if (typeof topic === 'string') {
      const t = topic.trim().slice(0, 20);
      if (t !== room.topic) {
        room.topic = t;
        if (t) addLog(room, `주제: ${t}`);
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

  // 직접 배치한 보드 제출 (숫자: 1~25 한 번씩 / 주제: 단어 25개)
  // ack 콜백으로 성공/실패를 알려준다 (내용이 그대로여도 성공 응답)
  socket.on('setBoard', inRoom((board, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const reject = (msg) => { fail(msg); reply({ ok: false, error: msg }); };
    if (room.state !== 'lobby') return reject('대기실에서만 보드를 바꿀 수 있습니다.');
    if (room.mode === 'number') {
      const { error, nums } = validateNumbers(board, room.range);
      if (error) return reject(error);
      me().board = nums;
    } else {
      const { error, words } = validateWords(board);
      if (error) return reject(error);
      me().board = words;
    }
    reply({ ok: true });
    broadcast(room);
  }));

  socket.on('startGame', () => {
    if (!room || !me()) return;
    if (room.hostId !== socket.id) return fail('방장만 시작할 수 있습니다.');
    if (room.state !== 'lobby') return;
    if (room.players.length < 2) return fail('2명 이상이어야 시작할 수 있습니다.');
    if (room.mode === 'word' && !room.topic) return fail('주제를 입력하세요.');
    const notReady = room.players.filter((p) => !p.board);
    if (notReady.length) return fail(`아직 준비하지 않은 플레이어: ${notReady.map((p) => p.name).join(', ')}`);
    room.state = 'playing';
    room.called = [];
    for (const p of room.players) { p.finished = false; p.rank = null; }
    room.turnIndex = Math.floor(Math.random() * room.players.length);
    const what = room.mode === 'word' ? `[주제: ${room.topic}] ` : `[숫자 ${room.range.min}~${room.range.max}] `;
    addLog(room, `게임 시작! ${what}첫 차례: ${room.players[room.turnIndex].name}`);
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

  // 방장: 결과 화면에서 기다리지 않고 바로 대기실로
  socket.on('backToLobby', () => {
    if (!room || !me() || room.hostId !== socket.id || room.state !== 'ended') return;
    resetToLobby(room);
    broadcast(room);
  });

  socket.on('chat', inRoom((text) => {
    const t = String(text || '').trim().slice(0, 100);
    if (!t) return;
    addLog(room, `💬 ${me().name}: ${t}`);
    broadcast(room);
  }));

  // 빠른 반응 스티커: 방 전체에 전달 (기록은 남기지 않음)
  let lastReactionAt = 0;
  socket.on('react', inRoom((id, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    if (!REACTIONS.includes(id)) return reply({ ok: false });
    const now = Date.now();
    const wait = REACTION_COOLDOWN_MS - (now - lastReactionAt);
    if (wait > 0) return reply({ ok: false, waitMs: wait });
    lastReactionAt = now;
    io.to(room.code).emit('reaction', { id, from: socket.id, name: me().name });
    reply({ ok: true, waitMs: REACTION_COOLDOWN_MS });
  }));

  // 나가기 버튼: 즉시 퇴장
  socket.on('leaveRoom', () => {
    if (room && me()) {
      const r = room;
      socket.leave(r.code);
      removePlayer(r, socket.id);
    }
    room = null;
    socket.emit('left');
  });

  // 연결 끊김: 바로 내보내지 않고 일정 시간 자리를 유지
  socket.on('disconnect', () => {
    notifyBrowse(); // 접속자 수 갱신
    const p = me();
    const r = room;
    room = null;
    if (!r || !p) return; // 이미 다른 창이 자리를 가져간 경우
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
