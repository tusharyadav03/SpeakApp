// ─── Live captions engine (host side) ───────────────────────────────────────
// Takes the audio the host is already receiving from the speaker's phone,
// cuts it into sentences, and has a speech model in a Web Worker write each
// one down together with the language it was spoken in. The text then goes to
// the server like any caption, and every listener's screen translates it into
// the language they picked.
//
//   Segmenter      — finds where speech starts and stops (no model needed)
//   CaptionEngine  — loads the model, queues sentences, reports results
//
// See public/caption-worker.js for the model side.

import { LANG_CODES } from "./languages";

const RATE = 16000;
const HOP = 480; // 30 ms
const HOP_MS = 30;

/* ─── Caption quality ───
   "base"  about 95 MB once, a sentence takes about a second on a laptop with
           a graphics card; good for the major European languages.
   "small" about 410 MB once and 2–4 times slower, but clearly better for
           Hindi, Arabic and other languages the smaller model struggles with.
           Needs a graphics card; otherwise the standard model is used. */
export const CAPTION_MODELS = {
  base: { mb: 95, label: "Standard" },
  small: { mb: 410, label: "High accuracy" },
};

const QUALITY_KEY = "sa_caption_quality";

export function captionQuality() {
  try {
    const q = localStorage.getItem(QUALITY_KEY);
    if (q && CAPTION_MODELS[q]) return q;
  } catch {
    /* storage blocked */
  }
  return "base";
}

export function setCaptionQuality(q) {
  try {
    localStorage.setItem(QUALITY_KEY, q);
  } catch {
    /* storage blocked */
  }
}

export function captionsSupported() {
  return (
    typeof Worker !== "undefined" &&
    typeof WebAssembly !== "undefined" &&
    !!(window.AudioContext || window.webkitAudioContext)
  );
}

/* ─── Sentence finder ─── */
export class Segmenter {
  /** @param {(audio: Float32Array, info: {seconds: number, forced: boolean}) => void} onSegment */
  constructor(onSegment) {
    this.onSegment = onSegment;
    this._carry = new Float32Array(HOP);
    this._carryN = 0;
    this._pre = []; // last few quiet hops, kept so a sentence's first sound is not clipped
    this._chunks = [];
    this._len = 0;
    this._speaking = false;
    this._voicedRun = 0;
    this._silence = 0;
    this._voicedMs = 0;
    this._recent = []; // recent loudness values, for the background-noise estimate
    // id of the sentence being collected (starts from the clock so ids keep
    // rising if captions are switched off and on again)
    this.seg = Math.floor(Date.now() / 1000);
  }

  /** @param {Float32Array} f32  16 kHz mono samples */
  push(f32) {
    let i = 0;
    while (i < f32.length) {
      const take = Math.min(HOP - this._carryN, f32.length - i);
      this._carry.set(f32.subarray(i, i + take), this._carryN);
      this._carryN += take;
      i += take;
      if (this._carryN === HOP) {
        this._hop(this._carry.slice(0));
        this._carryN = 0;
      }
    }
  }

  _hop(h) {
    let sum = 0;
    for (let i = 0; i < h.length; i++) sum += h[i] * h[i];
    const rms = Math.sqrt(sum / h.length);
    // Background noise = the quietest moment of the last ~3 seconds.
    this._recent.push(rms);
    if (this._recent.length > 100) this._recent.shift();
    let floor = Infinity;
    for (const v of this._recent) if (v < floor) floor = v;
    const voiced = rms > Math.max(0.006, floor * 2.5 + 0.003);

    if (!this._speaking) {
      this._pre.push(h);
      if (this._pre.length > 10) this._pre.shift();
      this._voicedRun = voiced ? this._voicedRun + 1 : 0;
      if (this._voicedRun >= 3) {
        this._speaking = true;
        this._chunks = this._pre;
        this._len = this._pre.length * HOP;
        this._pre = [];
        this._silence = 0;
        this._voicedMs = this._voicedRun * HOP_MS;
        this._voicedRun = 0;
      }
      return;
    }

    this._chunks.push(h);
    this._len += HOP;
    if (voiced) {
      this._silence = 0;
      this._voicedMs += HOP_MS;
    } else this._silence += HOP_MS;

    const seconds = this._len / RATE;
    // The longer the sentence runs, the shorter a pause we accept as its end,
    // so captions never wait long for a speaker who barely breathes.
    const endPause = seconds < 5 ? 600 : seconds < 9 ? 360 : 210;
    if (this._silence >= endPause) this._emit(false);
    else if (seconds >= 14) this._emit(true);
  }

