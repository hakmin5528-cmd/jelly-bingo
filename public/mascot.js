// 메인 마스코트: 말랑 젤리
// - 대기: 웅크렸다 폴짝 뛰고 착지하며 출렁
// - 드래그: 잡은 부분이 말랑하게 늘어나고, 놓으면 탱글탱글 흔들리며 복귀
// - 색상: data-color (pink, white, lemon, mint, sky, grape, choco)
(() => {
  const host = document.getElementById('mascot');
  if (!host) return;
  const INK = '#2b2b2b';
  const PALETTE = {
    pink:  { top: '#ffa6c9', bottom: '#ff6fa5', shade: '#e04b86', cheek: '#ff4f8f' },
    white: { top: '#ffffff', bottom: '#f3f3f3', shade: '#cfcfcf', cheek: '#ff8fb0' },
    lemon: { top: '#fff4a8', bottom: '#ffd84d', shade: '#e0b000', cheek: '#ff8f6b' },
    mint:  { top: '#c4f5e3', bottom: '#6fdcb8', shade: '#35b08c', cheek: '#ff7fa0' },
    sky:   { top: '#cdeaff', bottom: '#7cc6f5', shade: '#3f95d0', cheek: '#ff7fa0' },
    grape: { top: '#e6dbff', bottom: '#b597f5', shade: '#845fdc', cheek: '#ff7fb5' },
    choco: { top: '#b98a6a', bottom: '#8a5a3c', shade: '#5e3a24', cheek: '#ff8fa8' },
  };
  const W = 200, H = 170;
  const CX = 100, BASE = 146; // 바닥선
  const RX = 56, RY = 60;
  const N = 28;
  const reduce = () => (typeof noFx === 'function' ? noFx() : false);

  host.innerHTML = `
  <svg viewBox="0 0 ${W} ${H}" width="100%" height="100%" aria-hidden="true">
    <defs>
      <linearGradient id="mGrad" x1="0" y1="0" x2="0" y2="1">
        <stop class="m-top" offset="0"/><stop class="m-bottom" offset="1"/>
      </linearGradient>
      <clipPath id="mClip"><path class="m-clip"/></clipPath>
    </defs>
    <ellipse class="m-shadow" cx="${CX}" cy="${BASE + 9}" rx="46" ry="7" fill="#000" opacity=".1"/>
    <path class="m-body" fill="url(#mGrad)"/>
    <g clip-path="url(#mClip)"><path class="m-shade" opacity=".45"/></g>
    <path class="m-line" fill="none" stroke="${INK}" stroke-width="3.5" stroke-linejoin="round"/>
    <ellipse class="m-hl" rx="12" ry="7" fill="#fff" opacity=".85"/>
    <g class="m-face">
      <g class="m-eyes-open">
        <ellipse class="m-eye l" rx="5" ry="7.5" fill="${INK}"/>
        <ellipse class="m-eye r" rx="5" ry="7.5" fill="${INK}"/>
      </g>
      <g class="m-eyes-squint" fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" style="display:none">
        <path class="m-sq l"/><path class="m-sq r"/>
      </g>
      <ellipse class="m-cheek l" rx="7.5" ry="4.2" opacity=".5"/>
      <ellipse class="m-cheek r" rx="7.5" ry="4.2" opacity=".5"/>
      <path class="m-mouth" fill="none" stroke="${INK}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
    </g>
  </svg>`;
  const svg = host.querySelector('svg');
  const q = (s) => svg.querySelector(s);
  const el = {
    body: q('.m-body'), line: q('.m-line'), clip: q('.m-clip'), shade: q('.m-shade'), hl: q('.m-hl'), shadow: q('.m-shadow'),
    top: q('.m-top'), bottom: q('.m-bottom'),
    eyesOpen: q('.m-eyes-open'), eyesSq: q('.m-eyes-squint'), eyeL: q('.m-eye.l'), eyeR: q('.m-eye.r'),
    sqL: q('.m-sq.l'), sqR: q('.m-sq.r'), cheekL: q('.m-cheek.l'), cheekR: q('.m-cheek.r'), mouth: q('.m-mouth'),
  };

  function setColor(name) {
    const c = PALETTE[name] || PALETTE.pink;
    host.dataset.color = PALETTE[name] ? name : 'pink';
    el.top.setAttribute('stop-color', c.top);
    el.bottom.setAttribute('stop-color', c.bottom);
    el.shade.setAttribute('fill', c.shade);
    el.cheekL.setAttribute('fill', c.cheek); el.cheekR.setAttribute('fill', c.cheek);
  }
  setColor(host.dataset.color || 'pink');
  window.setMascotColor = setColor;
  window.MASCOT_COLORS = Object.keys(PALETTE);

  // 기본 모양: 위는 봉긋한 돔, 아래는 납작
  const rest = [];
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2 - Math.PI / 2; // 맨 위부터 시계방향
    let x = Math.cos(a) * RX, y = Math.sin(a) * RY;
    if (y > 0) { y *= 0.5; x *= 1 + 0.04 * (y / RY); } // 아래쪽 납작
    rest.push({ a, x, y: y - RY * 0.5 }); // 원점 = 바닥 중앙
  }
  const off = rest.map(() => ({ x: 0, y: 0, vx: 0, vy: 0 }));

  let t = 0, last = performance.now();
  let dragging = false, grabAngle = 0, pull = { x: 0, y: 0 }, grabStart = null;
  let idleAmp = 1, blinkT = 2 + Math.random() * 2, blinking = 0;
  const wholeV = { x: 0, y: 0 }, whole = { x: 0, y: 0 };

  const toSvg = (e) => {
    const p = svg.createSVGPoint(); p.x = e.clientX; p.y = e.clientY;
    return p.matrixTransform(svg.getScreenCTM().inverse());
  };

  // 대기 동작: 1.7초 주기 [웅크림 → 폴짝 → 착지 출렁 → 쉼]
  function idlePose(time) {
    const T = 1.7, p = (time % T) / T;
    let sx = 1, sy = 1, lift = 0;
    const ease = (x) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, x)));
    if (p < 0.18) { const k = ease(p / 0.18); sx = 1 + 0.12 * k; sy = 1 - 0.14 * k; }
    else if (p < 0.55) {
      const k = (p - 0.18) / 0.37;
      lift = 26 * Math.sin(Math.PI * k);
      const st = Math.sin(Math.PI * Math.min(1, k * 1.6));
      sx = 1 - 0.07 * st; sy = 1 + 0.1 * st;
    } else if (p < 0.75) {
      const k = (p - 0.55) / 0.2;
      const w = Math.sin(k * Math.PI * 2.5) * (1 - k);
      sx = 1 + 0.13 * w; sy = 1 - 0.15 * w;
    }
    return { sx, sy, lift };
  }

  function smoothPath(pts) {
    let d = '';
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const p0 = pts[(i - 1 + n) % n], p1 = pts[i], p2 = pts[(i + 1) % n], p3 = pts[(i + 2) % n];
      if (i === 0) d += `M${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
      d += `C${(p1.x + (p2.x - p0.x) / 6).toFixed(1)},${(p1.y + (p2.y - p0.y) / 6).toFixed(1)} ${(p2.x - (p3.x - p1.x) / 6).toFixed(1)},${(p2.y - (p3.y - p1.y) / 6).toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
    }
    return d + 'Z';
  }
  const set = (node, attrs) => { for (const k in attrs) node.setAttribute(k, typeof attrs[k] === 'number' ? attrs[k].toFixed(2) : attrs[k]); };
  const angDist = (a, b) => { const d = Math.abs(a - b) % (Math.PI * 2); return d > Math.PI ? Math.PI * 2 - d : d; };

  function step(now) {
    const dt = Math.min(0.033, (now - last) / 1000); last = now;
    t += dt;
    idleAmp += ((dragging || reduce() ? 0 : 1) - idleAmp) * Math.min(1, dt * 6);
    const ip = idlePose(t);
    const pose = { sx: 1 + (ip.sx - 1) * idleAmp, sy: 1 + (ip.sy - 1) * idleAmp, lift: ip.lift * idleAmp };

    const sigma = 0.55;
    for (let i = 0; i < N; i++) {
      const o = off[i];
      if (dragging) {
        const w = Math.exp(-(angDist(rest[i].a, grabAngle) ** 2) / (2 * sigma * sigma));
        const tx = pull.x * w, ty = pull.y * w;
        o.vx = ((tx - o.x) * 0.35) / Math.max(dt, 0.001); o.vy = ((ty - o.y) * 0.35) / Math.max(dt, 0.001);
        o.x += (tx - o.x) * 0.35; o.y += (ty - o.y) * 0.35;
      } else {
        const k = 260, c = 7.5;
        o.vx += (-k * o.x - c * o.vx) * dt; o.vy += (-k * o.y - c * o.vy) * dt;
        o.x += o.vx * dt; o.y += o.vy * dt;
      }
    }
    const tw = dragging ? { x: pull.x * 0.12, y: pull.y * 0.12 } : { x: 0, y: 0 };
    wholeV.x += (-(whole.x - tw.x) * 180 - wholeV.x * 9) * dt; wholeV.y += (-(whole.y - tw.y) * 180 - wholeV.y * 9) * dt;
    whole.x += wholeV.x * dt; whole.y += wholeV.y * dt;

    const ox = CX + whole.x, oy = BASE + whole.y - pose.lift;
    const pts = rest.map((r, i) => ({ x: ox + r.x * pose.sx + off[i].x, y: oy + r.y * pose.sy + off[i].y }));
    const d = smoothPath(pts);
    el.body.setAttribute('d', d); el.line.setAttribute('d', d); el.clip.setAttribute('d', d);
    // 오른쪽 아래 진한 음영: 몸을 왼쪽 위로 밀어 겹치지 않는 부분만 보이게
    el.shade.setAttribute('d', d + smoothPath(pts.map((p) => ({ x: p.x - 9, y: p.y - 9 }))));
    el.shade.setAttribute('fill-rule', 'evenodd');

    // 얼굴
    let fx = 0, fy = 0;
    for (const p of pts) { fx += p.x; fy += p.y; }
    fx /= N; fy /= N;
    const pf = dragging ? { x: pull.x * 0.18, y: pull.y * 0.18 } : { x: 0, y: 0 };
    const faceX = fx + pf.x, faceY = fy + 6 + pf.y, gap = 17 * pose.sx;
    blinkT -= dt;
    if (blinkT <= 0) { blinking = 0.14; blinkT = 2.5 + Math.random() * 3; }
    if (blinking > 0) blinking -= dt;
    set(el.eyeL, { cx: faceX - gap, cy: faceY - 4, ry: blinking > 0 ? 1 : 7.5 });
    set(el.eyeR, { cx: faceX + gap, cy: faceY - 4, ry: blinking > 0 ? 1 : 7.5 });
    el.eyesOpen.style.display = dragging ? 'none' : '';
    el.eyesSq.style.display = dragging ? '' : 'none';
    if (dragging) {
      const ex = faceX - gap, ey = faceY - 4, rx2 = faceX + gap;
      el.sqL.setAttribute('d', `M${ex - 5},${ey - 5} L${ex + 4},${ey} L${ex - 5},${ey + 5}`);
      el.sqR.setAttribute('d', `M${rx2 + 5},${ey - 5} L${rx2 - 4},${ey} L${rx2 + 5},${ey + 5}`);
    }
    set(el.cheekL, { cx: faceX - gap - 15, cy: faceY + 8 }); set(el.cheekR, { cx: faceX + gap + 15, cy: faceY + 8 });
    el.mouth.setAttribute('d', dragging
      ? `M${faceX - 5},${faceY + 9} Q${faceX},${faceY + 3} ${faceX + 5},${faceY + 9}`
      : `M${faceX - 6},${faceY + 5} Q${faceX},${faceY + 11} ${faceX + 6},${faceY + 5}`);
    // 하이라이트: 왼쪽 위
    const hp = pts[N - 4];
    set(el.hl, { cx: hp.x + 14, cy: hp.y + 14, transform: `rotate(-22 ${(hp.x + 14).toFixed(1)} ${(hp.y + 14).toFixed(1)})` });
    const s = 1 - pose.lift / 60;
    set(el.shadow, { cx: CX + whole.x * 0.5, rx: 46 * s * pose.sx, opacity: 0.1 * s });

    requestAnimationFrame(step);
  }

  // ---- 드래그 ----
  svg.addEventListener('pointerdown', (e) => {
    const p = toSvg(e);
    const cy = BASE - RY * 0.5 - idlePose(t).lift * idleAmp;
    grabAngle = Math.atan2((p.y - cy) / RY, (p.x - CX) / RX);
    grabStart = p; dragging = true; pull = { x: 0, y: 0 };
    svg.setPointerCapture(e.pointerId);
    host.classList.add('grabbing');
    e.preventDefault();
  });
  svg.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const p = toSvg(e);
    const dx = p.x - grabStart.x, dy = p.y - grabStart.y;
    const len = Math.hypot(dx, dy) || 1, max = 85;
    const eff = max * (1 - Math.exp(-len / max)); // 당길수록 점점 뻑뻑하게
    pull = { x: (dx / len) * eff, y: (dy / len) * eff };
  });
  const release = () => {
    if (!dragging) return;
    dragging = false; host.classList.remove('grabbing');
    if (Math.hypot(pull.x, pull.y) < 4) off.forEach((o, i) => { o.vy += 90 * Math.max(0, -Math.sin(rest[i].a)); o.vx += 40 * Math.cos(rest[i].a); });
    pull = { x: 0, y: 0 };
  };
  svg.addEventListener('pointerup', release);
  svg.addEventListener('pointercancel', release);

  // ---- 가끔 말풍선 ----
  const bubble = document.createElement('div');
  bubble.className = 'm-bubble';
  bubble.textContent = '저를 만져보세요!';
  host.appendChild(bubble);
  let lastTouch = 0, bubbleTimer = null;
  function scheduleBubble(first) {
    clearTimeout(bubbleTimer);
    bubbleTimer = setTimeout(showBubble, first ? 2500 : 9000 + Math.random() * 7000);
  }
  function showBubble() {
    // 화면이 안 보이거나, 지금 만지는 중이거나, 방금 만졌으면 건너뜀
    if (document.hidden || dragging || Date.now() - lastTouch < 6000 || !host.offsetParent) return scheduleBubble();
    bubble.classList.remove('show'); void bubble.offsetWidth;
    bubble.classList.add('show');
    setTimeout(() => bubble.classList.remove('show'), 2000);
    scheduleBubble();
  }
  svg.addEventListener('pointerdown', () => { lastTouch = Date.now(); bubble.classList.remove('show'); });
  scheduleBubble(true);

  requestAnimationFrame(step);
})();
