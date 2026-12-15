// Live rep counter. Everything runs in this page: camera frames go to MediaPipe
// (self-hosted wasm + model in /vendor and /models) and are never uploaded or stored.
import { FilesetResolver, PoseLandmarker } from './vendor/vision_bundle.mjs';
import { EXERCISES, RepCounter, angleDeg } from './reps.js';

const $ = (id) => document.getElementById(id);
const video = $('video'), canvas = $('overlay'), ctx = canvas.getContext('2d');
const ui = {
  reps: $('reps'), angle: $('angle'), joint: $('jointLbl'), phase: $('phase'),
  lastRom: $('lastRom'), lastMinMax: $('lastMinMax'), bestRom: $('bestRom'),
  band: $('gaugeBand'), gDown: $('gaugeDown'), gUp: $('gaugeUp'), gNow: $('gaugeNow'),
  status: $('status'),
};

let exName = 'squat', ex = EXERCISES.squat, counter = new RepCounter(ex);
let facing = 'user', stream = null, landmarker = null, side = 'left';
let smooth = NaN, lastVideoTime = -1, wakeLock = null;
let fps = 0, fpsT = performance.now(), fpsN = 0;

const CONNECTIONS = [[11,12],[11,13],[13,15],[12,14],[14,16],[11,23],[12,24],[23,24],
  [23,25],[25,27],[27,29],[29,31],[27,31],[24,26],[26,28],[28,30],[30,32],[28,32]];

// ---------- setup ----------
// lite = fastest; add ?model=full to the link for the bigger, more accurate model
const MODEL = new URLSearchParams(location.search).get('model') === 'full' ? 'full' : 'lite';
async function loadModel() {
  ui.status.textContent = 'Loading body tracking…';
  const fileset = await FilesetResolver.forVisionTasks(new URL('./vendor/wasm', location.href).href);
  const opts = (delegate) => ({
    baseOptions: { modelAssetPath: `./models/pose_landmarker_${MODEL}.task`, delegate },
    runningMode: 'VIDEO', numPoses: 1,
    minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
  });
  // iPhone/iPad Safari: the GPU delegate can hang forever with no error, so use CPU there.
  // Elsewhere try GPU and fall back to CPU on an error or after 15 s.
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.userAgent.includes('Mac') && 'ontouchend' in document);
  if (!ios) {
    try { landmarker = await withTimeout(PoseLandmarker.createFromOptions(fileset, opts('GPU')), 15000, 'GPU'); return; }
    catch (e) { console.warn('GPU failed, using CPU', e); }
  }
  landmarker = await withTimeout(PoseLandmarker.createFromOptions(fileset, opts('CPU')), 90000, 'Body tracking');
}

function withTimeout(p, ms, what) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() =>
    rej(new Error(`${what} took too long to load. Check the connection and tap Start again.`)), ms))]);
}

async function startCamera() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: facing, width: { ideal: 720 }, height: { ideal: 1280 }, frameRate: { ideal: 30 } },
  });
  video.srcObject = stream;
  await video.play();
  document.body.classList.toggle('mirror', facing === 'user');
}

async function keepAwake() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && stream) keepAwake(); });

$('go').addEventListener('click', async () => {
  $('go').disabled = true;
  try {
    ui.status.textContent = 'Starting camera…';
    await startCamera();
    if (!landmarker) await loadModel();
    $('start').classList.add('hidden');
    keepAwake();
    loop();
  } catch (e) {
    console.error(e);
    ui.status.textContent = 'Could not start: ' + (e.name === 'NotAllowedError'
      ? 'camera permission was denied. Allow the camera for this site in Settings › Safari.' : e.message);
    $('go').disabled = false;
  }
});

$('flip').addEventListener('click', async () => {
  facing = facing === 'user' ? 'environment' : 'user';
  try { await startCamera(); } catch (e) { console.error(e); }
});

document.querySelectorAll('#exercise button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('#exercise button').forEach((x) => x.classList.toggle('on', x === b));
  setExercise(b.dataset.ex);
}));
$('reset').addEventListener('click', () => setExercise(exName));

function setExercise(name) {
  exName = name; ex = EXERCISES[name]; counter = new RepCounter(ex); smooth = NaN;
  ui.joint.textContent = ex.joint; ui.reps.textContent = '0';
  ui.lastRom.textContent = '--'; ui.lastMinMax.textContent = 'min -- · max --'; ui.bestRom.textContent = 'best ROM --';
  ui.band.style.height = '0';
  placeLine(ui.gDown, ex.down); placeLine(ui.gUp, ex.up);
}

// gauge: 0° at bottom, 180° at top
const pct = (a) => `${(100 - (Math.max(0, Math.min(180, a)) / 180) * 100).toFixed(1)}%`;
function placeLine(el, a) { el.style.top = pct(a); }

// ---------- per frame ----------
function loop() {
  const now = performance.now();
  if (video.readyState >= 2 && video.currentTime !== lastVideoTime) {
    lastVideoTime = video.currentTime;
    const res = landmarker.detectForVideo(video, now);
    draw(res.landmarks && res.landmarks[0], res.worldLandmarks && res.worldLandmarks[0]);
    fpsN++;
    if (now - fpsT > 1000) { fps = (fpsN * 1000) / (now - fpsT); fpsN = 0; fpsT = now; }
  }
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(loop);
  else requestAnimationFrame(loop);
}

