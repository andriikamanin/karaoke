'use strict';

const $ = (id) => document.getElementById(id);

// ---------- Хранилище (всё лежит на самом устройстве) ----------

const dbReady = new Promise((resolve, reject) => {
  const req = indexedDB.open('karaoke', 2);
  req.onupgradeneeded = (e) => {
    const db = req.result;
    if (e.oldVersion < 1) {
      db.createObjectStore('songs', { keyPath: 'id' });
      db.createObjectStore('audio'); // ключ: "<id>:minus" | "<id>:orig"
    }
    if (e.oldVersion < 2) db.createObjectStore('takes', { keyPath: 'id' }).createIndex('songId', 'songId');
  };
  req.onsuccess = () => {
    req.result.onversionchange = () => req.result.close();
    resolve(req.result);
  };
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
const takesOf = (songId) => tx('takes', 'readonly', (t) => t.objectStore('takes').index('songId').getAll(songId));
const putTake = (take) => tx('takes', 'readwrite', (t) => { t.objectStore('takes').put(take); });
const deleteTake = (id) => tx('takes', 'readwrite', (t) => { t.objectStore('takes').delete(id); });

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
  $('takes').hidden = true;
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
  if (!confirm(`Удалить «${editing.title}» вместе с записями?`)) return;
  const id = editing.id;
  await tx(['songs', 'audio', 'takes'], 'readwrite', (t) => {
    t.objectStore('songs').delete(id);
    t.objectStore('audio').delete(id + ':minus');
    t.objectStore('audio').delete(id + ':orig');
    const takes = t.objectStore('takes');
    takes.index('songId').getAllKeys(id).onsuccess = (e) => e.target.result.forEach((key) => takes.delete(key));
  });
  await openLibrary();
}

// ---------- Звук ----------
// Web Audio: дорожки стартуют сэмпл в сэмпл, а громкость на iOS
// регулируется только так (у <audio> она там не меняется).

let ctx, gains, bus, master;
let buffers = {}; // { minus, orig } текущей песни
let tracks = {};  // что играет: имя -> { buffer, shift }
let sources = [];
let pos = 0, startedAt = 0, duration = 0;
let playing = false;
let wakeLock = null;

// 'playback' играет и при переключателе «без звука», но не даёт микрофон
function audioMode(type) {
  if (navigator.audioSession) navigator.audioSession.type = type;
}

function ensureContext() {
  audioMode('playback');
  if (ctx) return;
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  ({ gains, bus, master } = mixer(ctx));
  ctx.onstatechange = () => { if (playing && ctx.state !== 'running') pause(); };
}

// Ограничитель: позволяет сильно прибавить громкость без хрипа
function limiter(context, threshold) {
  const node = context.createDynamicsCompressor();
  node.threshold.value = threshold;
  node.knee.value = 0;
  node.ratio.value = 20;
  node.attack.value = 0.003;
  node.release.value = 0.15;
  return node;
}

// Общая схема для прослушивания и для сведения в файл
function mixer(context) {
  const gains = {};
  const bus = context.createGain();
  const master = limiter(context, -3);
  master.connect(context.destination);
  for (const name of ['minus', 'orig', 'mine']) gains[name] = context.createGain();
  gains.minus.connect(bus);
  gains.orig.connect(bus);
  gains.mine.connect(limiter(context, -8)).connect(bus);
  bus.connect(context.destination);
  return { gains, bus, master };
}

// Обычная песня идёт напрямую, запись — через общий ограничитель
function route(node, target) {
  node.disconnect();
  node.connect(target);
}

const levels = (item) => ({ minus: item.minusVolume ?? 1, orig: item.origVolume ?? 0, mine: item.volume });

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
  for (const [name, { buffer, shift }] of Object.entries(tracks)) {
    const offset = pos + shift; // место в файле, соответствующее позиции pos
    if (offset >= buffer.duration) continue;
    const s = ctx.createBufferSource();
    s.buffer = buffer;
    s.connect(gains[name]);
    s.start(when + Math.max(0, -offset), Math.max(0, offset));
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
  if (rec) return void stopRecording(); // пауза во время записи завершает её
  if (playing) pos = Math.max(0, now());
  playing = false;
  stopSources();
  $('playBtn').textContent = '▶';
  $('playBtn').setAttribute('aria-label', 'Играть');
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function seek(t) {
  if (rec) return;
  const wasPlaying = playing;
  pause();
  pos = Math.max(0, Math.min(t, duration));
  if (wasPlaying) play(); else render();
}

function applyVoice() {
  route(bus, take ? master : ctx.destination);
  if (take) {
    for (const [name, level] of Object.entries(levels(take))) gains[name].gain.value = level;
    return;
  }
  const v = buffers.orig ? +$('voice').value : 0;
  // Оригинал уже содержит музыку, поэтому линейный переход держит её ровной
  gains.orig.gain.value = v;
  gains.minus.gain.value = 1 - v;
}

function useSongTracks() {
  tracks = { minus: { buffer: buffers.minus, shift: 0 } };
  if (buffers.orig) tracks.orig = { buffer: buffers.orig, shift: 0 };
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
    buffers = { minus, orig };
    current = song;
    take = null;
    useSongTracks();
    pos = 0;
    duration = Math.max(minus.duration, orig?.duration || 0);
    $('playerTitle').textContent = song.title;
    $('seek').max = duration;
    $('durTime').textContent = clock(duration);
    $('voice').value = 0;
    applyVoice();
    endSync();
    updateControls();
    await countTakes();
    show('player');
    $('lyrics').scrollTop = 0;
    render();
  } catch (e) {
    alert('Не удалось открыть аудио. Попробуйте mp3 или m4a. ' + (e?.message || ''));
  } finally {
    $('busy').hidden = true;
  }
}

function updateControls() {
  const syncing = syncIndex != null;
  $('voiceRow').hidden = !buffers.orig || !!take;
  $('takeBar').hidden = !take;
  $('syncBtn').disabled = syncing || !!rec || !!take;
  $('recBtn').disabled = syncing;
  $('recBtn').textContent = rec ? '■ Стоп' : '● Записать';
  $('recBtn').classList.toggle('on', !!rec);
  $('takesBtn').disabled = syncing || !!rec;
  $('rewind').disabled = $('seek').disabled = !!rec;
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
  updateControls();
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
  updateControls();
  drawLyrics();
}

// Прежняя разметка заменяется, только если отмечена хотя бы одна строка
async function finishSync() {
  if (current.lines.some((l) => l.t != null)) await putSong(current);
  else current = (await allSongs()).find((s) => s.id === current.id);
  endSync();
  render();
}

// ---------- Запись голоса ----------

let rec = null;    // идущая запись
let take = null;   // прослушиваемая запись
let arming = false;

async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    return alert('Этот браузер не умеет записывать звук. Обновите iOS.');
  }
  if (arming) return;
  arming = true;
  closeTake();
  pause();
  const song = current;
  let stream;
  try {
    audioMode('play-and-record');
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    // Пока висел запрос микрофона, могли уйти с экрана
    if ($('player').hidden || current !== song) throw null;
    await ctx.resume();
    const type = ['audio/mp4', 'audio/webm'].find((t) => MediaRecorder.isTypeSupported(t));
    const recorder = new MediaRecorder(stream, type ? { mimeType: type } : {});
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    await new Promise((resolve, reject) => {
      recorder.onstart = resolve;
      recorder.onerror = (e) => reject(e.error);
      recorder.start();
    });
    const recordedFrom = ctx.currentTime;
    pos = 0;
    await play();
    // Сколько секунд в начале файла прошло до старта музыки в наушниках
    const delay = startedAt - recordedFrom + (ctx.outputLatency || 0);
    rec = { recorder, stream, chunks, delay, songId: song.id };
    updateControls();
    render();
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    audioMode('playback');
    if (e) alert('Не получилось включить микрофон: ' + (e.name === 'NotAllowedError' ? 'нет разрешения.' : e.message));
  } finally {
    arming = false;
  }
}

