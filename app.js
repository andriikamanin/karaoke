'use strict';

const $ = (id) => document.getElementById(id);

// ---------- Хранилище (всё лежит на самом устройстве) ----------

const dbReady = new Promise((resolve, reject) => {
  const req = indexedDB.open('karaoke', 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore('songs', { keyPath: 'id' });
    req.result.createObjectStore('audio'); // ключ: "<id>:minus" | "<id>:orig"
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

async function tx(stores, mode, work) {
  const db = await dbReady;
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    const result = work(t);
    t.oncomplete = () => resolve(result && result.result);
    t.onerror = t.onabort = () => reject(t.error);
  });
}

const allSongs = () => tx('songs', 'readonly', (t) => t.objectStore('songs').getAll());
const getAudio = (key) => tx('audio', 'readonly', (t) => t.objectStore('audio').get(key));
const putSong = (song) => tx('songs', 'readwrite', (t) => { t.objectStore('songs').put(song); });

// ---------- Текст ----------

const STAMP = /\[(\d+):(\d+(?:[.:]\d+)?)\]/g;

function parseLyrics(raw) {
  const out = [];
  let timed = false;
  for (const line of raw.split('\n')) {
    const stamps = [...line.matchAll(STAMP)];
    const text = line.replace(STAMP, '').trim();
    if (!text || /^\[[a-z]+:.*\]$/i.test(text)) continue;
    if (!stamps.length) { out.push({ t: null, text }); continue; }
    timed = true;
    for (const s of stamps) out.push({ t: +s[1] * 60 + parseFloat(s[2].replace(':', '.')), text });
  }
  if (timed) out.sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity));
  return out;
}

// ---------- Экраны ----------

function show(screen) {
  for (const id of ['library', 'editor', 'player']) $(id).hidden = id !== screen;
}

async function openLibrary() {
  const songs = (await allSongs()).sort((a, b) => a.title.localeCompare(b.title, 'ru'));
  $('songList').replaceChildren(...songs.map((song) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.textContent = song.title;
    const small = document.createElement('small');
    const marked = song.lines.some((l) => l.t != null);
    small.textContent = [song.names.orig ? 'минус + голос' : 'минус', marked ? 'текст размечен' : 'без разметки'].join(' · ');
    btn.append(small);
    btn.onclick = () => openPlayer(song);
    li.append(btn);
    return li;
  }));
  $('empty').hidden = songs.length > 0;
  show('library');
}

// ---------- Редактор ----------

let editing = null; // null = новая песня

function openEditor(song) {
  editing = song;
  $('editorTitle').textContent = song ? 'Изменить' : 'Новая песня';
  $('fTitle').value = song ? song.title : '';
  $('fLyrics').value = song ? song.lines.map((l) => l.text).join('\n') : '';
  $('fMinus').value = $('fOrig').value = '';
  $('minusName').textContent = song?.names.minus || 'не выбран';
  $('origName').textContent = song?.names.orig || 'не выбрана';
  $('deleteBtn').hidden = !song;
  show('editor');
}

for (const [input, label] of [['fMinus', 'minusName'], ['fOrig', 'origName']]) {
  $(input).onchange = () => {
    const file = $(input).files[0];
    if (!file) return;
    $(label).textContent = file.name;
    if (input === 'fMinus' && !$('fTitle').value) $('fTitle').value = file.name.replace(/\.[^.]+$/, '');
  };
}

async function save() {
  const minus = $('fMinus').files[0];
  const orig = $('fOrig').files[0];
  if (!minus && !editing) return alert('Выберите файл минуса.');

  $('busy').hidden = false;
  try {
    let lines = parseLyrics($('fLyrics').value);
    // Разметку по времени сохраняем, пока число строк не изменилось
    if (editing && lines.length === editing.lines.length && lines.every((l) => l.t == null)) {
      lines = lines.map((l, i) => ({ t: editing.lines[i].t, text: l.text }));
    }
    const id = editing ? editing.id : String(Date.now());
    const song = {
      id,
      title: $('fTitle').value.trim() || 'Без названия',
      lines,
      names: { minus: minus?.name || editing?.names.minus, orig: orig?.name || editing?.names.orig || null },
    };
    const minusData = minus && await minus.arrayBuffer();
    const origData = orig && await orig.arrayBuffer();
    await tx(['songs', 'audio'], 'readwrite', (t) => {
      t.objectStore('songs').put(song);
      if (minusData) t.objectStore('audio').put(minusData, id + ':minus');
      if (origData) t.objectStore('audio').put(origData, id + ':orig');
    });
    navigator.storage?.persist?.();
    await openLibrary();
  } catch (e) {
    alert('Не удалось сохранить: ' + (e?.message || e));
  } finally {
    $('busy').hidden = true;
  }
}

