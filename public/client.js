const socket = io();
const $ = (id) => document.getElementById(id);

let state = null;
let editing = null; // 숫자 모드 직접 배치 중인 보드 (빈칸은 null)
let wordEditing = false; // 주제 모드 단어 작성 중
let wordGridBuilt = false;
let timerHandle = null;
let turnDeadline = null; // 로컬 시계 기준 차례 마감 시각
let resultDeadline = null; // 결과 화면 → 대기실 자동 복귀 시각
let offline = false; // 연결이 끊겨 재연결 시도 중
let pendingFx = null; // 다음 렌더링에 적용할 연출 (새로 체크된 칸, 새로 완성된 줄)

// 재접속용 세션 (탭마다 따로, 새로고침해도 유지)
const SESSION_KEY = 'bingoSession';
const loadSession = () => { try { return JSON.parse(sessionStorage.getItem(SESSION_KEY)); } catch { return null; } };
const saveSession = (s) => { try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(s)); } catch {} };
const clearSession = () => { try { sessionStorage.removeItem(SESSION_KEY); } catch {} };

// 서버와 같은 규칙: 띄어쓰기·대소문자 무시
const norm = (v) => String(v).normalize('NFC').replace(/\s+/g, '').toLowerCase();

// ---------- 홈 ----------
$('nameInput').value = localStorage.getItem('bingoName') || '';
// 방 밖 화면 구독: 닉네임도 함께 보내 초대 목록에 보이게 함
const emitBrowse = () => socket.emit('browse', { name: $('nameInput').value.trim() });
let nameTimer;
$('nameInput').addEventListener('input', () => {
  clearTimeout(nameTimer);
  nameTimer = setTimeout(() => socket.emit('setName', $('nameInput').value.trim()), 400);
});
const getName = () => {
  const name = $('nameInput').value.trim();
  if (!name) { toast('닉네임을 입력하세요.'); return null; }
  localStorage.setItem('bingoName', name);
  return name;
};
// ---------- 팝업 (비밀번호 입력 / 방 만들기) ----------
let modalOk = null;
function openModal({ title, desc = '', okText = '확인', placeholder = '', error = '', value = '', plain = false, maxLength = 20, create = null, extra = null, onOk }) {
  // extra: 입력 대신 할 수 있는 다른 행동 (예: 비밀번호 없이 입장 요청)
  $('modalExtra').classList.toggle('hidden', !extra);
  if (extra) {
    $('modalExtra').textContent = extra.text;
    $('modalExtra').onclick = () => { closeModal(); extra.onClick(); };
  }
  // create: 방 만들기에서 관전 허용·입장 요청 허용 체크 표시
  $('modalCreateRows').classList.toggle('hidden', create === null);
  if (create) {
    $('modalSpectate').checked = create.spectate;
    $('modalRequests').checked = create.requests;
  }
  $('modalTitle').textContent = title;
  $('modalDesc').textContent = desc;
  $('modalOk').textContent = okText;
  $('modalError').textContent = error;
  const inp = $('modalInput');
  inp.placeholder = placeholder;
  inp.value = value;
  inp.maxLength = maxLength;
  // plain: 일반 텍스트 입력 (방 코드) / 아니면 비밀번호 입력
  inp.type = plain || $('modalShow').checked ? 'text' : 'password';
  inp.autocapitalize = plain ? 'characters' : 'off';
  $('modalShowRow').classList.toggle('hidden', plain);
  inp.oninput = plain ? () => { inp.value = inp.value.toUpperCase(); } : null;
  modalOk = onOk;
  $('modal').classList.remove('hidden');
  setTimeout(() => inp.focus(), 50);
}
const closeModal = () => { $('modal').classList.add('hidden'); modalOk = null; };
$('modalCancel').onclick = closeModal;
$('modal').addEventListener('click', (e) => e.target === $('modal') && closeModal());
$('modalShow').onchange = () => { $('modalInput').type = $('modalShow').checked ? 'text' : 'password'; };
$('modalForm').onsubmit = (e) => {
  e.preventDefault();
  const fn = modalOk;
  const v = $('modalInput').value;
  closeModal();
  fn?.(v);
};

// 방 만들기: 비밀번호(선택) + 보드 크기 + 승리 줄 수 + 차례 시간
const TURN_MIN = 5, TURN_MAX = 30, TURN_DEFAULT = 10;
const SIZE_MIN = 3, SIZE_MAX = 7, SIZE_DEFAULT = 5, WIN_DEFAULT = 3;
const maxLines = (n) => 2 * n + 2; // 가로 n + 세로 n + 대각선 2
const intIn = (v, min, max) => { const n = Number(v); return Number.isInteger(n) && n >= min && n <= max ? n : null; };
const validTurn = (v) => intIn(v, TURN_MIN, TURN_MAX);

// 방 만들기: 비밀번호(선택) + 관전 허용 + 입장 요청 허용
// (보드 크기·승리 줄 수·차례 시간은 대기실의 방장 설정에서 변경)
function openCreateModal({ password = '', create = { spectate: true, requests: true }, error = '' } = {}) {
  const name = getName();
  if (!name) return;
  openModal({
    title: '방 만들기',
    desc: '비밀번호를 걸면 「방 찾기」로 들어오는 사람은 비밀번호를 입력해야 합니다. 방 코드를 아는 사람은 바로 들어올 수 있어요. (비워두면 누구나 입장)',
    placeholder: '비밀번호 (선택)',
    okText: '만들기',
    value: password,
    error,
    create,
    onOk: (pw) => {
      socket.emit('createRoom', {
        name, password: pw, game: createGame,
        allowSpectate: $('modalSpectate').checked,
        allowRequests: $('modalRequests').checked,
      });
    },
  });
}
let createGame = 'bingo';
document.querySelectorAll('#gamePick button').forEach((b) => {
  b.onclick = () => { createGame = b.dataset.game; document.querySelectorAll('#gamePick button').forEach((x) => x.classList.toggle('on', x === b)); };
});
$('createBtn').onclick = () => openCreateModal();

// ---------- 혼자 하기: 컴퓨터 수·난이도 고르고 바로 방 만들기 ----------
const soloPick = { game: 'bingo', bots: 1, level: 'normal' };
try { Object.assign(soloPick, JSON.parse(localStorage.getItem('bingoSolo')) || {}); } catch {}
$('soloBtn').onclick = () => {
  const name = getName();
  if (!name) return;
  const wrap = document.createElement('div');
  wrap.className = 'solo-sheet';
  const note = document.createElement('p');
  note.className = 'muted solo-note';
  let syncSolo = () => {};
  const group = (label, key, items, cls = '') => {
    const row = document.createElement('div');
    row.className = 'solo-row ' + cls;
    const t = document.createElement('div');
    t.className = 'solo-label';
    t.textContent = label;
    const seg = document.createElement('div');
    seg.className = 'pick-seg';
    for (const [val, text] of items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.classList.toggle('on', soloPick[key] === val);
      b.onclick = () => { soloPick[key] = val; seg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); syncSolo(); };
      seg.appendChild(b);
    }
    row.append(t, seg);
    wrap.appendChild(row);
  };
  group('게임', 'game', [['bingo', '빙고'], ['omok', '오목']], 'game');
  group('컴퓨터', 'bots', [[1, '1명'], [2, '2명'], [3, '3명']], 'bots');
  group('난이도', 'level', [['easy', '쉬움'], ['normal', '보통'], ['hard', '어려움']]);
  syncSolo = () => {
    wrap.classList.toggle('omok', soloPick.game === 'omok');
    note.textContent = soloPick.game === 'omok' ? '오목 · 15×15 · 컴퓨터 1명과 대결 · 흑·백은 판마다 번갈아' : '숫자 빙고 · 5×5 · 3빙고 승리 (대기실에서 바꿀 수 있어요)';
  };
  syncSolo();
  const go = document.createElement('button');
  go.className = 'primary solo-go';
  go.textContent = '시작하기';
  go.onclick = () => {
    try { localStorage.setItem('bingoSolo', JSON.stringify(soloPick)); } catch {}
    $('sheet').classList.add('hidden');
    socket.emit('createSolo', { name, bots: soloPick.bots, level: soloPick.level, game: soloPick.game });
  };
  wrap.append(note, go);
  openSheet('혼자 하기', wrap);
};

// 입장 공통: 비밀번호가 필요하면 팝업으로 받아서 다시 시도
// roomInfo: 방 찾기 목록의 방 정보 (비밀번호 창에서 바로 입장 요청할 때 사용)
function tryJoin(target, password, roomInfo = null) {
  const name = getName();
  if (!name) return;
  socket.emit('joinRoom', { ...target, name, password }, (res) => {
    if (res?.ok) { if (target.spectate) clearSession(); return; }
    if (!res?.needPassword) return;
    openModal({
      title: '🔒 비밀번호 입력',
      desc: '비밀번호가 걸린 방입니다.',
      placeholder: '비밀번호',
      okText: '입장',
      error: res.wrong ? '비밀번호가 틀렸습니다. 다시 입력하세요.' : '',
      extra: requestExtra(roomInfo),
      onOk: (pw) => tryJoin(target, pw, roomInfo),
    });
  });
}

// 루트 1: 방 찾기 화면의 「코드 입력」 → 코드로 바로 입장 (비밀번호 생략)
function openCodeModal(prefill = '') {
  openModal({
    title: '코드로 입장',
    desc: '방장에게 받은 5자리 방 코드를 입력하세요.',
    placeholder: '방 코드 5자리',
    okText: '입장',
    value: prefill,
    plain: true,
    maxLength: 5,
    onOk: (code) => {
      code = code.trim().toUpperCase();
      if (!code) return toast('방 코드를 입력하세요.');
      tryJoin({ code });
    },
  });
}
$('codeEnterBtn').onclick = () => openCodeModal();