  _emit(forced) {
    const voicedMs = this._voicedMs;
    // Drop most of the trailing pause; keep a little so the last word is whole.
    const trim = Math.max(0, Math.floor((this._silence - 150) / HOP_MS));
    const chunks = trim ? this._chunks.slice(0, this._chunks.length - trim) : this._chunks;
    this._chunks = [];
    this._len = 0;
    this._silence = 0;
    this._voicedMs = 0;
    this._speaking = forced; // a forced cut carries straight on
    this.seg++;
    if (voicedMs < 240) return; // a click or a cough, not speech
    const audio = join(chunks);
    this.onSegment(audio, { seconds: audio.length / RATE, forced });
  }

  /** The sentence so far (for a live preview), or null if nobody is speaking. */
  current() {
    if (!this._speaking || this._voicedMs < 600) return null;
    return join(this._chunks);
  }

  get speaking() {
    return this._speaking;
  }

  /** The speaker stopped (turn ended): finish what was being said. */
  flush() {
    if (this._speaking) {
      this._emit(false);
      this._speaking = false;
    }
    this._pre = [];
    this._voicedRun = 0;
    this._carryN = 0;
  }
}

function join(chunks) {
  const out = new Float32Array(chunks.length * HOP);
  for (let i = 0; i < chunks.length; i++) out.set(chunks[i], i * HOP);
  return out;
}

/** Int16 PCM (16 kHz or 8 kHz) → Float32 at 16 kHz. */
export function pcmToFloat16k(buf, rate = RATE) {
  let ab = buf;
  if (ab && ab.buffer instanceof ArrayBuffer) {
    ab = ab.buffer.slice(ab.byteOffset, ab.byteOffset + ab.byteLength);
  }
  const i16 = new Int16Array(ab, 0, Math.floor(ab.byteLength / 2));
  if (rate === RATE) {
    const out = new Float32Array(i16.length);
    for (let i = 0; i < i16.length; i++) out[i] = i16[i] / 0x8000;
    return out;
  }
  // Slow-link audio arrives at a lower rate: stretch it by interpolation.
  const ratio = RATE / rate;
  const n = Math.floor(i16.length * ratio);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = i / ratio;
    const a = Math.floor(p);
    const b = Math.min(i16.length - 1, a + 1);
    out[i] = (i16[a] + (i16[b] - i16[a]) * (p - a)) / 0x8000;
  }
  return out;
}

// Things the model tends to "hear" in noise or silence. A caption that is
// nothing but one of these is dropped.
const PHANTOMS = [
  /^\W*(thank you|thanks)( (very|so) much)?( for (watching|listening))?\W*$/i,
  /^\W*(you|bye|okay|ok|so|oh|uh|um|hmm+)\W*$/i,
  /(subtitles?|sous-titres?|untertitel|subt[ií]tulos|sottotitoli|ondertitel).{0,40}(by|par|von|por|di|door|amara|community|communaut|gemeinschaft)/i,
  /amara\.org/i,
  /^\W*(merci|gracias|danke|grazie|obrigado)\W*$/i,
  /^[\s.…♪*\-–—!?¡¿,]*$/,
  /^\W*\[?\(?(music|musique|musik|música|applause|silence|blank_audio|laughter)\)?\]?\W*$/i,
];