async function removeSong() {
  if (!confirm(`Удалить «${editing.title}»?`)) return;
  const id = editing.id;
  await tx(['songs', 'audio'], 'readwrite', (t) => {
    t.objectStore('songs').delete(id);
    t.objectStore('audio').delete(id + ':minus');
    t.objectStore('audio').delete(id + ':orig');
  });
  await openLibrary();
}

// ---------- Звук ----------
// Web Audio: обе дорожки стартуют сэмпл в сэмпл, а громкость на iOS
// регулируется только так (у <audio> она там не меняется).

let ctx, gains;
let tracks = {};
let sources = [];
let pos = 0, startedAt = 0, duration = 0;
let playing = false;
let wakeLock = null;

function ensureContext() {
  if (ctx) return;
  // Чтобы звук шёл и при выключенном переключателе «без звука»
  if (navigator.audioSession) navigator.audioSession.type = 'playback';
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  gains = { minus: ctx.createGain(), orig: ctx.createGain() };
  gains.minus.connect(ctx.destination);
  gains.orig.connect(ctx.destination);
  ctx.onstatechange = () => { if (playing && ctx.state !== 'running') pause(); };
}

const now = () => playing ? Math.min(ctx.currentTime - startedAt, duration) : pos;

function stopSources() {
  for (const s of sources) { s.stop(); s.disconnect(); }
  sources = [];
}

async function play() {
  await ctx.resume();
  stopSources();
  if (pos >= duration) pos = 0;
  const when = ctx.currentTime + 0.03;
  for (const [name, buffer] of Object.entries(tracks)) {
    if (pos >= buffer.duration) continue;
    const s = ctx.createBufferSource();
    s.buffer = buffer;
    s.connect(gains[name]);
    s.start(when, pos);
    sources.push(s);
  }
  startedAt = when - pos;
  playing = true;
  $('playBtn').textContent = '❚❚';
  $('playBtn').setAttribute('aria-label', 'Пауза');
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  requestAnimationFrame(tick);
}