// ---------- 환경 설정 / 패치노트 ----------
const APP_VERSION = '1.4';
// 최신 버전이 위로
const PATCH_NOTES = [
  {
    version: '1.4',
    items: [
      '오목 추가 (방 만들기에서 빙고·오목 선택)',
      '혼자 하기: 컴퓨터와 빙고·오목 대결 (난이도 3단계)',
      '화면 개편: 스크롤 없는 한 화면, 게임·플레이어·채팅 탭',
      '관전 알림, 빙고 효과음, 이름 「젤리 미니게임」으로 변경',
    ],
  },
  {
    version: '1.3',
    items: [
      '전체 채팅 제거, 아이콘 대신 글자로 안내',
      '화면 정렬·줄바꿈 정리, 작은 휴대폰 화면 대응',
    ],
  },
  {
    version: '1.2',
    items: [
      '빙고 자동 처리, 보드 크기·승리 줄 수 설정',
      '관전, 입장 요청, 초대, 강퇴, 전체 채팅 추가',
      '주제 빙고 단어 유지·가져오기',
      '새 디자인, 말랑 젤리 마스코트',
    ],
  },
  {
    version: '1.1',
    items: [
      '숫자 빙고: 방장이 숫자 범위 설정, 참여자는 숫자를 직접 정해 준비',
      '빙고는 다 찬 줄을 터치해야 인정 (공동 순위 없음, 3빙고 먼저 선언한 사람이 1등)',
      '방 만들 때 차례 시간 설정 (기본 10초, 5~30초)',
      '이모티콘 10초에 한 번 사용 가능',
    ],
  },
  { version: '1.0', items: ['김바짝에 의해 만들어짐'] },
];
$('versionText').textContent = APP_VERSION;

function openSheet(title, body) {
  $('sheetTitle').textContent = title;
  $('sheetBody').replaceChildren(body);
  $('sheet').classList.remove('hidden');
}
$('sheetClose').onclick = () => $('sheet').classList.add('hidden');
$('sheet').addEventListener('click', (e) => e.target === $('sheet') && $('sheet').classList.add('hidden'));

$('patchBtn').onclick = () => {
  const wrap = document.createElement('div');
  for (const note of PATCH_NOTES) {
    const sec = document.createElement('section');
    sec.className = 'patch';
    const h = document.createElement('h4');
    h.textContent = `버전 ${note.version}`;
    const ul = document.createElement('ul');
    for (const it of note.items) {
      const li = document.createElement('li');
      li.textContent = it;
      ul.appendChild(li);
    }
    sec.append(h, ul);
    wrap.appendChild(sec);
  }
  openSheet('📝 패치노트', wrap);
};

$('settingsBtn').onclick = () => {
  const wrap = document.createElement('div');
  const items = [
    ['effects', '터치·빙고 연출', '터치 반짝이, 빙고 색종이 등'],
    ['sound', '효과음', '빙고했을 때 띠링 소리'],
    ['vibrate', '진동', '빙고했을 때 짧은 진동 (지원 기기만)'],
  ];
  for (const [key, label, desc] of items) {
    const row = document.createElement('label');
    row.className = 'setting-row';
    const text = document.createElement('div');
    const t = document.createElement('div');
    t.textContent = label;
    const d = document.createElement('div');
    d.className = 'muted';
    d.textContent = desc;
    text.append(t, d);
    const sw = document.createElement('input');
    sw.type = 'checkbox';
    sw.className = 'switch';
    sw.checked = settings[key];
    sw.onchange = () => { settings[key] = sw.checked; saveSettings(); };
    row.append(text, sw);
    wrap.appendChild(row);
  }
  openSheet('⚙️ 환경 설정', wrap);
};

// ---------- 방 찾기 ----------
let view = 'home'; // 방에 없을 때 보여줄 화면: 'home' | 'browse'
let browseData = { rooms: [], online: 0, playing: 0 };

// 루트 2: 방 찾기 목록에서 입장 (닉네임을 먼저 받음)
const openBrowse = () => {
  if (!getName()) return $('nameInput').focus();
  view = 'browse';
  emitBrowse();
  render();
  if (inviteCode) {
    openCodeModal(inviteCode);
    inviteCode = '';
  }
};
$('findBtn').onclick = openBrowse;
$('browseBackBtn').onclick = () => { view = 'home'; render(); };
$('emptyCreateBtn').onclick = () => { view = 'home'; render(); $('createBtn').click(); };


socket.on('rooms', (data) => {
  browseData = data;
  if (!state) render();
});

// spectate: true 면 관전으로 입장
function joinFromList(r, spectate = false) {
  const target = { roomId: r.id, spectate };
  if (!r.locked) return tryJoin(target);
  openModal({
    title: '🔒 비밀번호 입력',
    desc: `${r.hostName || '이름 없음'}님의 방은 비밀번호가 걸려 있습니다.${r.allowRequests ? ' 비밀번호를 모르면 방장에게 입장을 요청할 수 있어요.' : ''}`,
    placeholder: '비밀번호',
    okText: spectate ? '관전하기' : '입장',
    extra: requestExtra(r),
    onOk: (pw) => tryJoin(target, pw, r),
  });
}
// 비밀번호 창 안의 「비밀번호 없이 입장 요청」 버튼 (입장 요청을 받는 방만)
function requestExtra(r) {
  return r?.allowRequests ? { text: '비밀번호 없이 입장 요청', onClick: () => requestJoin(r) } : null;
}

function renderBrowse() {
  const { rooms, online, playing } = browseData;
  $('onlineText').textContent = `현재 ${online}명 접속 중 · ${playing}명 게임 참여 중`;
  $('browseCount').textContent = `${rooms.length}개 방`;
  const list = $('roomList');
  list.innerHTML = '';
  $('roomEmpty').classList.toggle('hidden', rooms.length > 0);
  for (const r of rooms) {
    const full = r.count >= r.max;
    const canJoin = r.state === 'lobby' && !full;
    const li = document.createElement('li');
    li.className = 'room-item' + (canJoin ? '' : ' no-join');

    const main = document.createElement('div');
    main.className = 'room-main';
    const title = document.createElement('div');
    title.className = 'room-title';
    title.textContent = `${r.hostName || '이름 없음'}님의 방`;
    if (r.locked) { const lk = document.createElement('span'); lk.className = 'badge lock-badge'; lk.textContent = '비밀번호'; title.append(' ', lk); }
    const meta = document.createElement('div');
    meta.className = 'room-meta';
    // 방 코드는 목록에 표시하지 않음
    meta.textContent = r.game === 'omok'
      ? `오목 · 15×15 · 5목 승리${r.spectators ? ` · 관전 ${r.spectators}명` : ''}`
      : `${r.mode === 'word' ? `주제 · ${r.topic || '미정'}` : '숫자 빙고'} · ${r.size}×${r.size} · ${r.winLines}빙고 승리${r.spectators ? ` · 관전 ${r.spectators}명` : ''}`;
    main.append(title, meta);

    const side = document.createElement('div');
    side.className = 'room-side';
    const count = document.createElement('div');
    count.className = 'room-count';
    count.textContent = `${r.count}/${r.max}명`;
    const badge = document.createElement('span');
    badge.className = 'badge ' + (canJoin ? 'win' : '');
    badge.textContent = r.state === 'playing' ? '게임 중' : r.state === 'ended' ? '결과 확인 중' : full ? '가득 참' : '참여 가능';
    side.append(count, badge);
    const btns = document.createElement('div');
    btns.className = 'room-btns';
    // 관전 허용한 방만 관전 (게임 중·인원 가득이어도 가능)
    if (r.allowSpectate) {
      const watch = document.createElement('button');
      watch.className = 'small watch-btn';
      watch.textContent = '관전하기';
      watch.onclick = (e) => { e.stopPropagation(); joinFromList(r, true); };
      btns.appendChild(watch);
    }
    // 바로 들어갈 수 없는 방(게임 중·가득 참·비밀번호)에는 입장 요청
    if (r.allowRequests && (!canJoin || r.locked)) {
      const ask = document.createElement('button');
      ask.className = 'small watch-btn';
      ask.textContent = '입장 요청';
      ask.onclick = (e) => { e.stopPropagation(); requestJoin(r); };
      btns.appendChild(ask);
    }
    if (btns.children.length) side.appendChild(btns);

    li.append(main, side);
    if (canJoin) li.onclick = () => joinFromList(r);
    list.appendChild(li);
  }
}

// ---------- 예/아니요 확인 팝업 (여러 개면 차례로) ----------
const confirmQueue = [];
let confirmCur = null;
function confirmBox({ id = null, title, message, yes = '예', no = '아니요' }) {
  return new Promise((resolve) => {
    confirmQueue.push({ id, title, message, yes, no, resolve });
    if (!confirmCur) nextConfirm();
  });
}
function nextConfirm() {
  confirmCur = confirmQueue.shift() || null;
  if (!confirmCur) return $('confirm').classList.add('hidden');
  $('confirmTitle').textContent = confirmCur.title;
  $('confirmMsg').textContent = confirmCur.message;
  $('confirmYes').textContent = confirmCur.yes;
  $('confirmNo').textContent = confirmCur.no;
  $('confirm').classList.remove('hidden');
}
function answerConfirm(v) {
  const c = confirmCur;
  if (!c) return;
  nextConfirm();
  c.resolve(v);
}
$('confirmYes').onclick = () => answerConfirm(true);
$('confirmNo').onclick = () => answerConfirm(false);
// 상대가 취소한 요청은 팝업에서 지움
function dropConfirm(id) {
  const i = confirmQueue.findIndex((c) => c.id === id);
  if (i >= 0) confirmQueue.splice(i, 1);
  if (confirmCur?.id === id) { toast('상대가 요청을 취소했어요.'); answerConfirm(null); }
}

