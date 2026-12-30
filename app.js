const $ = id => document.getElementById(id);
const AudioContextClass = window.AudioContext || window.webkitAudioContext;
const OfflineAudioContextClass = window.OfflineAudioContext || window.webkitOfflineAudioContext;

let worker;
let ready = false;
let busy = false;
let recording = null;
let modelReady = false;
let modelPromise = null;
let requestSequence = 0;
let recAudio = [];
let frozenWords = [];
let openWords = [];
let tailWords = [];
let audioUrl = null;
let deferredPrompt = null;
let offlineReady = false;
const pending = new Map();

function setStatus(message, error = false) {
  $("status").textContent = message;
  $("status").classList.toggle("error", error);
}

function setProgress(label, value = null) {
  $("progress").hidden = false;
  $("progressText").textContent = value === null ? label : `${label} ${Math.round(value * 100)} %`;
  if (value === null) {
    $("progressBar").removeAttribute("value");
  } else {
    $("progressBar").max = 1;
    $("progressBar").value = value;
  }
}

function clearProgress() {
  $("progress").hidden = true;
}

function updateControls() {
  const fileDisabled = !ready || busy || Boolean(recording);
  $("mic").disabled = !ready || (busy && !recording);
  $("mic").textContent = recording ? "■ Arrêter" : "● Enregistrer";
  $("mic").classList.toggle("live", Boolean(recording));
  $("mic").classList.toggle("primary", !recording);
  $("file").disabled = fileDisabled;
  $("filebtn").classList.toggle("disabled", fileDisabled);
  $("clear").disabled = !ready || busy || Boolean(recording);
  $("save").hidden = !recAudio.length || busy || Boolean(recording);
}

function request(type, data = {}, transfer = []) {
  const id = ++requestSequence;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      worker.postMessage({ id, type, ...data }, transfer);
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
}

function resolveRequest(id, value) {
  const item = pending.get(id);
  if (!item) return;
  pending.delete(id);
  item.resolve(value);
}

function rejectRequest(id, error) {
  const item = pending.get(id);
  if (!item) return;
  pending.delete(id);
  item.reject(error);
}

function rejectAll(error) {
  for (const item of pending.values()) item.reject(error);
  pending.clear();
}

function wordsText(words) {
  let text = "";
  words.forEach((word, index) => {
    if (word.text === "\n" || word.text === "\n\n") {
      text += word.text;
      return;
    }
    if (index > 0 && !word.join && !text.endsWith(" ") && !text.endsWith("\n")) text += " ";
    text += word.text;
  });
  return text;
}

function renderTranscript() {
  const out = $("out");
  out.replaceChildren();
  if (!frozenWords.length && !openWords.length && !tailWords.length) {
    const empty = document.createElement("span");
    empty.className = "empty";
    empty.textContent = "Votre transcription apparaîtra ici. Enregistrez votre voix ou importez un fichier audio.";
    out.append(empty);
    return;
  }
  let text = wordsText(frozenWords);
  for (const words of [openWords, tailWords]) {
    if (!words.length) continue;
    if (text && !text.endsWith(" ") && !text.endsWith("\n") && !words[0].join) text += " ";
    text += wordsText(words);
  }
  out.textContent = text;
}

function clearTranscript() {
  frozenWords = [];
  openWords = [];
  tailWords = [];
  renderTranscript();
}

function setAudio(blob) {
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  audioUrl = null;
  if (!blob) {
    $("player").hidden = true;
    $("player").removeAttribute("src");
    return;
  }
  audioUrl = URL.createObjectURL(blob);
  $("player").src = audioUrl;
  $("player").hidden = false;
}

function handleEvents(events) {
  for (const event of events) {
    if (event.type === "commit") {
      frozenWords.push(...event.words);
      openWords = [];
      tailWords = [];
    } else if (event.type === "replace") {
      frozenWords = [...event.words];
      openWords = [];
      tailWords = [];
    } else if (event.type === "partial") {
      openWords = event.open || [];
      tailWords = event.tail || [];
    }
  }
  renderTranscript();
}

function onWorkerMessage(event) {
  const message = event.data;
  if (["ready", "loaded", "started", "stopped", "filedone"].includes(message.type)) resolveRequest(message.id, message);
  if (message.type === "events") handleEvents(message.ev || []);
  if (message.type === "progress") setProgress("Transcription du fichier…", message.done);
  if (message.type === "error") {
    const error = new Error(message.text || "Erreur du moteur de reconnaissance");
    if (message.id) rejectRequest(message.id, error);
    else rejectAll(error);
    setStatus(error.message, true);
    clearProgress();
    setBusy(false);
  }
}