function pause() {
  if (playing) pos = Math.max(0, now());
  playing = false;
  stopSources();
  $('playBtn').textContent = '▶';
  $('playBtn').setAttribute('aria-label', 'Играть');
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function seek(t) {
  const wasPlaying = playing;
  pause();
  pos = Math.max(0, Math.min(t, duration));
  if (wasPlaying) play(); else render();
}

function applyVoice() {
  const v = tracks.orig ? +$('voice').value : 0;
  // Оригинал уже содержит музыку, поэтому линейный переход держит её ровной
  gains.orig.gain.value = v;
  gains.minus.gain.value = 1 - v;
}

// ---------- Плеер ----------

let current = null;
let activeLine = -1;
let syncIndex = null; // номер размечаемой строки или null
let dragging = false;

async function openPlayer(song) {
  ensureContext();
  ctx.resume(); // внутри тапа, иначе iOS не включит звук
  $('busy').hidden = false;
  try {
    const decode = async (key) => {
      const data = await getAudio(song.id + ':' + key);
      return data && ctx.decodeAudioData(data);
    };
    const [minus, orig] = await Promise.all([decode('minus'), decode('orig')]);
    tracks = orig ? { minus, orig } : { minus };
    current = song;
    pos = 0;
    duration = Math.max(...Object.values(tracks).map((b) => b.duration));
    $('playerTitle').textContent = song.title;
    $('seek').max = duration;
    $('durTime').textContent = clock(duration);
    $('voiceRow').hidden = !orig;
    $('voice').value = 0;
    applyVoice();
    endSync();
    show('player');
    $('lyrics').scrollTop = 0;
    render();
  } catch (e) {
    alert('Не удалось открыть аудио. Попробуйте mp3 или m4a. ' + (e?.message || ''));
  } finally {
    $('busy').hidden = true;
  }
}

function drawLyrics() {
  const box = $('lyrics');
  const timed = current.lines.some((l) => l.t != null);
  box.classList.toggle('timed', timed || syncIndex != null);
  const nodes = current.lines.map((line, i) => {
    const p = document.createElement('p');
    p.textContent = line.text;
    p.onclick = () => { if (syncIndex == null && line.t != null) seek(line.t); };
    return p;
  });
  if (!timed && syncIndex == null && nodes.length) {
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = 'Нажмите «Разметить» и тапайте в начале каждой строки — тогда текст пойдёт за музыкой.';
    nodes.unshift(hint);
  }
  box.replaceChildren(...nodes);
  activeLine = -1;
}

const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

function scrollToLine(p) {
  const box = $('lyrics');
  box.scrollTo({ top: p.offsetTop - box.clientHeight / 2 + p.offsetHeight / 2, behavior: 'smooth' });
}

function render() {
  const t = now();
  if (!dragging) $('seek').value = t;
  $('curTime').textContent = clock(Math.max(0, t));
  if (syncIndex != null) return;

  let index = -1;
  current.lines.forEach((l, i) => { if (l.t != null && l.t <= t + 0.05) index = i; });
  if (index === activeLine) return;
  activeLine = index;
  const rows = $('lyrics').querySelectorAll('p');
  rows.forEach((p, i) => {
    p.classList.toggle('now', i === index);
    p.classList.toggle('past', i < index);
  });
  if (rows.length) scrollToLine(rows[Math.max(index, 0)]);
}

function tick() {
  if (!playing) return;
  if (ctx.currentTime - startedAt >= duration) { pause(); pos = 0; render(); return; }
  render();
  requestAnimationFrame(tick);
}

// ---------- Разметка строк по тапу ----------

function startSync() {
  if (!current.lines.length) return alert('Сначала добавьте текст.');
  pause();
  pos = 0;
  syncIndex = 0;
  current.lines = current.lines.map((l) => ({ t: null, text: l.text }));
  $('syncBar').hidden = false;
  $('syncBtn').disabled = true;
  drawLyrics();
  markSyncLine();
  play();
}

function markSyncLine() {
  const rows = $('lyrics').querySelectorAll('p');
  rows.forEach((p, i) => {
    p.classList.toggle('next-mark', i === syncIndex);
    p.classList.toggle('past', i < syncIndex);
  });
  if (rows.length) scrollToLine(rows[Math.min(syncIndex, rows.length - 1)]);
}

function tapSync() {
  if (!playing) return play();
  current.lines[syncIndex].t = Math.round(now() * 100) / 100;
  syncIndex++;
  if (syncIndex >= current.lines.length) return finishSync();
  markSyncLine();
}

function undoSync() {
  if (syncIndex === 0) return;
  syncIndex--;
  const t = current.lines[syncIndex].t;
  current.lines[syncIndex].t = null;
  markSyncLine();
  seek(t - 3);
}

function endSync() {
  syncIndex = null;
  $('syncBar').hidden = true;
  $('syncBtn').disabled = false;
  drawLyrics();
}

// Прежняя разметка заменяется, только если отмечена хотя бы одна строка
async function finishSync() {
  if (current.lines.some((l) => l.t != null)) await putSong(current);
  else current = (await allSongs()).find((s) => s.id === current.id);
  endSync();
  render();
}

async function leavePlayer() {
  pause();
  if (syncIndex != null) await finishSync();
  tracks = {};
}

// ---------- Кнопки ----------

$('addBtn').onclick = () => openEditor(null);
$('cancelEdit').onclick = openLibrary;
$('saveBtn').onclick = save;
$('deleteBtn').onclick = removeSong;
$('backBtn').onclick = async () => { await leavePlayer(); await openLibrary(); };
$('editBtn').onclick = async () => { await leavePlayer(); openEditor(current); };
$('playBtn').onclick = () => playing ? pause() : play();
$('rewind').onclick = () => seek(now() - 5);
$('voice').oninput = applyVoice;
$('seek').oninput = () => { dragging = true; $('curTime').textContent = clock(+$('seek').value); };
$('seek').onchange = () => { dragging = false; seek(+$('seek').value); };
$('syncBtn').onclick = startSync;
$('syncTap').onclick = tapSync;
$('syncUndo').onclick = undoSync;
$('syncDone').onclick = () => { pause(); finishSync(); };

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && playing) {
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
    requestAnimationFrame(tick);
  }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');

openLibrary();