function draw(lm, wl) {
  const W = video.videoWidth, H = video.videoHeight;
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  ctx.clearRect(0, 0, W, H);
  const u = Math.max(W, H) / 400; // line unit
  if (!lm) { showAngle(NaN); return; }
  const P = (i) => ({ x: lm[i].x * W, y: lm[i].y * H, v: lm[i].visibility ?? 1 });

  // choose the better-seen side, with hysteresis so it doesn't flicker
  const vis = (s) => ex.sides[s].reduce((t, i) => t + (lm[i].visibility ?? 1), 0) / 3;
  const other = side === 'left' ? 'right' : 'left';
  if (vis(other) > vis(side) + 0.15) side = other;
  const [ia, ib, ic] = ex.sides[side];
  const a = P(ia), b = P(ib), c = P(ic);
  const active = new Set([ia, ib, ic]);

  // skeleton
  ctx.lineCap = 'round';
  for (const [i, j] of CONNECTIONS) {
    const p = P(i), q = P(j);
    if (p.v < 0.3 || q.v < 0.3) continue;
    const on = active.has(i) && active.has(j);
    ctx.strokeStyle = on ? '#22e07a' : 'rgba(255,255,255,.85)';
    ctx.lineWidth = on ? u * 3.2 : u * 1.6;
    ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y); ctx.stroke();
  }
  for (let i = 11; i < 33; i++) {
    const p = P(i); if (p.v < 0.3) continue;
    ctx.fillStyle = active.has(i) ? '#ffd24a' : '#fff';
    ctx.beginPath(); ctx.arc(p.x, p.y, active.has(i) ? u * 3 : u * 1.8, 0, Math.PI * 2); ctx.fill();
  }

  const ok = Math.min(a.v, b.v, c.v) > 0.5;
  const raw = ok ? (wl ? angleDeg(wl[ia], wl[ib], wl[ic]) : angleDeg(a, b, c)) : NaN;
  if (Number.isFinite(raw)) smooth = Number.isFinite(smooth) ? smooth * 0.5 + raw * 0.5 : raw;
  else smooth = NaN;

  if (Number.isFinite(smooth)) {
    // angle arc at the joint
    const a1 = Math.atan2(a.y - b.y, a.x - b.x), a2 = Math.atan2(c.y - b.y, c.x - b.x);
    let d = a2 - a1; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
    ctx.fillStyle = 'rgba(255,210,74,.35)'; ctx.strokeStyle = '#ffd24a'; ctx.lineWidth = u * 1.5;
    ctx.beginPath(); ctx.moveTo(b.x, b.y); ctx.arc(b.x, b.y, u * 18, a1, a1 + d, d < 0); ctx.closePath(); ctx.fill(); ctx.stroke();
    // angle label next to the joint (un-mirrored for the selfie camera)
    // put it on the outer side of the joint (away from the limb), centred so mirroring can't push it off-screen
    const mx = (a.x + c.x) / 2 - b.x, my = (a.y + c.y) / 2 - b.y, ml = Math.hypot(mx, my) || 1;
    const tx = b.x - (mx / ml) * u * 30, ty = b.y - (my / ml) * u * 30 + u * 6;
    ctx.save();
    if (facing === 'user') { ctx.translate(tx, ty); ctx.scale(-1, 1); ctx.translate(-tx, -ty); }
    ctx.font = `800 ${Math.round(u * 16)}px -apple-system, system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.lineWidth = u * 3; ctx.strokeStyle = 'rgba(0,0,0,.8)';
    const label = `${Math.round(smooth)}°`;
    ctx.strokeText(label, tx, ty); ctx.fillStyle = '#fff'; ctx.fillText(label, tx, ty);
    ctx.restore();
  }
  showAngle(smooth);
  const rep = counter.update(smooth);
  if (rep) onRep(rep);
  window.__rep = { exercise: exName, count: counter.count, angle: smooth, state: counter.state, fps, reps: counter.reps };
}

function showAngle(a) {
  const okA = Number.isFinite(a);
  ui.angle.textContent = okA ? Math.round(a) : '--';
  ui.phase.textContent = !okA ? 'STEP INTO VIEW' : counter.state === 'down' ? ex.downName : counter.state === 'up' ? ex.upName : 'GET READY';
  ui.gNow.style.top = okA ? `calc(${pct(a)} - 3px)` : '-10px';
  if (okA && Number.isFinite(counter.min)) {
    ui.band.style.top = pct(counter.max);
    ui.band.style.height = `${((counter.max - counter.min) / 180) * 100}%`;
  }
}

function onRep(rep) {
  ui.reps.textContent = counter.count;
  ui.reps.classList.remove('bump'); void ui.reps.offsetWidth; ui.reps.classList.add('bump');
  ui.lastRom.textContent = `${Math.round(rep.rom)}°`;
  ui.lastMinMax.textContent = `min ${Math.round(rep.min)}° · max ${Math.round(rep.max)}°`;
  const best = Math.max(...counter.reps.map((r) => r.rom));
  ui.bestRom.textContent = `best ROM ${Math.round(best)}°`;
  if (navigator.vibrate) navigator.vibrate(60);
}

setExercise('squat');