function looksPhantom(text, seconds) {
  if (!text) return true;
  if (PHANTOMS.some((re) => re.test(text))) return true;
  // The same few words over and over is the model looping, not speech.
  const words = text.toLowerCase().split(/\s+/);
  if (words.length >= 9) {
    const seen = new Map();
    for (let i = 0; i + 2 < words.length; i++) {
      const k = `${words[i]} ${words[i + 1]} ${words[i + 2]}`;
      seen.set(k, (seen.get(k) || 0) + 1);
    }
    if (Math.max(...seen.values()) >= 4) return true;
  }
  // Far more text than anyone can say in that time.
  if (seconds > 0 && text.length / seconds > 45) return true;
  return false;
}

/* ─── Engine ─── */
export class CaptionEngine {
  /**
   * @param {{
   *   onStatus?: (s: {state: string, pct?: number, device?: string, message?: string}) => void,
   *   onCaption?: (c: {text: string, lang: string, interim: boolean, seg: number, speaker: any}) => void,
   *   onLanguage?: (lang: string|null) => void,
   * }} opts
   */
  constructor(opts = {}) {
    this.onStatus = opts.onStatus || (() => {});
    this.onCaption = opts.onCaption || (() => {});
    this.onLanguage = opts.onLanguage || (() => {});
    this.state = "off"; // off | loading | ready | error
    this.device = null;
    this.stats = { finals: 0, interims: 0, dropped: 0, lastMs: 0, phantom: 0 };
    this._worker = null;
    this._jobId = 0;
    this._busy = null; // the job the model is working on
    this._queue = []; // finished sentences waiting for the model
    this._turn = null; // {speaker, forced, lang}
    this._turnN = 0;
    this._lastInterimAt = 0;
    this._errors = 0; // jobs failed in a row
    this._timer = null;
    this._seg = new Segmenter((audio, info) => this._final(audio, info));
  }

  /** Download (first time) and start the model. Safe to call again. */
  start(quality = captionQuality()) {
    if (this.state === "loading" || this.state === "ready") return;
    if (!captionsSupported()) {
      this._status("error", { message: "This browser cannot run live captions." });
      return;
    }
    this._status("loading", { pct: 0 });
    let w;
    try {
      w = new Worker("/caption-worker.js", { type: "module" });
    } catch (e) {
      this._status("error", { message: "This browser cannot run live captions." });
      return;
    }
    this._worker = w;
    w.onmessage = (e) => this._onMessage(w, e.data || {});
    w.onerror = (e) => {
      if (this._worker !== w) return;
      console.warn("Caption worker failed:", e.message || e);
      this._fail("Live captions could not start. Check the internet connection and try again.");
    };
    w.postMessage({ type: "load", quality: CAPTION_MODELS[quality] ? quality : "base" });
    this._timer = setInterval(() => this._tick(), 500);
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    if (this._worker) {
      try { this._worker.terminate(); } catch {}
      this._worker = null;
    }
    this._busy = null;
    this._queue = [];
    this.state = "off"; // before the flush, so nothing more is queued
    this._seg.flush();
    this._turn = null;
    this._status("off");
  }

  get running() {
    return this.state === "ready";
  }

  /**
   * Who is speaking now. `speaker` is passed back with every caption;
   * `lang` is the language they said they speak ("auto"/empty = detect it).
   * Pass null when nobody is speaking.
   */
  setSpeaker(speaker, lang) {
    this._seg.flush(); // finish the previous speaker's last sentence under their name
    this._turnN++;
    const forced = lang && lang !== "auto" && LANG_CODES.includes(lang) ? lang : null;
    this._turn = speaker ? { n: this._turnN, speaker, forced, lang: forced } : null;
    this.onLanguage(forced);
  }

  /** Audio from the speaker: Int16 PCM frames (as relayed) … */
  pushPCM(buf, rate) {
    if (this.state !== "ready" || !this._turn || !buf) return;
    this._seg.push(pcmToFloat16k(buf, rate || RATE));
  }

  _final(audio, info) {
    if (this.state !== "ready" || !this._turn) return;
    this._queue.push({ audio, seconds: info.seconds, interim: false, turn: this._turn, seg: this._seg.seg - 1 });
    // Falling behind (slow computer): skip the oldest sentence rather than
    // let captions drift further and further behind the speaker.
    while (this._queue.length > 3) {
      this._queue.shift();
      this.stats.dropped++;
    }
    this._pump();
  }

