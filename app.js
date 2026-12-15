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
let camId = null, wantZoom = null; // zoom-out state (see 'zoom' below)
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
  const size = { width: { ideal: 720 }, height: { ideal: 1280 }, frameRate: { ideal: 30 } };
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: camId ? { deviceId: { exact: camId }, ...size } : { facingMode: facing, ...size },
  });
  video.srcObject = stream;
  await video.play();
  document.body.classList.toggle('mirror', facing === 'user');
  await setupZoom();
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
  if (rec) return; // keep one camera for the whole recording
  facing = facing === 'user' ? 'environment' : 'user'; camId = null; wantZoom = null;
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
    if (rec) composeFrame();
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

// ---------- zoom out (0.5× / 1× + slider) ----------
// So the whole body fits when the phone is close. Order of tries for 0.5×:
// 1) the camera's own zoom control (Safari/Chrome 'zoom' constraint) if it can go wider than now,
// 2) the ultra-wide back camera from the camera list (iPhone 11 and newer),
// 3) any other back camera whose zoom control goes wider (iPhone "dual/triple" virtual camera).
// If none: a short note, and the app keeps working at 1×. The front camera of an iPhone has no ultra-wide.
let baseZoom = null, zoomCaps = null, ultraCache;
const zoomTrack = () => stream && stream.getVideoTracks()[0];
const capsOf = (t) => { try { return (t.getCapabilities && t.getCapabilities()) || {}; } catch { return {}; } };
const zoomOf = (t) => { try { return t.getSettings().zoom; } catch { return undefined; } };

function toast(msg) {
  const el = $('toast'); el.textContent = msg; el.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), 3500);
}

async function setupZoom() {
  const t = zoomTrack(); if (!t) return;
  const c = capsOf(t).zoom;
  zoomCaps = c && Number.isFinite(c.min) && Number.isFinite(c.max) && c.max > c.min ? c : null;
  if (zoomCaps) {
    if (wantZoom != null) { try { await t.applyConstraints({ advanced: [{ zoom: wantZoom }] }); } catch {} }
    const now = zoomOf(t) ?? zoomCaps.min;
    if (baseZoom == null || !camId) baseZoom = wantZoom == null ? now : baseZoom; // "1×" = the camera's normal view
    const sl = $('zoomSlider');
    sl.min = zoomCaps.min; sl.max = Math.min(zoomCaps.max, baseZoom * 5); sl.step = zoomCaps.step || 0.1; sl.value = now;
  }
  $('zoomRow').classList.toggle('hidden', !zoomCaps);
  showZoom();
}

function showZoom() {
  const t = zoomTrack();
  const z = zoomCaps ? zoomOf(t) ?? baseZoom : null;
  const rel = camId === ultraCache?.id && ultraCache?.kind === 'ultra' ? 0.5 : z != null && baseZoom ? z / baseZoom : 1;
  $('zoomVal').textContent = `${(Math.round(rel * 10) / 10)}×`;
  $('z05').classList.toggle('on', rel < 0.95); $('z1').classList.toggle('on', rel >= 0.95 && rel <= 1.05);
  window.__zoom = { rel, zoom: z ?? null, base: baseZoom, caps: zoomCaps, camId, facing };
}

async function applyZoom(z) {
  const t = zoomTrack(); if (!t || !zoomCaps) return false;
  z = Math.max(zoomCaps.min, Math.min(zoomCaps.max, z));
  try { await t.applyConstraints({ advanced: [{ zoom: z }] }); wantZoom = z; $('zoomSlider').value = z; showZoom(); return true; }
  catch (e) { console.warn('zoom', e); return false; }
}