// 입장 요청 (방 밖 → 방장)
function requestJoin(r) {
  const name = getName();
  if (!name) return;
  socket.emit('requestJoin', { roomId: r.id, name }, (res) => {
    if (!res?.ok) return toast(res?.error || '요청을 보내지 못했어요.');
    toast(`${r.hostName}님에게 입장을 요청했어요. (30초 동안 기다려요)`);
  });
}
socket.on('requestResult', (res) => {
  if (res.ok) {
    toast('방장이 입장을 수락했어요!');
    tryJoin({ roomId: res.roomId, grant: res.grant });
  } else {
    toast(res.reason === 'declined' ? '방장이 입장 요청을 거절했어요.' : '방장이 답하지 않아 요청이 취소됐어요.');
  }
});
// 방장: 입장 요청 팝업
socket.on('joinRequest', async ({ reqId, name, playing }) => {
  // 게임 중에는 보드를 가리지 않도록 위쪽 알림 줄로 (차례와 상관없이 아무 때나 응답)
  if (state?.state !== 'lobby') return showRequestBar(reqId, name);
  const ok = await confirmBox({
    id: reqId,
    title: '🙋 입장 요청',
    message: `「${name}」님이 입장을 요청하셨습니다. 수락하시겠습니까?${playing ? '\n(게임 중이라 관전자로 들어와요)' : ''}`,
  });
  if (ok === null) return;
  socket.emit('answerRequest', { reqId, accept: ok });
});
socket.on('joinRequestCancel', ({ reqId }) => { dropConfirm(reqId); removeRequestBar(reqId, true); });

function showRequestBar(reqId, name) {
  const box = $('requestBars');
  const bar = document.createElement('div');
  bar.className = 'request-bar';
  bar.dataset.req = reqId;
  const text = document.createElement('span');
  text.textContent = `🙋 ${name}님 입장 요청 (관전자로)`;
  const yes = document.createElement('button');
  yes.className = 'small primary';
  yes.textContent = '수락';
  const no = document.createElement('button');
  no.className = 'small';
  no.textContent = '거절';
  const answer = (accept) => { socket.emit('answerRequest', { reqId, accept }); removeRequestBar(reqId); };
  yes.onclick = () => answer(true);
  no.onclick = () => answer(false);
  bar.append(text, yes, no);
  box.appendChild(bar);
  buzz(20);
}
function removeRequestBar(reqId, canceled = false) {
  const bar = $('requestBars').querySelector(`[data-req="${CSS.escape(reqId)}"]`);
  if (!bar) return;
  bar.remove();
  if (canceled) toast('입장 요청이 취소됐어요.');
}

// 초대받음 (방장 → 방 밖 사용자)
socket.on('invited', async ({ fromId, hostName, roomId, grant, mode, topic, playing }) => {
  if (state) return; // 이미 방에 있으면 무시
  const what = mode === 'word' ? `주제 빙고${topic ? ` · ${topic}` : ''}` : '숫자 빙고';
  const ok = await confirmBox({
    title: '👋 초대가 왔어요',
    message: `「${hostName}」님이 방에 초대했어요. (${what})${playing ? '\n지금은 게임 중이라 관전자로 들어가요.' : ''}\n입장하시겠습니까?`,
  });
  if (ok) tryJoin({ roomId, grant });
  else socket.emit('declineInvite', { fromId });
});

// 방장: 방 밖 사용자 초대하기
function openInviteSheet() {
  socket.emit('waitingUsers', null, (res) => {
    const wrap = document.createElement('div');
    const users = res?.users || [];
    if (!users.length) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = '지금 방 밖에서 기다리는 사용자가 없어요.';
      wrap.appendChild(p);
    }
    for (const u of users) {
      const row = document.createElement('div');
      row.className = 'setting-row';
      const n = document.createElement('div');
      n.textContent = u.name;
      const b = document.createElement('button');
      b.className = 'small primary';
      b.textContent = '초대';
      b.onclick = () => socket.emit('invite', { targetId: u.id }, (r) => {
        if (!r?.ok) return toast(r?.error || '초대하지 못했어요.');
        b.disabled = true;
        b.textContent = '보냄';
        toast(`${u.name}님에게 초대를 보냈어요.`);
      });
      row.append(n, b);
      wrap.appendChild(row);
    }
    openSheet('👋 초대하기 (방 밖 사용자)', wrap);
  });
}
$('inviteBtn').onclick = openInviteSheet;

// 방장: 강퇴
async function kickUser(id, name) {
  const ok = await confirmBox({ title: '🚫 강퇴', message: `「${name}」님을 강퇴할까요?\n강퇴하면 이 방에 다시 들어올 수 없어요.`, yes: '강퇴', no: '취소' });
  if (ok) socket.emit('kick', { targetId: id }, (r) => r?.ok ? toast(`${name}님을 강퇴했어요.`) : toast(r?.error || '강퇴하지 못했어요.'));
}

// 초대 링크(?room=코드)로 들어오면, 「방 찾기」를 눌렀을 때 코드 입력 창에 미리 채워줌
let inviteCode = (new URLSearchParams(location.search).get('room') || '').toUpperCase();

// ---------- 방 ----------
$('leaveBtn').onclick = () => { clearSession(); socket.emit('leaveRoom'); };
$('copyBtn').onclick = () => {
  const link = `${location.origin}${location.pathname}?room=${state.code}`;
  navigator.clipboard?.writeText(link).then(() => toast('초대 링크를 복사했습니다.'), () => toast(state.code));
};
$('shuffleBtn').onclick = () => socket.emit('shuffleBoard');
$('startBtn').onclick = () => socket.emit('startGame');
$('lobbyBtn').onclick = () => socket.emit('backToLobby');
$('editWordsBtn').onclick = () => { wordEditing = true; wordGridBuilt = false; render(); };
$('joinPlayBtn').onclick = () => socket.emit('joinAsPlayer', null, (res) => res?.ok ? toast('게임에 참가했어요!') : res?.error && toast(res.error));
$('chatForm').onsubmit = (e) => {
  e.preventDefault();
  const t = $('chatInput').value.trim();
  if (!t) return;
  socket.emit('chat', t, (res) => {
    if (res?.ok) $('chatInput').value = '';
    else if (res?.error) toast(res.error); // 보내지 못한 글은 입력칸에 남김
  });
};

// ---------- 방 안 화면 탭 (휴대폰): 게임 / 플레이어 / 채팅 ----------
// 플레이어·채팅은 게임 화면 위로 올라오고, 위쪽 상태 줄(내 차례)은 항상 보임
let roomTab = 'game';
let seenChat = 0; // 플레이어 탭에 있는 동안 쌓인 새 채팅 수 계산용
function chatCount() { return (state?.log || []).filter((l) => l.chat || l.sticker).length; }
// 플레이어 창을 보드 영역 한가운데에 두기 위한 위치
function placePlayersPane() {
  const bw = document.querySelector('.board-wrap'), lay = document.querySelector('#room .layout');
  if (!bw || !lay) return;
  const a = bw.getBoundingClientRect(), b = lay.getBoundingClientRect();
  lay.style.setProperty('--bw-top', `${a.top - b.top}px`);
  lay.style.setProperty('--bw-h', `${a.height}px`);
}
window.addEventListener('resize', () => { if (roomTab !== 'game') placePlayersPane(); });
// 창 밖(어둡게 된 곳)을 누르면 닫힘
$('dimLayer').onclick = () => setTab('game');
function setTab(tab) {
  // 채팅 창을 띄워도 게임 화면 크기가 그대로이도록 채팅 자리 높이를 기억
  if (tab === 'chat' && roomTab !== 'chat') $('room').querySelector('.layout').style.setProperty('--chat-h', `${$('chatBox').getBoundingClientRect().height}px`);
  roomTab = tab;
  if (tab === 'players' || tab === 'chat') placePlayersPane();
  if (tab === 'players') { newSpecSeen = new Set(newSpecIds); newSpecIds.clear(); updateSpecBadge(); render(); }
  else if (newSpecSeen.size) { newSpecSeen.clear(); if (state) render(); }
  const room = $('room');
  room.classList.toggle('tab-players', tab === 'players');
  room.classList.toggle('tab-chat', tab === 'chat');
  document.querySelectorAll('#roomTabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  if (tab !== 'chat') closeEmoji();
  seenChat = chatCount();
  updateUnread();
  if (tab === 'chat' || tab === 'game') scrollChat();
}
function updateUnread() {
  const n = roomTab === 'players' ? Math.max(0, chatCount() - seenChat) : 0;
  if (roomTab !== 'players') seenChat = chatCount();
  $('chatUnread').textContent = n > 9 ? '9+' : n;
  $('chatUnread').classList.toggle('hidden', !n);
}
document.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => setTab(b.dataset.tab); });
// 상태 줄을 누르면 게임으로 (다른 탭에서 내 차례가 됐을 때)
$('status').onclick = () => { if (roomTab !== 'game') setTab('game'); };

// 이모티콘: 채팅 입력줄 아래에서 열림. 게임 탭에서 누르면 채팅 탭으로 가서 열림
function closeEmoji() { $('emojiTray').classList.add('hidden'); $('emojiToggle').classList.remove('on'); }
$('emojiToggle').onclick = () => {
  const open = $('emojiTray').classList.contains('hidden');
  if (open && roomTab === 'game' && matchMedia('(max-width: 760px) and (min-height: 501px)').matches) setTab('chat');
  $('emojiTray').classList.toggle('hidden', !open);
  $('emojiToggle').classList.toggle('on', open);
  scrollChat();
};