function onWorkerFailure(event) {
  const error = new Error(event.message || "Le moteur de reconnaissance s’est arrêté");
  rejectAll(error);
  ready = false;
  setBusy(false);
  setStatus(error.message, true);
}

function setBusy(value) {
  busy = value;
  updateControls();
}

async function fetchBuffer(path, onProgress) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`Impossible de charger ${path} (${response.status})`);
  if (!onProgress || !response.body) return response.arrayBuffer();
  const total = Number(response.headers.get("content-length")) || 0;
  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress(loaded, total);
  }
  const result = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result.buffer;
}

async function loadEngine() {
  let wasm;
  try {
    wasm = await fetchBuffer("./vendor/tinyasr-relaxed.wasm");
    if (!WebAssembly.validate(wasm)) throw new Error("Relaxed SIMD indisponible");
  } catch {
    wasm = await fetchBuffer("./vendor/tinyasr.wasm");
  }
  const vad = await fetchBuffer("./models/silero_vad.onnx");
  await request("init", { wasm, vad }, [wasm, vad]);
  ready = true;
}

async function ensureModel() {
  if (modelReady) return;
  if (modelPromise) return modelPromise;
  modelPromise = (async () => {
    setProgress("Téléchargement du modèle français…", null);
    const buffer = await fetchBuffer("./models/fr-de.tzf", (loaded, total) => {
      setProgress("Chargement du modèle français…", total ? loaded / total : null);
    });
    setProgress("Initialisation du modèle français…", null);
    await request("model", { buf: buffer }, [buffer]);
    modelReady = true;
    clearProgress();
  })().catch(error => {
    modelPromise = null;
    clearProgress();
    throw error;
  });
  return modelPromise;
}

function markOfflineReady() {
  offlineReady = true;
  $("offline").classList.add("ready");
  $("offline").textContent = navigator.onLine ? "Application disponible hors ligne" : "Mode hors ligne · application disponible";
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) {
    $("offline").textContent = "Mode hors ligne nécessite HTTPS ou localhost";
    return;
  }
  try {
    await navigator.serviceWorker.register("./sw.js");
    const registration = await navigator.serviceWorker.ready;
    if (registration.active) markOfflineReady();
  } catch {
    $("offline").textContent = "Le cache hors ligne n’a pas pu être initialisé";
  }
}

function wav(chunks) {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const buffer = new DataView(new ArrayBuffer(44 + 2 * length));
  const writeText = (offset, text) => [...text].forEach((character, index) => buffer.setUint8(offset + index, character.charCodeAt(0)));
  writeText(0, "RIFF");
  buffer.setUint32(4, 36 + 2 * length, true);
  writeText(8, "WAVEfmt ");
  buffer.setUint32(16, 16, true);
  buffer.setUint16(20, 1, true);
  buffer.setUint16(22, 1, true);
  buffer.setUint32(24, 16000, true);
  buffer.setUint32(28, 32000, true);
  buffer.setUint16(32, 2, true);
  buffer.setUint16(34, 16, true);
  writeText(36, "data");
  buffer.setUint32(40, 2 * length, true);
  let offset = 44;
  for (const chunk of chunks) {
    for (const value of chunk) {
      buffer.setInt16(offset, Math.max(-1, Math.min(1, value)) * 32767, true);
      offset += 2;
    }
  }
  return new Blob([buffer], { type: "audio/wav" });
}

async function openMicrophone(onChunk) {
  if (!navigator.mediaDevices?.getUserMedia || !AudioContextClass) throw new Error("La capture microphone n’est pas disponible");
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
  });
  const context = new AudioContextClass();
  try {
    if (!context.audioWorklet || !window.AudioWorkletNode) throw new Error("AudioWorklet indisponible");
    await context.audioWorklet.addModule("./audio-worklet.js");
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, "tinyasr-resampler");
    const mute = context.createGain();
    mute.gain.value = 0;
    node.port.onmessage = event => onChunk(event.data);
    source.connect(node);
    node.connect(mute);
    mute.connect(context.destination);
    if (context.state === "suspended") await context.resume();
    return { stream, context, nodes: [source, node, mute] };
  } catch (error) {
    stream.getTracks().forEach(track => track.stop());
    if (context.state !== "closed") await context.close();
    throw error;
  }
}