async function findWider() {
  if (ultraCache !== undefined) return ultraCache;
  ultraCache = null;
  const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  const cur = zoomTrack()?.getSettings().deviceId;
  // labels are shown after camera permission; iPhone (English): "Back Ultra Wide Camera"
  const ultra = cams.find((d) => /ultra|ultraweit|ultra.?gran|grand.?angle|فائق/i.test(d.label) && d.deviceId !== cur);
  if (ultra) return (ultraCache = { id: ultra.deviceId, kind: 'ultra' });
  // otherwise look for a back camera whose zoom control goes wider than its normal view
  const front = /front|user|selfie|facetime|أمام/i;
  for (const d of cams) {
    if (d.deviceId === cur || front.test(d.label)) continue;
    let s;
    try {
      stream.getTracks().forEach((x) => x.stop());
      s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { deviceId: { exact: d.deviceId } } });
      const tr = s.getVideoTracks()[0], c = capsOf(tr).zoom, now = zoomOf(tr);
      if (c && now != null && c.min < now - 0.05) ultraCache = { id: d.deviceId, kind: 'zoom', min: c.min, base: now };
    } catch {} finally { if (s) s.getTracks().forEach((x) => x.stop()); }
    if (ultraCache) break;
  }
  return ultraCache;
}

async function zoomOut() {
  if (rec) { toast('Stop recording first.'); return; }
  if (zoomCaps && baseZoom && zoomCaps.min < baseZoom - 0.05) { await applyZoom(Math.max(zoomCaps.min, baseZoom * 0.5)); return; }
  const btn = $('z05'); btn.disabled = true;
  try {
    const w = await findWider();
    if (!w) {
      toast(facing === 'user' ? 'The front camera can’t zoom out. Use the back camera (⟲) for 0.5×.' : 'This camera can’t zoom out more.');
      if (!zoomTrack() || zoomTrack().readyState === 'ended') await startCamera();
      return;
    }
    if (facing === 'user') toast('Switched to the back camera for 0.5×.');
    camId = w.id; facing = 'environment';
    wantZoom = w.kind === 'zoom' ? Math.max(w.min, w.base * 0.5) : null;
    if (w.kind === 'zoom') baseZoom = w.base;
    await startCamera();
  } catch (e) { console.error(e); toast('Could not switch camera.'); camId = null; wantZoom = null; try { await startCamera(); } catch {} }
  finally { btn.disabled = false; showZoom(); }
}

async function zoomReset() {
  if (rec) { toast('Stop recording first.'); return; }
  if (camId && ultraCache?.kind === 'ultra' && camId === ultraCache.id) { camId = null; wantZoom = null; baseZoom = null; await startCamera(); return; }
  if (zoomCaps && baseZoom) await applyZoom(baseZoom);
}

$('z05').addEventListener('click', zoomOut);
$('z1').addEventListener('click', zoomReset);
$('zoomSlider').addEventListener('input', (e) => applyZoom(Number(e.target.value)));

// ---------- recording (stays on this phone) ----------
// The live view (camera + skeleton + angle) and the rep count are drawn into one canvas,
// recorded with MediaRecorder (mp4 on iPhone Safari) and handed to the share sheet / a download link.
// Nothing is uploaded: the file only exists in this page's memory until you save it.
const recCanvas = document.createElement('canvas'), rctx = recCanvas.getContext('2d');
let rec = null, recChunks = [], recT0 = 0, recTimer = 0, recFile = null, recUrl = '';

function pickMime() {
  const list = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  if (!window.MediaRecorder) return null;
  return list.find((m) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) ?? '';
}

