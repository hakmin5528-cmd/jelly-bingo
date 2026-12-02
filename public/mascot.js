// 메인 마스코트: 하얀 찹쌀 젤리
// - 대기: 웅크렸다 폴짝 뛰고 착지하며 출렁
// - 드래그: 잡은 부분이 말랑하게 늘어나고, 놓으면 탱글탱글 흔들리며 복귀
(() => {
  const host = document.getElementById('mascot');
  if (!host) return;
  const NS = 'http://www.w3.org/2000/svg';
  const W = 200, H = 170;
  const CX = 100, BASE = 140; // 바닥선
  const RX = 54, RY = 44;
  const N = 28;
  const reduce = () => (typeof noFx === 'function' ? noFx() : false);

  host.innerHTML = `
  <svg viewBox="0 0 ${W} ${H}" width="100%" height="100%" aria-hidden="true">
    <ellipse class="m-shadow" cx="${CX}" cy="${BASE + 8}" rx="44" ry="7" fill="#000" opacity=".09"/>
    <ellipse class="m-ear l" rx="13" ry="17" fill="#fff" stroke="#2b2b2b" stroke-width="3"/>
    <ellipse class="m-ear r" rx="13" ry="17" fill="#fff" stroke="#2b2b2b" stroke-width="3"/>
    <ellipse class="m-ear-in l" rx="5" ry="8" fill="#ececec"/>
    <ellipse class="m-ear-in r" rx="5" ry="8" fill="#ececec"/>
    <path class="m-body" fill="#fff" stroke="#2b2b2b" stroke-width="3" stroke-linejoin="round"/>
    <path class="m-shade" fill="#000" opacity=".05"/>
    <ellipse class="m-hl" rx="9" ry="5" fill="#000" opacity=".06"/>
    <g class="m-face">
      <g class="m-eyes-open">
        <ellipse class="m-eye l" rx="4.6" ry="6" fill="#2b2b2b"/>
        <ellipse class="m-eye r" rx="4.6" ry="6" fill="#2b2b2b"/>
        <circle class="m-eye-hl l" r="1.6" fill="#fff"/>
        <circle class="m-eye-hl r" r="1.6" fill="#fff"/>
      </g>
      <g class="m-eyes-squint" fill="none" stroke="#2b2b2b" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" style="display:none">
        <path class="m-sq l"/><path class="m-sq r"/>
      </g>
      <ellipse class="m-cheek l" rx="6" ry="3.4" fill="#ffb3c7" opacity=".7"/>
      <ellipse class="m-cheek r" rx="6" ry="3.4" fill="#ffb3c7" opacity=".7"/>
      <rect class="m-mouth" width="10" height="5" rx="2.5" fill="#2b2b2b"/>
    </g>
  </svg>`;
  const svg = host.querySelector('svg');
  const q = (s) => svg.querySelector(s);
  const el = {
    body: q('.m-body'), shade: q('.m-shade'), hl: q('.m-hl'), shadow: q('.m-shadow'),
    earL: q('.m-ear.l'), earR: q('.m-ear.r'), earInL: q('.m-ear-in.l'), earInR: q('.m-ear-in.r'),
    eyesOpen: q('.m-eyes-open'), eyesSq: q('.m-eyes-squint'),
    eyeL: q('.m-eye.l'), eyeR: q('.m-eye.r'), ehlL: q('.m-eye-hl.l'), ehlR: q('.m-eye-hl.r'),
    sqL: q('.m-sq.l'), sqR: q('.m-sq.r'),
    cheekL: q('.m-cheek.l'), cheekR: q('.m-cheek.r'), mouth: q('.m-mouth'),
  };

  // 기본 모양: 아래가 살짝 납작한 찹쌀떡
  const rest = [];
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2 - Math.PI / 2; // 맨 위부터 시계방향
    let x = Math.cos(a) * RX, y = Math.sin(a) * RY;
    if (y > 0) { y *= 0.82; x *= 1 + 0.06 * (y / RY); } // 바닥 쪽 납작 + 살짝 퍼짐
    rest.push({ a, x, y: y - RY * 0.82 }); // 바닥(BASE)에 붙도록 원점=바닥 중앙
  }
  const off = rest.map(() => ({ x: 0, y: 0, vx: 0, vy: 0 }));

  // 상태
  let t = 0, last = performance.now();
  let dragging = false, grabAngle = 0, pull = { x: 0, y: 0 }, grabStart = null;
  let idleAmp = 1, blinkT = 2 + Math.random() * 2, blinking = 0;
  let wholeV = { x: 0, y: 0 }, whole = { x: 0, y: 0 }; // 몸 전체가 살짝 따라오는 양

  const toSvg = (e) => {
    const p = svg.createSVGPoint(); p.x = e.clientX; p.y = e.clientY;
    return p.matrixTransform(svg.getScreenCTM().inverse());
  };

  // 대기 동작: 1.7초 주기 [웅크림 → 폴짝 → 착지 출렁 → 쉼]
  function idlePose(time) {
    const T = 1.7, p = (time % T) / T;
    let sx = 1, sy = 1, lift = 0;
    const ease = (x) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, x)));
    if (p < 0.18) { const k = ease(p / 0.18); sx = 1 + 0.12 * k; sy = 1 - 0.14 * k; } // 웅크림
    else if (p < 0.55) { // 공중
      const k = (p - 0.18) / 0.37;
      lift = 26 * Math.sin(Math.PI * k);
      const st = Math.sin(Math.PI * Math.min(1, k * 1.6));
      sx = 1 - 0.07 * st; sy = 1 + 0.1 * st;
    } else if (p < 0.75) { // 착지 출렁
      const k = (p - 0.55) / 0.2;
      const w = Math.sin(k * Math.PI * 2.5) * (1 - k);
      sx = 1 + 0.13 * w; sy = 1 - 0.15 * w;
    }
    return { sx, sy, lift };
  }

  function pointsNow(pose) {
    const ox = CX + whole.x, oy = BASE + whole.y - pose.lift;
    return rest.map((r, i) => ({
      x: ox + r.x * pose.sx + off[i].x,
      y: oy + r.y * pose.sy + off[i].y,
    }));
  }

  function smoothPath(pts) {
    let d = '';
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const p0 = pts[(i - 1 + n) % n], p1 = pts[i], p2 = pts[(i + 1) % n], p3 = pts[(i + 2) % n];
      if (i === 0) d += `M${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
      const c1x = p1.x + (p2.x - p0.x) / 6, c1y = p1.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6, c2y = p2.y - (p3.y - p1.y) / 6;
      d += `C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
    }
    return d + 'Z';
  }

  const set = (node, attrs) => { for (const k in attrs) node.setAttribute(k, typeof attrs[k] === 'number' ? attrs[k].toFixed(2) : attrs[k]); };
  const angDist = (a, b) => { let d = Math.abs(a - b) % (Math.PI * 2); return d > Math.PI ? Math.PI * 2 - d : d; };

  function step(now) {
    const dt = Math.min(0.033, (now - last) / 1000); last = now;
    const calm = reduce();
    t += dt;
    idleAmp += ((dragging || calm ? 0 : 1) - idleAmp) * Math.min(1, dt * 6);
    const ip = idlePose(t);
    const pose = { sx: 1 + (ip.sx - 1) * idleAmp, sy: 1 + (ip.sy - 1) * idleAmp, lift: ip.lift * idleAmp };

    // 점마다 스프링
    const sigma = 0.55;
    for (let i = 0; i < N; i++) {
      const o = off[i];
      if (dragging) {
        const w = Math.exp(-(angDist(rest[i].a, grabAngle) ** 2) / (2 * sigma * sigma));
        const tx = pull.x * w, ty = pull.y * w;
        o.vx = (tx - o.x) / Math.max(dt, 0.001) * 0.35; o.vy = (ty - o.y) / Math.max(dt, 0.001) * 0.35;
        o.x += (tx - o.x) * 0.35; o.y += (ty - o.y) * 0.35;
      } else {
        const k = 260, c = 7.5;
        o.vx += (-k * o.x - c * o.vx) * dt; o.vy += (-k * o.y - c * o.vy) * dt;
        o.x += o.vx * dt; o.y += o.vy * dt;
      }
    }
    // 몸 전체도 살짝 끌려왔다가 출렁 복귀
    const tw = dragging ? { x: pull.x * 0.12, y: pull.y * 0.12 } : { x: 0, y: 0 };
    wholeV.x += (-(whole.x - tw.x) * 180 - wholeV.x * 9) * dt; wholeV.y += (-(whole.y - tw.y) * 180 - wholeV.y * 9) * dt;
    whole.x += wholeV.x * dt; whole.y += wholeV.y * dt;

    const pts = pointsNow(pose);
    el.body.setAttribute('d', smoothPath(pts));
    // 아래쪽 은은한 음영: 아랫부분 점들로 초승달 모양
    const lower = pts.filter((_, i) => i >= N * 0.3 && i <= N * 0.7);
    const cxb = (lower[0].x + lower[lower.length - 1].x) / 2;
    const inner = lower.slice().reverse().map((p) => ({ x: cxb + (p.x - cxb) * 0.9, y: p.y - 9 }));
    el.shade.setAttribute('d', 'M' + lower.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join('L') + 'L' + inner.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join('L') + 'Z');

    // 귀: 윗부분 점에 붙어서 따라감
    const ear = (idx, node, inn, side) => {
      const p = pts[idx], q2 = pts[(idx + side + N) % N];
      const ang = Math.atan2(p.y - q2.y, p.x - q2.x) * 180 / Math.PI;
      const wig = Math.sin(t * 6 + side) * 4 * idleAmp;
      const rot = ang + (side > 0 ? 180 : 0) + side * 8 + wig;
      const tr = `translate(${p.x.toFixed(1)},${(p.y - 6).toFixed(1)}) rotate(${(rot - 90 * 0 ).toFixed(1)})`;
      set(node, { transform: tr }); set(inn, { transform: tr });
    };
    ear(N - 3, el.earL, el.earInL, 1);
    ear(3, el.earR, el.earInR, -1);

    // 얼굴: 몸 중심 + 앞쪽 변형을 조금 따라감
    let fx = 0, fy = 0;
    for (const p of pts) { fx += p.x; fy += p.y; }
    fx /= N; fy /= N;
    const pullFace = dragging ? { x: pull.x * 0.18, y: pull.y * 0.18 } : { x: 0, y: 0 };
    const sx = pose.sx, faceY = fy + 4 + pullFace.y, faceX = fx + pullFace.x;
    const gap = 21 * sx;
    // 깜빡임
    blinkT -= dt;
    if (blinkT <= 0) { blinking = 0.14; blinkT = 2.5 + Math.random() * 3; }
    if (blinking > 0) blinking -= dt;
    const eyeRy = blinking > 0 ? 0.8 : 6;
    set(el.eyeL, { cx: faceX - gap, cy: faceY - 4, ry: eyeRy }); set(el.eyeR, { cx: faceX + gap, cy: faceY - 4, ry: eyeRy });
    set(el.ehlL, { cx: faceX - gap + 1.4, cy: faceY - 6, r: blinking > 0 ? 0 : 1.6 }); set(el.ehlR, { cx: faceX + gap + 1.4, cy: faceY - 6, r: blinking > 0 ? 0 : 1.6 });
    // 드래그 중엔 >_< 표정
    el.eyesOpen.style.display = dragging ? 'none' : '';
    el.eyesSq.style.display = dragging ? '' : 'none';
    if (dragging) {
      const ex = faceX - gap, ey = faceY - 4, rx2 = faceX + gap;
      el.sqL.setAttribute('d', `M${ex - 5},${ey - 5} L${ex + 4},${ey} L${ex - 5},${ey + 5}`);
      el.sqR.setAttribute('d', `M${rx2 + 5},${ey - 5} L${rx2 - 4},${ey} L${rx2 + 5},${ey + 5}`);
    }
    set(el.cheekL, { cx: faceX - gap - 9, cy: faceY + 6 }); set(el.cheekR, { cx: faceX + gap + 9, cy: faceY + 6 });
    const mw = dragging ? 9 : 10, mh = dragging ? 8 : 5;
    set(el.mouth, { x: faceX - mw / 2, y: faceY + 4, width: mw, height: mh, rx: dragging ? 4 : 2.5 });
    // 하이라이트
    const top = pts[N - 4];
    set(el.hl, { cx: top.x + 6, cy: top.y + 12, transform: `rotate(-25 ${(top.x + 6).toFixed(1)} ${(top.y + 12).toFixed(1)})` });
    // 그림자: 높이 뜰수록 작고 옅게
    const s = 1 - pose.lift / 60;
    set(el.shadow, { cx: CX + whole.x * 0.5, rx: 44 * s * pose.sx, opacity: 0.09 * s });

    requestAnimationFrame(step);
  }

  // ---- 드래그 ----
  svg.addEventListener('pointerdown', (e) => {
    const p = toSvg(e);
    const pose = idlePose(t);
    const cy = BASE - RY * 0.82 - pose.lift * idleAmp;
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
    // 거의 안 당기고 톡 건드렸으면 꾹 눌리는 출렁
    if (Math.hypot(pull.x, pull.y) < 4) off.forEach((o, i) => { o.vy += 90 * Math.max(0, -Math.sin(rest[i].a)); o.vx += 40 * Math.cos(rest[i].a); });
    pull = { x: 0, y: 0 };
  };
  svg.addEventListener('pointerup', release);
  svg.addEventListener('pointercancel', release);

  requestAnimationFrame(step);
})();