  _tick() {
    // A model that stops answering (graphics driver reset, tab starved) must
    // not leave captions looking "on" while nothing comes out.
    if (this.state === "ready" && this._busy && performance.now() - this._busy.at > 45000) {
      this._fail("Live captions stopped responding. Turn them on again.");
      return;
    }
    if (this.state !== "ready" || this._busy || this._queue.length || !this._turn) return;
    // Live preview of the sentence still being spoken, when the model is free
    // and quick enough for it to be worth it.
    const now = performance.now();
    const every = Math.max(1400, this.stats.lastMs * 2.2);
    if (now - this._lastInterimAt < every) return;
    const audio = this._seg.current();
    if (!audio || audio.length < RATE * 1.2) return;
    this._lastInterimAt = now;
    this._post({ audio, seconds: audio.length / RATE, interim: true, turn: this._turn, seg: this._seg.seg });
  }

  _pump() {
    if (this._busy || !this._queue.length || this.state !== "ready") return;
    this._post(this._queue.shift());
  }

  _post(job) {
    job.id = ++this._jobId;
    job.at = performance.now();
    this._busy = job;
    const { audio } = job;
    this._worker.postMessage(
      {
        type: "run",
        id: job.id,
        audio,
        // Without a graphics card, working out the language costs as much as
        // the caption itself: do it until we are sure, then keep it.
        lang: job.turn.forced || (this.device === "wasm" && job.turn.sure ? job.turn.lang : "auto"),
        hint: job.turn.lang || null,
        allowed: LANG_CODES,
        interim: job.interim,
      },
      [audio.buffer],
    );
  }

  _onMessage(w, m) {
    if (this._worker !== w) return;
    if (m.type === "progress") this._status("loading", { pct: m.pct });
    else if (m.type === "ready") {
      this.device = m.device;
      this.quality = m.quality;
      this._status("ready", { device: m.device, quality: m.quality });
    } else if (m.type === "error") {
      if (m.fatal) {
        console.warn("Caption model failed to load:", m.message);
        this._fail("Live captions could not be downloaded. Check the internet connection and try again.");
        return;
      }
      console.warn("Caption job failed:", m.message);
      if (this._busy && this._busy.id === m.id) this._busy = null;
      if (++this._errors >= 4) {
        this._fail("Live captions stopped working. Turn them on again.");
        return;
      }
      this._pump();
    } else if (m.type === "result") {
      const job = this._busy && this._busy.id === m.id ? this._busy : null;
      this._busy = null;
      this._errors = 0;
      if (job) this._result(job, m);
      this._pump();
    }
  }

  _result(job, m) {
    this.stats.lastMs = m.ms;
    const text = (m.text || "").replace(/\s+/g, " ").trim();
    const turn = job.turn;
    if (job.interim) {
      // Out of date if that sentence has since been finished.
      if (this._turn !== turn || this._seg.seg !== job.seg || !this._seg.speaking) return;
      if (looksPhantom(text, job.seconds)) return;
      this.stats.interims++;
      this.onCaption({ text, lang: m.lang, interim: true, seg: job.seg, turn: turn.n, speaker: turn.speaker });
      return;
    }
    if (looksPhantom(text, job.seconds)) {
      this.stats.phantom++;
      return;
    }
    if (!turn.forced && m.prob >= 0.6 && job.seconds >= 1.5) turn.sure = true;
    if (!turn.forced && m.lang && turn.lang !== m.lang) {
      turn.lang = m.lang;
      if (this._turn === turn) this.onLanguage(m.lang);
    }
    this.stats.finals++;
    this.onCaption({ text, lang: m.lang, interim: false, seg: job.seg, turn: turn.n, speaker: turn.speaker });
  }

  _fail(message) {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    if (this._worker) {
      try { this._worker.terminate(); } catch {}
      this._worker = null;
    }
    this._busy = null;
    this._queue = [];
    this._status("error", { message });
  }

  _status(state, extra = {}) {
    this.state = state;
    this.onStatus({ state, ...extra });
  }
}