const scrollChat = () => requestAnimationFrame(() => { const l = $('log'); l.scrollTop = l.scrollHeight; });
let chatKey = '';
function renderChatLog() {
  const list = state.log;
  const key = `${list.length}|${list[list.length - 1]?.t || 0}`;
  if (key === chatKey) return;
  chatKey = key;
  const log = $('log');
  log.innerHTML = '';
  for (const l of list) {
    if (l.call) continue; // 숫자·단어 호출은 「플레이어」 탭의 호출된 항목에서
    const c = l.chat || l.sticker;
    const d = document.createElement(c ? 'div' : 'p');
    if (!c) {
      d.className = 'note';
      d.textContent = l.text.replace(/^[^\p{L}\p{N}(]+\s*/u, ''); // 앞의 그림 문자 빼고 글자만
    } else {
      const mine = c.from === socket.id;
      d.className = 'msg' + (mine ? ' me' : '');
      const who = document.createElement('div');
      who.className = 'who';
      who.textContent = mine ? '나' : c.name;
      d.appendChild(who);
      if (l.sticker) {
        const img = document.createElement('img');
        img.className = 'stk';
        img.src = `stickers/${c.id}.webp`;
        img.alt = '이모티콘';
        d.appendChild(img);
      } else {
        const b = document.createElement('div');
        b.className = 'bub';
        b.textContent = c.msg;
        d.appendChild(b);
      }
    }
    log.appendChild(d);
  }
  updateUnread();
  scrollChat();
}

// ---------- 방 설정 (방장): 여러 칸을 고친 뒤 「설정 저장」 한 번으로 적용 ----------
let settingsDirty = false; // 저장하지 않은 변경이 있음
let draftMode = null; // 저장 전 고른 모드
let settingsOpenedFor = ''; // 방을 처음 볼 때만 펼쳐 두기
const shownMode = () => draftMode || state.mode;
function markSettingsDirty() {
  settingsDirty = true;
  $('settingsDirty').classList.remove('hidden');
  $('saveSettingsBtn').classList.add('pulse');
}
function clearSettingsDirty() {
  settingsDirty = false;
  draftMode = null;
  $('settingsDirty').classList.add('hidden');
  $('saveSettingsBtn').classList.remove('pulse');
}
function syncModeUI() {
  const m = shownMode();
  document.querySelectorAll('.seg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
  $('topicRow').classList.toggle('hidden', m !== 'word');
  $('rangeRow').classList.toggle('hidden', m === 'word');
}
document.querySelectorAll('.seg button').forEach((b) => {
  b.onclick = () => { draftMode = b.dataset.mode; markSettingsDirty(); syncModeUI(); };
});
for (const id of ['topicInput', 'rangeMin', 'rangeMax', 'sizeInput', 'winInput', 'turnSecInput', 'reactCdInput', 'pwSettingInput']) {
  $(id).addEventListener('input', markSettingsDirty);
  $(id).addEventListener('keydown', (e) => e.key === 'Enter' && saveRoomSettings());
}
for (const id of ['setSpectate', 'setRequests']) $(id).addEventListener('change', markSettingsDirty);
$('sizeInput').addEventListener('input', () => {
  $('sizeEcho').textContent = $('sizeInput').value;
  const n = intIn($('sizeInput').value, SIZE_MIN, SIZE_MAX);
  if (n) $('winInput').max = maxLines(n);
});
function saveRoomSettings() {
  const size = intIn($('sizeInput').value, SIZE_MIN, SIZE_MAX);
  if (!size) return toast(`보드 크기는 ${SIZE_MIN}~${SIZE_MAX} 사이로 입력하세요.`);
  const win = intIn($('winInput').value, 1, maxLines(size));
  if (!win) return toast(`${size}×${size} 보드는 1~${maxLines(size)}줄 빙고까지 정할 수 있어요.`);
  const turn = validTurn($('turnSecInput').value);
  if (turn === null) return toast(`차례 시간은 ${TURN_MIN}~${TURN_MAX}초 사이로 입력하세요.`);
  const cd = intIn($('reactCdInput').value, 0, 60);
  if (cd === null) return toast('이모티콘 쿨타임은 0~60초 사이로 입력하세요. (0은 제한 없음)');
  // 바뀐 것만 보냄
  const p = {};
  const mode = shownMode();
  if (mode !== state.mode) p.mode = mode;
  if (mode === 'word' && $('topicInput').value.trim() !== state.topic) p.topic = $('topicInput').value;
  if (mode === 'number') {
    const min = Number($('rangeMin').value), max = Number($('rangeMax').value);
    if (min !== state.range.min || max !== state.range.max) p.range = { min, max };
  }
  if (size !== state.size) p.size = size;
  if (win !== state.linesToWin) p.winLines = win;
  if (turn !== state.turnSeconds) p.turnSeconds = turn;
  if (cd !== state.reactionCooldown) p.reactionCooldown = cd;
  if ($('setSpectate').checked !== state.allowSpectate) p.allowSpectate = $('setSpectate').checked;
  if ($('setRequests').checked !== state.allowRequests) p.allowRequests = $('setRequests').checked;
  if ($('pwSettingInput').value.trim() !== (state.password || '')) p.password = $('pwSettingInput').value.trim();
  if (!Object.keys(p).length) { clearSettingsDirty(); render(); return toast('바뀐 설정이 없어요.'); }
  socket.emit('setSettings', p, (res) => {
    if (!res?.ok) return; // 오류 안내는 서버가 보냄
    clearSettingsDirty();
    toast('설정을 저장했어요.');
    render();
  });
}
$('saveSettingsBtn').onclick = saveRoomSettings;
// 상단 아이콘 버튼: 길게 누르면 설명 (휴대폰엔 마우스 올리기가 없어서)
document.querySelectorAll('[data-tip]').forEach((btn) => {
  let t;
  btn.addEventListener('pointerdown', () => { t = setTimeout(() => toast(btn.dataset.tip), 450); });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) btn.addEventListener(ev, () => clearTimeout(t));
});

// 보드 작성 (숫자·주제 공통)
const isNumberMode = () => state?.mode === 'number';
function wordInputs() {
  return [...$('wordGrid').querySelectorAll('input')];
}
const cellCount = () => (state?.size || 5) ** 2;
// n×n 보드 격자 (작성 칸·게임 보드 공통)
function applyGridSize(el) {
  const n = state?.size || 5;
  el.style.gridTemplateColumns = `repeat(${n}, minmax(0, 1fr))`;
  el.dataset.size = n;
  el.style.setProperty('--n', n);
}
function buildWordGrid(words) {
  borrowedWords.clear();
  const grid = $('wordGrid');
  grid.innerHTML = '';
  applyGridSize(grid);
  const num = isNumberMode();
  for (let i = 0; i < cellCount(); i++) {
    const inp = document.createElement('input');
    inp.maxLength = num ? 3 : 20;
    if (num) inp.inputMode = 'numeric';
    inp.placeholder = num ? '?' : String(i + 1);
    inp.value = words?.[i] ?? '';
    inp.addEventListener('input', markDuplicates);
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); wordInputs()[i + 1]?.focus(); }
    });
    grid.appendChild(inp);
  }
  markDuplicates();
  wordGridBuilt = true;
}
function markDuplicates() {
  const inputs = wordInputs();
  const count = new Map();
  inputs.forEach((i) => { const k = norm(i.value); if (k) count.set(k, (count.get(k) || 0) + 1); });
  const r = state?.range;
  inputs.forEach((i) => {
    const v = i.value.trim();
    // 숫자 모드: 범위 밖이거나 숫자가 아니면 빨간 표시
    const bad = isNumberMode() && v !== '' && (!/^\d+$/.test(v) || +v < r.min || +v > r.max);
    i.classList.toggle('dup', count.get(norm(v)) > 1 || bad);
  });
}
// 빈 칸 랜덤 채우기: 숫자는 범위 안에서 안 쓴 숫자, 주제 모드는 숨김
$('randomFillBtn').onclick = () => {
  const r = state.range;
  const inputs = wordInputs();
  const used = new Set(inputs.map((i) => i.value.trim()).filter(Boolean).map(Number));
  const pool = [];
  for (let n = r.min; n <= r.max; n++) if (!used.has(n)) pool.push(n);
  for (const inp of inputs) {
    if (inp.value.trim() || !pool.length) continue;
    inp.value = pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
  }
  markDuplicates();
};
$('clearFillBtn').onclick = () => { wordInputs().forEach((i) => { i.value = ''; }); markDuplicates(); };
$('bulkBtn').onclick = () => {
  // 숫자 모드는 띄어쓰기로도 구분, 주제 모드는 줄바꿈·쉼표만 (단어 안의 띄어쓰기 유지)
  const items = $('bulkInput').value.split(isNumberMode() ? /[\s,]+/ : /[\n,]/).map((s) => s.trim()).filter(Boolean);
  const inputs = wordInputs();
  inputs.forEach((inp, i) => { if (items[i] !== undefined) inp.value = items[i]; });
  markDuplicates();
  const c = cellCount();
  toast(`${Math.min(items.length, c)}개를 채웠습니다.${items.length > c ? ` (${c}개 초과분은 무시)` : ''}`);
};
// 빈 칸만 주어진 단어로 채움 (이미 쓴 단어와 겹치지 않게)
function fillEmpty(words, max = Infinity) {
  const inputs = wordInputs();
  const used = new Set(inputs.map((i) => norm(i.value)).filter(Boolean));
  const pool = words.filter((w) => !used.has(norm(w)));
  let filled = 0;
  for (const inp of inputs) {
    if (filled >= max) break;
    if (inp.value.trim() || !pool.length) continue;
    const w = pool.shift();
    used.add(norm(w));
    inp.value = w;
    filled++;
  }
  markDuplicates();
  return filled;
}
const emptyCount = () => wordInputs().filter((i) => !i.value.trim()).length;
// 다른 사람 단어는 보드의 절반까지만 (보드가 서로 너무 비슷해지지 않게)
const borrowedWords = new Set();
const borrowLimit = () => Math.floor(cellCount() / 2);
const borrowedNow = () => wordInputs().filter((i) => borrowedWords.has(norm(i.value))).length;
$('borrowBtn').onclick = () => {
  if (!emptyCount()) return toast('빈 칸이 없어요.');
  const allow = borrowLimit() - borrowedNow();
  if (allow <= 0) return toast(`다른 사람 단어는 ${borrowLimit()}칸까지만 가져올 수 있어요. 나머지는 직접 써 주세요!`);
  socket.emit('borrowWords', null, (res) => {
    if (!res?.ok) return toast(res?.error || '가져올 단어가 없어요.');
    const before = new Set(wordInputs().map((i) => norm(i.value)).filter(Boolean));
    const n = fillEmpty(res.words, allow);
    wordInputs().forEach((i) => { const k = norm(i.value); if (k && !before.has(k)) borrowedWords.add(k); });
    if (!n) return toast('가져올 수 있는 새 단어가 없어요.');
    const left = emptyCount();
    toast(left ? `다른 사람 단어로 ${n}칸을 채웠어요. 남은 ${left}칸은 직접 써 주세요!` : `다른 사람 단어로 ${n}칸을 채웠어요.`);
  });
};
$('submitWordsBtn').onclick = () => {
  // 서버 응답(ack)으로 성공 여부를 받아 편집 화면을 닫는다 (내용이 그대로여도 닫힘)
  socket.emit('setBoard', wordInputs().map((i) => i.value), (res) => {
    if (res?.ok) {
      wordEditing = false;
      wordGridBuilt = false;
      render();
    }
  });
};