function composeFrame() {
  const W = recCanvas.width, H = recCanvas.height;
  rctx.save();
  if (facing === 'user') { rctx.translate(W, 0); rctx.scale(-1, 1); } // same mirror as the screen
  rctx.drawImage(video, 0, 0, W, H);
  if (canvas.width) rctx.drawImage(canvas, 0, 0, W, H);
  rctx.restore();
  const u = Math.max(W, H) / 400;
  const box = (x, y, w, h) => { rctx.fillStyle = 'rgba(0,0,0,.55)'; rctx.beginPath(); rctx.roundRect ? rctx.roundRect(x, y, w, h, u * 6) : rctx.rect(x, y, w, h); rctx.fill(); };
  const font = (px, w = 800) => `${w} ${Math.round(px)}px -apple-system, system-ui, sans-serif`;
  // reps box (top-left)
  box(u * 6, u * 6, u * 70, u * 56);
  rctx.textAlign = 'center'; rctx.fillStyle = '#22e07a'; rctx.font = font(u * 38);
  rctx.fillText(String(counter.count), u * 41, u * 44);
  rctx.fillStyle = '#bbb'; rctx.font = font(u * 7, 600); rctx.fillText('REPS', u * 41, u * 56);
  // angle box (top-right)
  box(W - u * 86, u * 6, u * 80, u * 56);
  rctx.fillStyle = '#fff'; rctx.font = font(u * 24, 700);
  rctx.fillText(Number.isFinite(smooth) ? `${Math.round(smooth)}°` : '--', W - u * 46, u * 32);
  rctx.fillStyle = '#bbb'; rctx.font = font(u * 7, 600); rctx.fillText(ex.joint, W - u * 46, u * 43);
  rctx.fillStyle = '#ffd24a'; rctx.font = font(u * 7, 700); rctx.fillText(ui.phase.textContent, W - u * 46, u * 55);
  // exercise + last rep range of motion (bottom)
  box(u * 6, H - u * 30, W - u * 12, u * 24);
  rctx.textAlign = 'left'; rctx.fillStyle = '#fff'; rctx.font = font(u * 10, 700);
  rctx.fillText(`${exName === 'curl' ? 'CURL' : 'SQUAT'}   ·   last rep ${ui.lastRom.textContent}   ·   ${ui.bestRom.textContent}`, u * 12, H - u * 14);
}

function startRec() {
  const mime = pickMime();
  if (mime === null || !recCanvas.captureStream) { alert('Recording is not supported in this browser.'); return; }
  const W = video.videoWidth || 720, H = video.videoHeight || 1280;
  recCanvas.width = W; recCanvas.height = H;
  composeFrame();
  const opts = { videoBitsPerSecond: 4_000_000 }; if (mime) opts.mimeType = mime;
  const r = new MediaRecorder(recCanvas.captureStream(30), opts);
  recChunks = [];
  r.ondataavailable = (e) => { if (e.data && e.data.size) recChunks.push(e.data); };
  r.onstop = () => finishRec(r.mimeType || mime || 'video/mp4');
  r.start(1000);
  rec = r; recT0 = performance.now();
  $('rec').classList.add('on'); $('flip').disabled = true;
  recTimer = setInterval(() => {
    const s = Math.floor((performance.now() - recT0) / 1000);
    $('recTxt').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }, 250);
  $('recTxt').textContent = '0:00';
}

function stopRec() {
  if (!rec) return;
  const r = rec; rec = null;
  clearInterval(recTimer);
  $('rec').classList.remove('on'); $('recTxt').textContent = 'REC'; $('flip').disabled = false;
  r.stream.getTracks().forEach((t) => t.stop());
  r.stop();
}

function finishRec(type) {
  const base = type.split(';')[0];
  const ext = base.includes('mp4') ? 'mp4' : 'webm';
  const blob = new Blob(recChunks, { type: base });
  recChunks = [];
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  const name = `reps-${exName}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.${ext}`;
  recFile = new File([blob], name, { type: base });
  if (recUrl) URL.revokeObjectURL(recUrl);
  recUrl = URL.createObjectURL(blob);
  $('savedVid').src = recUrl;
  const dl = $('dlLink'); dl.href = recUrl; dl.download = name;
  const canShare = !!(navigator.canShare && navigator.canShare({ files: [recFile] }));
  $('saveBtn').style.display = canShare ? '' : 'none';
  dl.textContent = canShare ? 'Or download the file' : 'Save video (download)';
  $('saved').classList.remove('hidden');
  window.__lastRec = { name, type: base, size: blob.size, canShare };
}

$('rec').addEventListener('click', () => (rec ? stopRec() : startRec()));
$('saveBtn').addEventListener('click', async () => {
  // iPhone: opens the share sheet → "Save Video" puts it in Photos
  try { await navigator.share({ files: [recFile] }); }
  catch (e) { if (e.name !== 'AbortError') { console.warn(e); $('dlLink').click(); } }
});
$('closeSaved').addEventListener('click', () => {
  $('saved').classList.add('hidden');
  $('savedVid').removeAttribute('src'); $('savedVid').load();
  if (recUrl) { URL.revokeObjectURL(recUrl); recUrl = ''; }
  recFile = null;
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') stopRec(); });

setExercise('squat');