async function closeMicrophone(microphone) {
  microphone.nodes.forEach(node => {
    try { node.disconnect(); } catch {}
  });
  microphone.stream.getTracks().forEach(track => track.stop());
  if (microphone.context.state !== "closed") await microphone.context.close();
}

async function startRecording() {
  if (recording) {
    const current = recording;
    recording = null;
    setBusy(true);
    try {
      await closeMicrophone(current);
      await request("stop");
      if (recAudio.length) setAudio(wav(recAudio));
      setStatus("Enregistrement arrêté. Le texte final apparaît ci-dessus.");
    } catch (error) {
      setStatus(`Arrêt du microphone : ${error.message}`, true);
    } finally {
      setBusy(false);
    }
    return;
  }
  if (!ready || busy) return;
  setBusy(true);
  try {
    await ensureModel();
    clearTranscript();
    recAudio = [];
    setAudio(null);
    await request("start", { lang: "fr" });
    const microphone = await openMicrophone(chunk => {
      recAudio.push(chunk.slice());
      worker.postMessage({ type: "audio", x: chunk }, [chunk.buffer]);
    });
    recording = microphone;
    setBusy(false);
    setStatus("Enregistrement… Parlez maintenant.");
  } catch (error) {
    try { await request("stop"); } catch {}
    setBusy(false);
    setStatus(`Microphone : ${error.message}`, true);
  }
}

async function transcribeFile(file) {
  if (!file || !ready || busy || recording) return;
  setBusy(true);
  try {
    await ensureModel();
    clearTranscript();
    recAudio = [];
    setAudio(file);
    setStatus("Décodage du fichier…");
    if (!AudioContextClass || !OfflineAudioContextClass) throw new Error("Le décodage audio n’est pas disponible");
    const context = new AudioContextClass();
    let decoded;
    try {
      decoded = await context.decodeAudioData(await file.arrayBuffer());
    } finally {
      if (context.state !== "closed") await context.close();
    }
    const duration = decoded.duration || decoded.length / decoded.sampleRate;
    const offline = new OfflineAudioContextClass(1, Math.max(1, Math.ceil(duration * 16000)), 16000);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    const rendered = await offline.startRendering();
    const pcm = rendered.getChannelData(0).slice();
    setProgress("Transcription du fichier…", 0);
    const result = await request("file", { x: pcm, lang: "fr" }, [pcm.buffer]);
    const speed = result.rtf > 0 ? `${(1 / result.rtf).toFixed(1)}× plus rapide que le temps réel` : "terminée";
    setStatus(`Transcription terminée (${speed}).`);
  } catch (error) {
    setStatus(`Fichier : ${error.message}`, true);
  } finally {
    clearProgress();
    setBusy(false);
  }
}

$("mic").addEventListener("click", startRecording);
$("clear").addEventListener("click", clearTranscript);
$("file").addEventListener("change", event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (file) transcribeFile(file);
});
$("save").addEventListener("click", () => {
  if (!recAudio.length) return;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(wav(recAudio));
  link.download = `tinyasr-francais-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}.wav`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
document.addEventListener("dragover", event => event.preventDefault());
document.addEventListener("drop", event => {
  event.preventDefault();
  const file = event.dataTransfer.files[0];
  if (file) transcribeFile(file);
});
window.addEventListener("beforeinstallprompt", event => {
  event.preventDefault();
  deferredPrompt = event;
  $("install").hidden = false;
});
$("installBtn").addEventListener("click", async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  $("install").hidden = true;
});
window.addEventListener("appinstalled", () => {
  deferredPrompt = null;
  $("install").hidden = true;
  setStatus("Application installée.");
});
window.addEventListener("offline", () => {
  if (offlineReady) $("offline").textContent = "Mode hors ligne · application disponible";
});
window.addEventListener("online", () => {
  if (offlineReady) $("offline").textContent = "Application disponible hors ligne";
});

async function boot() {
  registerServiceWorker();
  worker = new Worker("./worker.js");
  worker.onmessage = onWorkerMessage;
  worker.onerror = onWorkerFailure;
  worker.onmessageerror = onWorkerFailure;
  try {
    await loadEngine();
    setStatus("Moteur prêt. Le modèle français se chargera à la première utilisation.");
  } catch (error) {
    setStatus(`Initialisation : ${error.message}`, true);
  }
  updateControls();
}

boot();