async function stopRecording() {
  const r = rec;
  if (!r) return;
  rec = null;
  const length = now();
  pause();
  updateControls();
  await new Promise((resolve) => { r.recorder.onstop = resolve; r.recorder.stop(); });
  r.stream.getTracks().forEach((t) => t.stop());
  audioMode('playback');
  if (!r.chunks.length || length < 1) return;
  try {
    const data = await new Blob(r.chunks).arrayBuffer();
    const id = String(Date.now());
    await putTake({ id, songId: r.songId, data, delay: r.delay, nudge: 0, volume: 1.5, length });
    navigator.storage?.persist?.();
    await countTakes();
    if (!$('player').hidden && current.id === r.songId) await openTakes();
  } catch (e) {
    alert('Не удалось сохранить запись: ' + (e?.message || e));
  }
}

async function countTakes() {
  const n = (await takesOf(current.id)).length;
  $('takesBtn').textContent = n ? `Мои записи (${n})` : 'Мои записи';
}

function button(label, onclick, extra = '') {
  const b = document.createElement('button');
  b.className = 'pill ' + extra;
  b.textContent = label;
  b.onclick = () => onclick(b);
  return b;
}

async function openTakes() {
  pause();
  const list = (await takesOf(current.id)).sort((a, b) => b.id - a.id);
  $('takeList').replaceChildren(...list.map((item) => {
    const li = document.createElement('li');
    const name = document.createElement('div');
    name.textContent = `${takeName(item)} · ${clock(item.length)}`;
    const actions = document.createElement('div');
    actions.className = 'actions';
    actions.append(
      button('▶ Слушать', () => listen(item), 'primary'),
      button('Отправить', (b) => share(item, b)),
      button('Удалить', async () => {
        if (!confirm('Удалить эту запись?')) return;
        await deleteTake(item.id);
        if (take?.id === item.id) closeTake();
        await countTakes();
        await openTakes();
      }, 'danger'),
    );
    li.append(name, actions);
    return li;
  }));
  $('noTakes').hidden = list.length > 0;
  $('takes').hidden = false;
}