let editorKey = '';
socket.on('state', (s) => {
  if (s.state !== 'lobby') {
    editing = null; wordEditing = false;
    $('settings').open = false;
    if (settingsDirty) clearSettingsDirty();
  }
  // 보드가 비어 있으면(아직 준비 전) 작성 화면 열기 — 숫자·주제 공통
  if (s.state === 'lobby' && s.me && !s.me.board && s.game !== 'omok') wordEditing = true;
  if (s.game === 'omok') wordEditing = false;
  if (!s.me) wordEditing = false; // 관전자
  // 모드·숫자 범위·보드 크기가 바뀌면 작성 칸을 새로 만듦
  const key = `${s.mode}:${s.range.min}-${s.range.max}:${s.size}`;
  if (key !== editorKey) { editorKey = key; wordGridBuilt = false; }
  if (!wordEditing) wordGridBuilt = false;
  turnDeadline = s.turnMsLeft != null ? Date.now() + s.turnMsLeft : null;
  resultDeadline = s.resultMsLeft != null ? Date.now() + s.resultMsLeft : null;
  offline = false;
  pendingFx = diffForFx(s);
  noticeSpectators(s);
  const backToLobby = state && state.state !== 'lobby' && s.state === 'lobby';
  state = s;
  if (backToLobby && roomTab !== 'game') setTab('game');
  render();
});

const resetToHome = () => {
  clearSession();
  $('requestBars').innerHTML = '';
  setTab('game'); closeEmoji();
  clearInterval(timerHandle); omokKey = '';
  state = null; editing = null; wordEditing = false; wordGridBuilt = false; offline = false;
  view = 'home';
  emitBrowse(); // 홈에서도 접속자 수를 보여주기 위해 구독
  render();
};
socket.on('session', saveSession);
socket.on('left', (msg) => { if (msg) toast(msg); resetToHome(); });
socket.on('kicked', (msg) => { toast(msg); resetToHome(); });
socket.on('errorMsg', toast);

// 접속(재접속 포함) 시 저장된 세션이 있으면 원래 자리로 복귀
socket.on('connect', () => {
  const sess = loadSession();
  if (!sess) return emitBrowse();
  socket.emit('resume', sess, (res) => {
    if (res?.ok) return;
    if (state) toast('게임에 다시 들어가지 못했습니다. (방이 끝났거나 시간이 지났습니다)');
    resetToHome();
  });
});
socket.on('disconnect', (reason) => {
  if (!state) return;
  if (reason === 'io server disconnect') return; // 서버가 내보낸 경우 (kicked 에서 처리)
  offline = true;
  render();
});

// ---------- 귀여운 연출 ----------
// 환경 설정 (기기에 저장)
const SETTINGS_KEY = 'bingoSettings';
const settings = { effects: true, vibrate: true, sound: true };
try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}); } catch {}
function saveSettings() { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch {} }
// 연출을 끈 경우 또는 기기의 '동작 줄이기' 설정이 켜진 경우 연출 생략
const sysReduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const noFx = () => sysReduceMotion || !settings.effects;
const fxLayer = document.createElement('div');
fxLayer.id = 'fx';
document.body.appendChild(fxLayer);
const FX_COLORS = ['#ff8fab', '#ffc94d', '#7bdff2', '#9be7b4', '#c3a6ff', '#ffa69e'];
const FX_SHAPES = ['★', '♥', '●', '✦'];
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const buzz = (p) => { if (!settings.vibrate) return; try { navigator.vibrate?.(p); } catch {} };

// 효과음: 파일 없이 브라우저에서 직접 만든 짧은 소리 (첫 터치 뒤부터 재생 가능)
let audioCtx = null;
function audio() {
  if (!audioCtx) { try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return null; } }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}
document.addEventListener('pointerdown', () => { if (settings.sound) audio(); }, { once: true, capture: true });
// notes: [주파수(Hz), 시작(초), 길이(초), 크기]
function tones(notes, type = 'triangle') {
  if (!settings.sound) return;
  const ctx = audio();
  if (!ctx) return;
  const t0 = ctx.currentTime + 0.02;
  for (const [f, at, len, vol = 0.18] of notes) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type; o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t0 + at);
    g.gain.exponentialRampToValueAtTime(vol, t0 + at + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + len);
    o.connect(g).connect(ctx.destination);
    o.start(t0 + at); o.stop(t0 + at + len + 0.05);
  }
}
const sfx = {
  // 내 줄 빙고: 통통 튀는 띠링 (줄이 많아질수록 한 음 높게)
  line: (n = 1) => { const k = Math.pow(2, Math.min(n - 1, 4) / 12 * 2); tones([[784 * k, 0, 0.16], [1175 * k, 0.09, 0.28], [1568 * k, 0.18, 0.35, 0.12]]); },
  // 내가 순위 확정: 짧은 팡파르
  win: () => tones([[523, 0, 0.18], [659, 0.12, 0.18], [784, 0.24, 0.18], [1047, 0.36, 0.5, 0.2], [1319, 0.36, 0.5, 0.1]]),
  // 다른 사람 빙고: 작은 딩
  other: () => tones([[988, 0, 0.22, 0.08]], 'sine'),
};

