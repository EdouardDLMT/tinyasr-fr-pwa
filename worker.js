let engine = null;
let memory = null;
let vad = null;
let model = 0;
let session = 0;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const BEAM = 1;

function bytes() {
  return new Uint8Array(memory.buffer);
}

function stringAt(pointer) {
  if (!pointer) return "";
  const content = bytes();
  let end = pointer;
  while (content[end]) end++;
  return decoder.decode(content.slice(pointer, end));
}

function allocate(content) {
  const pointer = engine.tinyasr_alloc(content.length);
  bytes().set(content, pointer);
  return [pointer, content.length];
}

function release(allocation) {
  engine.tinyasr_dealloc(allocation[0], allocation[1]);
}

function withPcm(samples, callback) {
  const pointer = engine.tinyasr_alloc(samples.length * 4);
  new Float32Array(memory.buffer, pointer, samples.length).set(samples);
  try {
    return callback(pointer);
  } finally {
    engine.tinyasr_dealloc(pointer, samples.length * 4);
  }
}

function loadModel(buffer) {
  if (model) return;
  const asr = allocate(new Uint8Array(buffer));
  const vadBuffer = allocate(vad);
  const errorPointer = engine.tinyasr_alloc(512);
  bytes()[errorPointer] = 0;
  const loaded = engine.tinyasr_load(asr[0], asr[1], vadBuffer[0], vadBuffer[1], errorPointer, 512);
  const error = stringAt(errorPointer);
  release(asr);
  release(vadBuffer);
  engine.tinyasr_dealloc(errorPointer, 512);
  if (!loaded) throw new Error(error || "Impossible de charger le modèle français");
  model = loaded;
}

function create(callback) {
  const language = allocate(encoder.encode("fr\0"));
  const errorPointer = engine.tinyasr_alloc(512);
  bytes()[errorPointer] = 0;
  const pointer = callback(language[0], errorPointer, 512);
  const error = stringAt(errorPointer);
  release(language);
  engine.tinyasr_dealloc(errorPointer, 512);
  if (!pointer) throw new Error(error || "Impossible de démarrer la reconnaissance");
  return pointer;
}

function newSession() {
  return create((language, error, length) => engine.tinyasr_session_new(model, language, engine.tinyasr_clock(), BEAM, 0, error, length));
}

function finishSession() {
  if (!session) return [];
  const events = JSON.parse(stringAt(engine.tinyasr_session_finish(session)));
  engine.tinyasr_session_free(session);
  session = 0;
  return events;
}

function postEvents(events) {
  if (events.length) self.postMessage({ type: "events", ev: events });
}

self.onmessage = async event => {
  const message = event.data;
  try {
    if (message.type === "init") {
      const instance = new WebAssembly.Instance(new WebAssembly.Module(message.wasm), {
        env: { now: () => performance.now() / 1000 }
      });
      engine = instance.exports;
      memory = engine.memory;
      vad = new Uint8Array(message.vad);
      self.postMessage({ type: "ready", id: message.id });
    } else if (message.type === "model") {
      loadModel(message.buf);
      self.postMessage({ type: "loaded", id: message.id });
    } else if (message.type === "start") {
      postEvents(finishSession());
      if (!model) throw new Error("Le modèle français n’est pas chargé");
      session = newSession();
      self.postMessage({ type: "started", id: message.id });
    } else if (message.type === "audio") {
      if (session) {
        const result = withPcm(message.x, pointer => engine.tinyasr_session_push(session, pointer, message.x.length));
        postEvents(JSON.parse(stringAt(result)));
      }
    } else if (message.type === "stop") {
      postEvents(finishSession());
      self.postMessage({ type: "stopped", id: message.id });
    } else if (message.type === "file") {
      postEvents(finishSession());
      const started = performance.now();
      const totalSeconds = message.x.length / 16000;
      const file = create((language, error, length) => engine.tinyasr_file_new(model, language, BEAM, error, length));
      try {
        const drain = () => {
          for (let pointer; (pointer = engine.tinyasr_file_next(file));) {
            const words = JSON.parse(stringAt(pointer));
            self.postMessage({ type: "events", ev: [{ type: "commit", words }] });
            self.postMessage({
              type: "progress",
              id: message.id,
              done: totalSeconds > 0 ? Math.min(1, engine.tinyasr_file_position(file) / totalSeconds) : 1
            });
          }
        };
        for (let offset = 0; offset < message.x.length; offset += 80000) {
          const chunk = message.x.subarray(offset, Math.min(offset + 80000, message.x.length));
          withPcm(chunk, pointer => engine.tinyasr_file_push(file, pointer, chunk.length));
          drain();
        }
        engine.tinyasr_file_finish(file);
        drain();
        const language = stringAt(engine.tinyasr_file_lang(file));
        const rtf = (performance.now() - started) / 1000 / Math.max(totalSeconds, 0.001);
        self.postMessage({ type: "filedone", id: message.id, rtf, lang: language });
      } finally {
        engine.tinyasr_file_free(file);
      }
    }
  } catch (error) {
    self.postMessage({ type: "error", id: message.id, text: String(error && error.stack || error) });
  }
};