const takeName = (item) => new Date(+item.id).toLocaleString('ru', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

async function decodeTake(item) {
  // decodeAudioData забирает буфер себе, поэтому отдаём копию
  const buffer = await ctx.decodeAudioData(item.data.slice(0));
  // Микрофон без автоусиления пишет тихо: подтягиваем пик записи почти к максимуму
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
  let peak = 0;
  for (const data of channels) for (const x of data) peak = Math.max(peak, Math.abs(x));
  const boost = peak ? Math.min(10, 0.9 / peak) : 1;
  if (boost > 1) for (const data of channels) for (let i = 0; i < data.length; i++) data[i] *= boost;
  return buffer;
}

async function listen(item) {
  ctx.resume();
  try {
    const voice = await decodeTake(item);
    pause();
    take = item;
    useSongTracks();
    tracks.mine = { buffer: voice, shift: item.delay + item.nudge };
    $('takeName').textContent = 'Запись: ' + takeName(item);
    $('takeVolume').value = item.volume;
    $('takeMinus').value = levels(item).minus;
    $('takeOrig').value = levels(item).orig;
    $('takeOrigRow').hidden = !buffers.orig;
    $('takeNudge').value = item.nudge;
    applyVoice();
    updateControls();
    $('takes').hidden = true;
    pos = 0;
    await play();
  } catch (e) {
    alert('Не удалось открыть запись: ' + (e?.message || e));
  }
}

function closeTake() {
  if (!take) return;
  pause();
  take = null;
  useSongTracks();
  applyVoice();
  updateControls();
}

// ---------- Сведение записи с минусом в один файл ----------

async function mixTake(item) {
  const voice = await decodeTake(item);
  const minus = buffers.minus;
  const shift = item.delay + item.nudge;
  const seconds = Math.max(1, Math.min(minus.duration, voice.duration - shift));
  const rate = minus.sampleRate;
  const offline = new OfflineAudioContext(2, Math.ceil(seconds * rate), rate);
  const mix = mixer(offline);
  route(mix.bus, mix.master);
  const parts = { minus: [minus, 0], orig: [buffers.orig, 0], mine: [voice, shift] };
  for (const [name, level] of Object.entries(levels(item))) {
    const [buffer, offset] = parts[name];
    if (!buffer || !level || offset >= buffer.duration) continue;
    mix.gains[name].gain.value = level;
    const source = offline.createBufferSource();
    source.buffer = buffer;
    source.connect(mix.gains[name]);
    source.start(Math.max(0, -offset), Math.max(0, offset));
  }
  return wav(await offline.startRendering());
}

function wav(audio) {
  const channels = [audio.getChannelData(0), audio.getChannelData(1)];
  let peak = 1;
  for (const data of channels) for (const x of data) peak = Math.max(peak, Math.abs(x));
  const size = audio.length * 4;
  const view = new DataView(new ArrayBuffer(44 + size));
  const tag = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  tag(0, 'RIFF'); view.setUint32(4, 36 + size, true); tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 2, true);
  view.setUint32(24, audio.sampleRate, true); view.setUint32(28, audio.sampleRate * 4, true);
  view.setUint16(32, 4, true); view.setUint16(34, 16, true);
  tag(36, 'data'); view.setUint32(40, size, true);
  for (let i = 0; i < audio.length; i++) {
    for (let c = 0; c < 2; c++) view.setInt16(44 + i * 4 + c * 2, (channels[c][i] / peak) * 32767, true);
  }
  return view.buffer;
}