function addFx(el, ms) {
  fxLayer.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

// 터치한 자리에서 반짝이가 톡 터짐
function burst(x, y, n = 7) {
  if (noFx()) return;
  for (let i = 0; i < n; i++) {
    const s = document.createElement('span');
    s.className = 'fx-p';
    s.textContent = pick(FX_SHAPES);
    const ang = (Math.PI * 2 * i) / n + Math.random() * 0.6;
    const dist = 26 + Math.random() * 22;
    s.style.left = x + 'px';
    s.style.top = y + 'px';
    s.style.color = pick(FX_COLORS);
    s.style.setProperty('--dx', Math.cos(ang) * dist + 'px');
    s.style.setProperty('--dy', Math.sin(ang) * dist + 'px');
    s.style.setProperty('--rot', (Math.random() * 180 - 90) + 'deg');
    s.style.fontSize = 10 + Math.random() * 8 + 'px';
    addFx(s, 700);
  }
}

// ---------- 관전 알림: 잠깐 뜨는 알림 + 플레이어 탭 숫자 ----------
let knownSpecs = null, knownSpecRoom = '';
const newSpecIds = new Set(); // 플레이어 탭에서 아직 확인하지 않은 새 관전자
let newSpecSeen = new Set(); // 지금 플레이어 탭에서 NEW로 강조할 관전자
function noticeSpectators(s) {
  const ids = new Map(s.spectators.map((x) => [x.id, x.name]));
  if (knownSpecs && knownSpecRoom === s.code) {
    for (const [id, name] of ids) {
      if (knownSpecs.has(id) || id === socket.id) continue;
      specToast(name);
      if (roomTab === 'players') newSpecSeen.add(id); else newSpecIds.add(id);
    }
    for (const id of [...newSpecIds]) if (!ids.has(id)) newSpecIds.delete(id);
  } else { newSpecIds.clear(); newSpecSeen.clear(); }
  knownSpecs = new Set(ids.keys()); knownSpecRoom = s.code;
  updateSpecBadge();
}
function updateSpecBadge() {
  const btn = document.querySelector('#roomTabs [data-tab=players]');
  let dot = btn.querySelector('.unread');
  if (!newSpecIds.size) { dot?.remove(); return; }
  if (!dot) { dot = document.createElement('span'); dot.className = 'unread'; btn.appendChild(dot); }
  dot.textContent = newSpecIds.size;
}
function specToast(name) {
  const t = document.createElement('div');
  t.className = 'spec-toast';
  const nm = document.createElement('b');
  nm.textContent = name;
  t.append(nm, '님이 관전을 시작했어요');
  $('specToasts').appendChild(t);
  setTimeout(() => t.classList.add('out'), 2200);
  setTimeout(() => t.remove(), 2600);
}

// ---------- 오목 판 ----------
let omokKey = '';
function renderOmok(myTurn) {
  const o = state.omok;
  const el = $('omokBoard');
  const n = o.size;
  const key = `${o.stones}|${o.last}|${myTurn}|${state.state}|${(o.winLine || []).join(',')}`;
  if (key === omokKey && el.childElementCount) return;
  const placedNew = omokKey && o.last != null && !omokKey.startsWith(o.stones);
  omokKey = key;
  el.style.setProperty('--n', n);
  el.innerHTML = '';
  const win = new Set(o.winLine || []);
  const stars = new Set([3, 7, 11].flatMap((r) => [3, 7, 11].map((c) => r * n + c)));
  const canPlace = myTurn && state.state === 'playing' && !offline;
  for (let i = 0; i < n * n; i++) {
    const c = document.createElement('div');
    const r = Math.floor(i / n), col = i % n;
    c.className = 'pt' + (r === 0 ? ' top' : '') + (r === n - 1 ? ' bottom' : '') + (col === 0 ? ' left' : '') + (col === n - 1 ? ' right' : '');
    if (stars.has(i)) c.classList.add('star');
    const s = o.stones[i];
    if (s !== '.') {
      const st = document.createElement('i');
      st.className = 'stone ' + s + (i === o.last ? ' last' : '') + (win.has(i) ? ' win' : '') + (i === o.last && placedNew && !noFx() ? ' drop' : '');
      c.appendChild(st);
    } else if (canPlace) {
      c.classList.add('open');
      c.onclick = () => socket.emit('place', i);
    }
    el.appendChild(c);
  }
}

// 한 줄 안내: 칸 안에 다 들어가도록 글자 크기를 줄임
function fitOneLine() {
  const st = $('status');
  st.style.fontSize = '';
  if (!st.classList.contains('one-line')) return;
  requestAnimationFrame(() => {
    let size = parseFloat(getComputedStyle(st).fontSize);
    while (st.scrollWidth > st.clientWidth && size > 10) { size -= 0.5; st.style.fontSize = size + 'px'; }
  });
}
window.addEventListener('resize', fitOneLine);

// 젤리처럼 말랑하게 눌리는 효과
function squish(el) {
  if (noFx()) return;
  el.classList.remove('squish');
  void el.offsetWidth; // 애니메이션 재시작
  el.classList.add('squish');
}

document.addEventListener('pointerdown', (e) => {
  const t = e.target.closest('button, .cell.clickable, .room-item:not(.disabled), .check');
  if (!t || t.disabled) return;
  burst(e.clientX, e.clientY);
  squish(t);
});

// 화면 가운데에 통통 튀는 말풍선
function banner(text, kind = '') {
  const b = document.createElement('div');
  b.className = 'fx-banner ' + kind;
  b.textContent = text;
  addFx(b, 1900);
}

// 색종이
function confetti(n = 80) {
  if (noFx()) return;
  for (let i = 0; i < n; i++) {
    const c = document.createElement('i');
    c.className = 'fx-confetti';
    c.style.left = Math.random() * 100 + 'vw';
    c.style.background = pick(FX_COLORS);
    c.style.setProperty('--drift', (Math.random() * 160 - 80) + 'px');
    c.style.setProperty('--spin', (Math.random() * 720 - 360) + 'deg');
    c.style.animationDuration = 1.6 + Math.random() * 1.4 + 's';
    c.style.animationDelay = Math.random() * 0.4 + 's';
    if (Math.random() < 0.4) c.style.borderRadius = '50%';
    addFx(c, 3500);
  }
}

// 3줄 빙고: 큰 "BINGO!" + 색종이
function celebrate(sub) {
  const wrap = document.createElement('div');
  wrap.className = 'fx-celebrate';
  const big = document.createElement('div');
  big.className = 'fx-big';
  [...'BINGO!'].forEach((ch, i) => {
    const s = document.createElement('span');
    s.textContent = ch;
    s.style.animationDelay = i * 0.08 + 's';
    s.style.color = FX_COLORS[i % FX_COLORS.length];
    big.appendChild(s);
  });
  const small = document.createElement('div');
  small.className = 'fx-sub';
  small.textContent = sub;
  wrap.append(big, small);
  wrap.onclick = () => wrap.remove();
  addFx(wrap, 2800);
  confetti();
  buzz([40, 60, 40]);
}

// 이전 상태와 비교해 새로 생긴 일에만 연출
let fxPrev = null;
function diffForFx(s) {
  const prev = fxPrev;
  const marked = new Set((s.me?.marked || []).flatMap((m, i) => (m ? [i] : [])));
  const lines = new Set((s.me?.completed || []).map((l) => l.join(',')));
  const ranks = new Map(s.players.map((p) => [p.id, p.rank]));
  fxPrev = { code: s.code, state: s.state, marked, lines, ranks };

  const res = { newMarked: new Set(), newLines: [] };
  // 첫 화면·다른 방·게임 시작 직후·대기실 복귀 때는 연출 없음
  if (!prev || prev.code !== s.code || prev.state === 'lobby' || s.state === 'lobby') return res;

  for (const i of marked) if (!prev.marked.has(i)) res.newMarked.add(i);
  res.newLines = (s.me?.completed || []).filter((l) => !prev.lines.has(l.join(',')));
  // 새로 터치 가능한 줄이 생기면 알려줌

  // 순위가 새로 정해진 사람
  for (const p of s.players) {
    if (p.rank == null || prev.ranks.get(p.id) != null) continue;
    const isLast = s.game === 'omok' ? p.rank === 2 : s.state === 'ended' && p.lines < s.linesToWin;
    if (p.id === socket.id) {
      if (isLast) banner('아쉬워요! 다음엔 꼭 💪', 'sad');
      else { setTimeout(() => celebrate(s.game === 'omok' ? '오목 완성! 🎉' : `${p.rank}등 축하해요! 🎉`), 350); sfx.win(); }
    } else if (!isLast) {
      banner(s.game === 'omok' ? `${p.name}님 승리! 🎉` : `${p.name}님 ${p.rank}등 빙고! 🎉`, 'other');
      sfx.other();
    }
  }
  if (res.newLines.length) {
    const me = s.players.find((p) => p.id === socket.id);
    if (me && me.lines < s.linesToWin) {
      banner(`${me.lines}줄 빙고! ✨`);
      buzz(30);
      sfx.line(me.lines);
    }
  }
  return res;
}

// ---------- 빠른 반응 스티커 ----------
// 30초에 한 번: 서버가 남은 시간을 알려주고, 스티커 줄 위에 카운트다운 표시
let reactCooldownUntil = 0;
let reactTimer = null;
function startReactCooldown(ms) {
  reactCooldownUntil = Date.now() + ms;
  const bar = $('reactBar');
  const cd = $('reactCooldown');
  clearInterval(reactTimer);
  const tick = () => {
    const left = Math.ceil((reactCooldownUntil - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(reactTimer);
      bar.classList.remove('cooldown');
      cd.classList.add('hidden');
      return;
    }
    bar.classList.add('cooldown');
    cd.classList.remove('hidden');
    cd.textContent = `${left}초 후 다시 보낼 수 있어요`;
  };
  tick();
  reactTimer = setInterval(tick, 250);
}
document.querySelectorAll('#reactBar button').forEach((btn) => {
  btn.onclick = () => {
    if (Date.now() < reactCooldownUntil) return;
    socket.emit('react', btn.dataset.react, (res) => {
      if (res?.waitMs) startReactCooldown(res.waitMs);
    });
  };
});

// 받은 이모티콘: 화면에 크게 뿅 튀어나왔다가 사라짐 (보낸 사람 이름표)
socket.on('reaction', ({ id, from, name }) => {
  const box = document.createElement('div');
  box.className = 'fx-sticker' + (noFx() ? ' still' : '');
  // 여러 개가 겹치지 않게 위치를 조금씩 흩뿌림
  box.style.left = 18 + Math.random() * 64 + '%';
  box.style.top = 22 + Math.random() * 40 + '%';
  box.style.setProperty('--tilt', (Math.random() * 16 - 8) + 'deg');
  const img = document.createElement('img');
  img.src = `stickers/${id}.webp`;
  img.alt = '';
  const tag = document.createElement('div');
  tag.className = 'fx-sticker-name';
  tag.textContent = from === socket.id ? '나' : name;
  box.append(img, tag);
  addFx(box, 2400);
});

// ---------- 렌더링 ----------
function render() {
  $('home').classList.toggle('hidden', !!state || view !== 'home');
  $('browse').classList.toggle('hidden', !!state || view !== 'browse');
  $('room').classList.toggle('hidden', !state);
  if (!state) return renderBrowse();

  const me = state.players.find((p) => p.id === socket.id);
  const spectating = !!state.spectating;
  const my = state.me || { board: null, marked: [], completed: [] }; // 관전자는 보드 없음
  const isHost = state.hostId === socket.id;
  const myTurn = state.turnPlayerId === socket.id;
  const inLobby = state.state === 'lobby';
  const wordMode = state.mode === 'word';

  $('roomCode').textContent = state.code;
  $('memberCount').textContent = `인원 ${state.players.length}/${state.maxPlayers}${state.spectators.length ? ` · 관전 ${state.spectators.length}` : ''}`;
  $('specBar').classList.toggle('hidden', !spectating);
  $('inviteBtn').classList.toggle('hidden', !isHost || state.solo);
  $('room').classList.toggle('solo', !!state.solo);
  $('joinPlayBtn').classList.toggle('hidden', !(spectating && inLobby && state.players.length < state.maxPlayers));

  // 방 설정 (대기실에서만, 방장만). 처음 방을 볼 때만 펼쳐 두고 이후엔 접힌 상태로 요약만
  const showSettings = inLobby && isHost;
  $('settings').classList.toggle('hidden', !showSettings);
  if (showSettings && settingsOpenedFor !== state.code) {
    settingsOpenedFor = state.code;
    $('settings').open = false; // 처음엔 접어 둠 (보드 공간 확보)
  }
  $('settingsSummary').textContent = [
    state.hasPassword ? '비밀번호 있음' : '비밀번호 없음',
    state.allowSpectate ? '관전 허용' : '관전 안 받음',
    state.allowRequests ? '입장 요청 허용' : '입장 요청 안 받음',
  ].join(' · ');
  if (showSettings && !settingsDirty) {
    // 저장하지 않은 변경이 없을 때만 서버 값으로 채움 (고치는 중엔 덮어쓰지 않음)
    $('topicInput').value = state.topic;
    $('rangeMin').value = state.range.min;
    $('rangeMax').value = state.range.max;
    $('sizeInput').value = state.size;
    $('sizeEcho').textContent = state.size;
    $('winInput').value = state.linesToWin;
    $('winInput').max = maxLines(state.size);
    $('turnSecInput').value = state.turnSeconds;
    $('reactCdInput').value = state.reactionCooldown ?? 10;
    $('setSpectate').checked = state.allowSpectate;
    $('setRequests').checked = state.allowRequests;
    $('pwSettingInput').value = state.password || '';
  }
  if (showSettings) syncModeUI();

  // 주제 / 숫자 범위 안내 (모두에게 표시)
  $('room').classList.toggle('mode-word', wordMode);
  $('room').classList.toggle('in-lobby', inLobby);
  const banner = $('topicBanner');
  banner.classList.remove('hidden');
  banner.innerHTML = '';
  // 「항목 : 값」을 글자로, 항목 단위로만 줄바꿈
  // [긴 이름, 짧은 이름(휴대폰), 값, 휴대폰에선 숨김]
  const omok = state.game === 'omok';
  $('room').classList.toggle('omok', omok);
  const rules = omok ? [
    ['게임', '게임', '오목'],
    ['판', '판', '15 X 15'],
    ['승리 조건', '승리', '5목'],
    ['타이머', '타이머', `${state.turnSeconds}초`],
    ['이모티콘', '이모티콘', state.reactionCooldown ? `${state.reactionCooldown}초마다` : '제한 없음', true],
    ['인원', '인원', `${state.players.length}/2${state.spectators.length ? ` (관전 ${state.spectators.length})` : ''}`, true],
  ] : [
    wordMode ? ['주제', '주제', state.topic || '(방장이 정하는 중)'] : ['숫자 범위', '범위', `${state.range.min} ~ ${state.range.max}`],
    ['빙고 판', '판', `${state.size} X ${state.size}`],
    ['승리 조건', '승리', `${state.linesToWin} 빙고`],
    ['타이머', '타이머', `${state.turnSeconds}초`],
    ['이모티콘', '이모티콘', state.reactionCooldown ? `${state.reactionCooldown}초마다` : '제한 없음', true],
    ['인원', '인원', `${state.players.length}/${state.maxPlayers}${state.spectators.length ? ` (관전 ${state.spectators.length})` : ''}`, true],
  ];
  rules.forEach(([k, ks, v, wideOnly], i) => {
    if (i) { const sep = document.createElement('span'); sep.className = 'tb-sep' + (wideOnly ? ' wide-only' : ''); sep.textContent = '|'; banner.append(sep); }
    const sp = document.createElement('span');
    sp.className = 'tb-seg' + (i % 2 ? ' col2' : '') + (i === rules.length - 1 && i % 2 === 0 ? ' span2' : '') + (wideOnly ? ' wide-only' : '');
    const kl = document.createElement('span'); kl.className = 'tb-k'; kl.textContent = `${k} : `;
    const ksh = document.createElement('span'); ksh.className = 'tb-ks'; ksh.textContent = `${ks} `;
    const val = document.createElement('strong'); val.textContent = v;
    sp.append(kl, ksh, val);
    banner.append(sp);
  });
  $('emojiNote').textContent = state.reactionCooldown ? `누르면 바로 보내져요 · ${state.reactionCooldown}초마다 보낼 수 있어요` : '누르면 바로 보내져요';

  // 상태 메시지
  const status = $('status');
  status.classList.toggle('one-line', inLobby && wordEditing && !wordMode && !spectating);
  status.classList.toggle('my-turn', myTurn);
  clearInterval(timerHandle);
  if (offline) {
    status.classList.remove('my-turn');
    status.textContent = '⚠️ 연결이 끊겼습니다. 다시 연결하는 중...';
  } else if (omok && inLobby) {
    status.textContent = state.players.length < 2
      ? (spectating ? '대기실 — 상대를 기다리는 중' : '상대를 기다리는 중 · 초대하거나 방 코드를 알려 주세요')
      : isHost ? '2명이 모였어요 · 「게임 시작」을 누르세요' : spectating ? '대기실 — 곧 시작해요' : '준비 완료 · 방장이 시작하면 바로 둬요';
  } else if (omok && state.state === 'playing') {
    const turnP = state.players.find((p) => p.id === state.turnPlayerId);
    const blackId = state.omok.black;
    const col = (id) => (blackId === id ? '흑' : '백');
    const update = () => {
      if (!state) { clearInterval(timerHandle); return; }
      const left = Math.max(0, Math.ceil((turnDeadline - Date.now()) / 1000));
      status.textContent = spectating ? `관전 중 · ${turnP?.name}님(${col(turnP?.id)}) 차례 (${left}초)`
        : myTurn ? `내 차례! ${col(socket.id)}돌을 놓으세요 (${left}초)` : `${turnP?.name}님(${col(turnP?.id)})의 차례 (${left}초)`;
    };
    update();
    timerHandle = setInterval(update, 250);
  } else if (inLobby) {
    const readyCnt = state.players.filter((p) => p.ready).length;
    if (spectating) {
      status.textContent = `대기실 — 준비 완료 ${readyCnt}/${state.players.length}명`;
    } else if (wordEditing) {
      status.textContent = wordMode
        ? `주제에 맞는 단어 ${cellCount()}개를 작성하세요.\n(띄어쓰기가 달라도 같은 답으로 인정돼요)`
        : `${state.range.min}~${state.range.max} 사이 숫자 ${cellCount()}개를 정하고 「작성 완료」를 누르세요`;
    } else if (isHost) {
      status.textContent = state.players.length < 2
        ? '참가자를 기다리는 중\n2명 이상이면 시작할 수 있어요.'
        : `준비 완료 ${readyCnt}/${state.players.length}명\n모두 준비하면 시작할 수 있어요.`;
    } else {
      status.textContent = `준비 완료!\n다른 플레이어를 기다리는 중 (${readyCnt}/${state.players.length})`;
    }
  } else if (state.state === 'playing') {
    const turnP = state.players.find((p) => p.id === state.turnPlayerId);
    const what = wordMode ? '단어' : '숫자';
    const update = () => {
      const left = Math.max(0, Math.ceil((turnDeadline - Date.now()) / 1000));
      if (spectating) status.textContent = `관전 중 · ${turnP?.name}님의 차례 (${left}초)`;
      else if (me?.finished) status.textContent = `🎉 ${me.rank}등으로 빙고!\n관전 중 · ${turnP?.name}님 차례 (${left}초)`;
      else status.textContent = myTurn ? `내 차례! ${what}를 선택하세요 (${left}초)` : `${turnP?.name}님의 차례 (${left}초)`;
    };
    update();
    timerHandle = setInterval(update, 250);
  } else {
    const ranked = [...state.players].sort((a, b) => a.rank - b.rank);
    // 결과를 보여주고 몇 초 뒤 대기실로 자동 복귀
    const winner = omok && ranked[0]?.rank === 1 && ranked[1]?.rank === 2 ? ranked[0] : null;
    const result = omok
      ? (winner ? `🏁 ${winner.id === socket.id ? '승리!' : `${winner.name}님 승리`} · 오목 완성` : '🏁 무승부')
      : '🏁 게임 종료 · ' + ranked.map((p) => `${p.rank}등 ${p.name}`).join(' · ');
    const update = () => {
      const left = Math.max(0, Math.ceil((resultDeadline - Date.now()) / 1000));
      status.textContent = `${result}\n${left}초 후 대기실로 돌아가요`;
    };
    update();
    timerHandle = setInterval(update, 250);
  }
  fitOneLine();

  // 보드 작성 화면 (숫자·주제 공통)
  const showWordEditor = inLobby && wordEditing;
  $('wordEditor').classList.toggle('hidden', !showWordEditor);
  // 관전자: 대기실에선 빈 화면 대신 안내 + 준비 상태
  const showSpecWait = inLobby && spectating;
  $('specWait').classList.toggle('hidden', !showSpecWait);
  if (showSpecWait) {
    const ready = state.players.filter((p) => p.ready).length;
    $('specWaitSub').textContent = `플레이어 ${state.players.length}명 중 ${ready}명 준비 완료`;
    const list = $('specWaitList');
    list.innerHTML = '';
    for (const p of state.players) {
      const sp = document.createElement('span');
      sp.className = p.ready ? 'ready' : '';
      sp.textContent = `${p.name} · ${p.ready ? '준비 완료' : '작성 중'}`;
      list.appendChild(sp);
    }
  }
  $('randomFillBtn').classList.toggle('hidden', wordMode);
  $('borrowBtn').classList.toggle('hidden', !wordMode);
  $('bulkInput').placeholder = wordMode
    ? `줄바꿈 또는 쉼표(,)로 구분해서 ${cellCount()}개 입력\n예) 괴물, 살인의 추억, 기생충, ...`
    : `쉼표(,)나 띄어쓰기로 구분해서 숫자 ${cellCount()}개 입력\n예) 3, 17, 42, 8, ...`;
  if (showWordEditor && !wordGridBuilt) buildWordGrid(my.board || my.draft);

  // 보드
  const board = $('board');
  board.classList.toggle('hidden', showWordEditor || !my.board);
  board.classList.toggle('words', wordMode);
  board.innerHTML = '';
  applyGridSize(board);
  const bingoCells = new Set((my.completed || []).flat());
  const fx = pendingFx || { newMarked: new Set(), newLines: [] };
  pendingFx = null;
  // 새로 완성된 줄: 칸별로 순서대로 점프
  const waveDelay = new Map();
  fx.newLines.forEach((line) => line.forEach((idx, k) => {
    if (!waveDelay.has(idx)) waveDelay.set(idx, 0.25 + k * 0.07);
  }));
  const cells = my.board || [];
  cells.forEach((value, idx) => {
    const el = document.createElement('div');
    el.className = 'cell';
    {
      el.textContent = value;
      const marked = my.marked[idx];
      if (bingoCells.has(idx)) el.classList.add('bingo');
      else if (marked) el.classList.add('marked');
      if (!noFx()) {
        if (waveDelay.has(idx)) {
          el.classList.add('wave');
          el.style.animationDelay = waveDelay.get(idx) + 's';
        } else if (fx.newMarked.has(idx)) {
          el.classList.add('pop');
        }
      }
      if (myTurn && !marked && !offline) {
        el.classList.add('clickable');
        el.onclick = () => socket.emit('call', value);
      }
    }
    board.appendChild(el);
  });

  // 오목 판
  $('omokStage').classList.toggle('hidden', !omok);
  if (omok) { board.classList.add('hidden'); renderOmok(myTurn); }

  // 컨트롤
  $('lobbyControls').classList.toggle('hidden', !inLobby || showWordEditor || spectating);
  $('shuffleBtn').classList.toggle('hidden', !my.board);
  $('startBtn').classList.toggle('hidden', !isHost);
  $('startBtn').disabled = state.players.length < 2 || state.players.some((p) => !p.ready) || (wordMode && !state.topic);
  $('shuffleBtn').classList.toggle('hidden', !my.board || omok);
  $('editWordsBtn').classList.toggle('hidden', omok);
  $('endControls').classList.toggle('hidden', state.state !== 'ended' || !isHost);

  // 플레이어 목록
  const list = $('playerList');
  list.innerHTML = '';
  for (const p of state.players) {
    const li = document.createElement('li');
    if (p.id === state.turnPlayerId) li.classList.add('turn');
    if (p.finished) li.classList.add('done');
    if (p.id === socket.id) li.classList.add('me');
    const name = document.createElement('span');
    name.className = 'pname';
    name.textContent = p.name;
    const info = document.createElement('span');
    let html = '';
    if (!p.connected) {
      li.classList.add('offline');
      html += '<span class="badge off">연결 끊김</span> ';
    }
    if (p.id === state.hostId) html += '<span class="badge host">방장</span> ';
    if (p.bot) html += `<span class="badge bot">컴퓨터${state.botLevel ? ` · ${{ easy: '쉬움', normal: '보통', hard: '어려움' }[state.botLevel]}` : ''}</span> `;
    if (p.bot && inLobby) html = html.replace('<span class="badge host">방장</span> ', '');
    if (omok) {
      if (!inLobby && p.color) html += `<span class="badge stone ${p.color}">${p.color === 'b' ? '흑' : '백'}</span> `;
      if (p.rank) html += `<span class="badge win">${p.rank === 1 && state.players.some((x) => x.rank === 2) ? '승리' : p.rank === 1 ? '무승부' : '패배'}</span>`;
    } else if (inLobby) {
      html += p.ready ? '<span class="badge ready">준비 완료</span>' : '<span class="badge writing">작성 중</span>';
    } else if (!inLobby) {
      html += p.rank
        ? `<span class="badge win">${p.rank}등</span>`
        : `<span class="badge lines">${Math.min(p.lines, state.linesToWin)} / ${state.linesToWin} 빙고</span>`;
    }
    info.innerHTML = html;
    if (isHost && p.id !== socket.id && !p.bot) info.appendChild(kickBtn(p.id, p.name));
    li.append(name, info);
    list.appendChild(li);
  }

  for (const sp of state.spectators) {
    const li = document.createElement('li');
    li.className = 'spectator' + (sp.id === socket.id ? ' me' : '') + (newSpecSeen.has(sp.id) ? ' new' : '');
    const name = document.createElement('span');
    name.className = 'pname';
    name.textContent = sp.name;
    if (newSpecSeen.has(sp.id)) { const nw = document.createElement('span'); nw.className = 'new-tag'; nw.textContent = 'NEW'; name.append(' ', nw); }
    const info = document.createElement('span');
    info.innerHTML = '<span class="badge">관전</span>';
    if (isHost) info.appendChild(kickBtn(sp.id, sp.name));
    li.append(name, info);
    list.appendChild(li);
  }

  renderLastRound(inLobby, spectating);

  // 호출된 항목
  const calledEl = $('calledList');
  calledEl.innerHTML = '';
  for (const v of state.called) {
    const s = document.createElement('span');
    s.textContent = v;
    calledEl.appendChild(s);
  }

  $('playersCount').textContent = `${state.players.length}명${state.spectators.length ? ` · 관전 ${state.spectators.length}명` : ''}`;
  $('calledCount').textContent = state.called.length ? `${state.called.length}개` : '';
  const lastCalled = calledEl.lastElementChild;
  if (lastCalled) lastCalled.classList.add('last');

  // 채팅 + 게임 소식: 채팅·이모티콘은 말풍선, 나머지는 회색 알림 줄
  renderChatLog();
}

// 주제 빙고: 지난 판에 다른 사람들이 쓴 단어
// 처음엔 접혀 있고, 펼치면 「⭐ 인기 단어」 탭과 사람별 탭으로 나눠 봄
let lrTab = 'star';
let lrKey = '';
function renderLastRound(inLobby, spectating) {
  const lr = state.lastRound;
  const others = (lr?.boards || []).filter((b) => b.id !== socket.id);
  const show = inLobby && !!lr && others.length > 0;
  $('lastRound').classList.toggle('hidden', !show);
  if (!show) return;
  // 새 판 결과가 오면 다시 접고 첫 탭으로
  const key = `${lr.topic}|${lr.called.length}|${others.map((b) => b.name).join(',')}`;
  if (key !== lrKey) { lrKey = key; lrTab = 'star'; $('lastRound').open = false; }
  $('lastRoundCount').textContent = `(${others.length}명)`;
  const editingNow = wordEditing && !spectating;
  $('lastRoundHint').textContent = `주제: ${lr.topic || '-'} · 노란 단어는 지난 판에 불린 단어${editingNow ? ' · 누르면 빈 칸에 추가' : ' · 「보드 수정」 중에 누르면 빈 칸에 추가'}`;
  const called = new Set(lr.called.map(norm));
  const mine = new Set(editingNow ? wordInputs().map((i) => norm(i.value)).filter(Boolean) : []);

  // 탭
  const tabs = $('lastRoundTabs');
  tabs.innerHTML = '';
  const tabList = [['star', '⭐ 인기 단어'], ...others.map((b, i) => [`p${i}`, `${b.name}${b.rank ? ` · ${b.rank}등` : ''}`])];
  if (!tabList.some(([k]) => k === lrTab)) lrTab = 'star';
  for (const [k, label] of tabList) {
    const t = document.createElement('button');
    t.type = 'button';
    t.className = 'lr-tab' + (k === lrTab ? ' active' : '');
    t.textContent = label;
    t.onclick = () => { lrTab = k; render(); };
    tabs.appendChild(t);
  }

  // 단어 목록
  let words; // [{w, count}]
  if (lrTab === 'star') {
    // 여러 사람이 겹쳐 쓴 단어 + 지난 판에 불린 단어
    const cnt = new Map();
    for (const b of others) for (const w of b.words) {
      const k = norm(w);
      const cur = cnt.get(k) || { w, count: 0 };
      cur.count++;
      cnt.set(k, cur);
    }
    words = [...cnt.values()].filter((x) => x.count >= 2 || called.has(norm(x.w)))
      .sort((x, y) => y.count - x.count || Number(called.has(norm(y.w))) - Number(called.has(norm(x.w))))
      .slice(0, 12); // 인기 단어는 상위 12개까지만 (나머지는 사람 탭에서)
  } else {
    words = others[Number(lrTab.slice(1))].words.map((w) => ({ w, count: 1 }));
  }
  const box = $('lastRoundList');
  box.innerHTML = '';
  if (!words.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = '겹치거나 불린 단어가 없어요. 사람 탭을 눌러 보세요.';
    box.appendChild(p);
    return;
  }
  const chips = document.createElement('div');
  chips.className = 'lr-words';
  for (const { w, count } of words) {
    const c = document.createElement(editingNow ? 'button' : 'span');
    c.className = 'lr-chip' + (called.has(norm(w)) ? ' called' : '') + (mine.has(norm(w)) ? ' have' : '');
    c.textContent = lrTab === 'star' && count >= 2 ? `${w} ×${count}` : w;
    if (editingNow) {
      c.type = 'button';
      c.onclick = () => {
        const n = fillEmpty([w]);
        if (!n) return toast(mine.has(norm(w)) ? '이미 내 보드에 있는 단어예요.' : '빈 칸이 없어요.');
        c.classList.add('have');
        mine.add(norm(w));
      };
    }
    chips.appendChild(c);
  }
  box.appendChild(chips);
}

function kickBtn(id, name) {
  const b = document.createElement('button');
  b.className = 'kick-btn';
  b.textContent = '강퇴';
  b.onclick = () => kickUser(id, name);
  return b;
}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 2500);
}