async function share(item, btn) {
  btn.disabled = true;
  btn.textContent = 'Свожу…';
  try {
    const name = `${current.title} - мой голос.wav`.replace(/[\/\\:]/g, ' ');
    const file = new File([await mixTake(item)], name, { type: 'audio/wav' });
    const send = async () => {
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file] });
      } else {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(file);
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      }
    };
    // iOS открывает меню «Поделиться» только сразу после тапа,
    // поэтому после сведения просим тапнуть ещё раз
    btn.textContent = 'Файл готов ⤴';
    btn.onclick = () => send().catch((e) => { if (e.name !== 'AbortError') alert(e.message); });
  } catch (e) {
    btn.textContent = 'Отправить';
    alert('Не удалось свести запись: ' + (e?.message || e));
  } finally {
    btn.disabled = false;
  }
}

async function leavePlayer() {
  await stopRecording();
  pause();
  if (syncIndex != null) await finishSync();
  take = null;
  buffers = {};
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
$('recBtn').onclick = () => rec ? stopRecording() : startRecording();
$('takesBtn').onclick = openTakes;
$('closeTakes').onclick = () => { $('takes').hidden = true; };
$('closeTake').onclick = closeTake;
for (const [id, key] of [['takeVolume', 'volume'], ['takeMinus', 'minusVolume'], ['takeOrig', 'origVolume']]) {
  $(id).oninput = () => { take[key] = +$(id).value; applyVoice(); };
  $(id).onchange = () => putTake(take);
}
$('takeNudge').onchange = () => {
  take.nudge = +$('takeNudge').value;
  tracks.mine.shift = take.delay + take.nudge;
  putTake(take);
  seek(now());
};

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'hidden') return void stopRecording();
  if (playing) {
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
    requestAnimationFrame(tick);
  }
});

// Подсказка про установку нужна, только пока открыто во вкладке браузера
$('installHint').hidden = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');

openLibrary();
