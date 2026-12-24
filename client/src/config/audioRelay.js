// ─── Audio helpers: mic tap, server relay, playback ──────────────────────────
// WebRTC gives the lowest latency but needs a direct network path between the
// speaker's phone and the host. When that path cannot be formed, the phone
// sends its microphone as small PCM frames over the existing Socket.IO
// connection and the server hands them to the host. That path works wherever
// the page itself works, at roughly 0.2–0.3 s of delay.
//
//   MicTap       — reads the phone mic: real input level + 16 kHz PCM frames
//   RelayPlayer  — host side: plays relayed PCM frames with a small jitter buffer
//   watchStreamLevel — host side: real level of the incoming WebRTC stream

export const RELAY_RATE = 16000; // Hz, mono, 16-bit (normal quality)
export const RELAY_RATE_LOW = 8000; // half the data, for slow connections
const FRAME_MS = 40;
const MAX_FRAME_SAMPLES = (RELAY_RATE * FRAME_MS) / 1000; // 640

/* ─── One shared AudioContext, unlocked by a user gesture ─── */
let ctx = null;

export function getAudioCtx() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      ctx = new AC({ latencyHint: "interactive" });
    } catch {
      try { ctx = new AC(); } catch { return null; }
    }
  }
  return ctx;
}

/** Call from a click/tap handler. Browsers keep audio suspended until then. */
export function unlockAudio() {
  const c = getAudioCtx();
  if (c && c.state !== "running") c.resume().catch(() => {});
  return c;
}

// Coming back to the page (phone unlocked, app switched back): the browser may
// have paused the audio engine and dropped the screen lock. Restore both.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (ctx && ctx.state !== "running") ctx.resume().catch(() => {});
    acquireWake();
  });
}

/* ─── Keep the phone awake while queued or speaking ───
   A locked phone stops sending the microphone. Each caller gets a release
   function; the screen lock is held while at least one caller wants it. */
let wakeWanted = 0;
let wakeSentinel = null;
let wakePending = false;

async function acquireWake() {
  if (!wakeWanted || wakeSentinel || wakePending) return;
  if (typeof navigator === "undefined" || !navigator.wakeLock) return;
  if (document.visibilityState !== "visible") return;
  wakePending = true;
  try {
    const sentinel = await navigator.wakeLock.request("screen");
    if (!wakeWanted) {
      sentinel.release().catch(() => {});
    } else {
      wakeSentinel = sentinel;
      sentinel.addEventListener("release", () => {
        if (wakeSentinel === sentinel) wakeSentinel = null;
      });
    }
  } catch {
    /* not allowed right now (battery saver, page hidden): try again later */
  } finally {
    wakePending = false;
  }
}

export function keepAwake() {
  wakeWanted++;
  acquireWake();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    wakeWanted = Math.max(0, wakeWanted - 1);
    if (!wakeWanted && wakeSentinel) {
      const sentinel = wakeSentinel;
      wakeSentinel = null;
      sentinel.release().catch(() => {});
    }
  };
}

/** iPhone/iPad: tell the system this page records, so audio work is not
 *  treated as background playback that can be paused. No-op elsewhere. */
export function setMicSession(on) {
  try {
    if (navigator.audioSession) navigator.audioSession.type = on ? "play-and-record" : "auto";
  } catch {
    /* unsupported value on this version */
  }
}

let autoUnlockInstalled = false;
/** Unlock on the first interaction anywhere on the page (safe to call often). */
export function installAutoUnlock() {
  if (autoUnlockInstalled) return;
  autoUnlockInstalled = true;
  const h = () => unlockAudio();
  ["pointerdown", "touchend", "keydown", "click"].forEach((ev) =>
    window.addEventListener(ev, h, { capture: true, passive: true }),
  );
}

/* ─── Mic tap (speaker's phone) ─── */
const WORKLET_SRC = `
class SpeakAppTap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(1024); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) {
          this.port.postMessage(this.buf.slice(0));
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("speakapp-tap", SpeakAppTap);
`;
let workletUrl = null;
const workletLoaded = new WeakSet();

export class MicTap {
  /**
   * @param {MediaStream} stream  microphone stream (the same one WebRTC sends)
   * @param {{onFrame?: (pcm: ArrayBuffer, rate: number) => void}} opts  called
   *        with 40 ms Int16 frames (16 kHz, or 8 kHz after setRate) while
   *        `sending` is true
   */
  constructor(stream, opts = {}) {
    this.stream = stream;
    this.onFrame = opts.onFrame || null;
    this.sending = false;
    this.level = 0; // smoothed 0..1, for meters
    this.zeroMs = 0; // how long the input has been digital silence
    this.sawSignal = false; // true once any non-zero sample arrived
    this.frames = 0; // input chunks processed (0 => the tap is not running)
    this._nodes = [];
    this._closed = false;
    this._pos = 0;
    this._acc = 0;
    this._cnt = 0;
    this._out = new Int16Array(MAX_FRAME_SAMPLES);
    this._outN = 0;
    this.rate = RELAY_RATE;
    this._frameN = MAX_FRAME_SAMPLES;
    this._ratio = 3;
  }

  /** Change the relay sample rate (16000 normal, 8000 for slow connections). */
  setRate(rate) {
    if (rate === this.rate || rate > RELAY_RATE) return;
    this.rate = rate;
    this._frameN = Math.round((rate * FRAME_MS) / 1000);
    const c = getAudioCtx();
    this._ratio = (c ? c.sampleRate : 48000) / rate;
    this._pos = this._acc = this._cnt = this._outN = 0;
  }

  async start() {
    const c = getAudioCtx();
    if (!c) return false;
    if (c.state !== "running") c.resume().catch(() => {});
    this._ratio = c.sampleRate / this.rate;
    const src = c.createMediaStreamSource(this.stream);
    // Nodes only run when they lead to the destination; a zero-gain node keeps
    // the mic from ever being played out of the phone's own speaker.
    const mute = c.createGain();
    mute.gain.value = 0;
    mute.connect(c.destination);
    this._nodes.push(src, mute);

    let node = null;
    if (c.audioWorklet && typeof AudioWorkletNode !== "undefined") {
      try {
        if (!workletLoaded.has(c)) {
          if (!workletUrl) {
            workletUrl = URL.createObjectURL(
              new Blob([WORKLET_SRC], { type: "application/javascript" }),
            );
          }
          await c.audioWorklet.addModule(workletUrl);
          workletLoaded.add(c);
        }
        node = new AudioWorkletNode(c, "speakapp-tap", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          channelCountMode: "explicit",
        });
        node.port.onmessage = (e) => this._chunk(e.data);
      } catch (e) {
        console.warn("AudioWorklet unavailable, using ScriptProcessor:", e.message);
        node = null;
      }
    }
    if (!node) {
      node = c.createScriptProcessor(1024, 1, 1);
      node.onaudioprocess = (e) => this._chunk(e.inputBuffer.getChannelData(0));
    }
    if (this._closed) return false;
    src.connect(node);
    node.connect(mute);
    this._nodes.push(node);
    return true;
  }

  _chunk(f32) {
    if (this._closed) return;
    this.frames++;
    let sum = 0;
    let peak = 0;
    for (let i = 0; i < f32.length; i++) {
      const v = f32[i];
      sum += v * v;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
    }
    const rms = Math.sqrt(sum / f32.length);
    // Meter: fast attack, slower release, scaled so normal speech fills the bar.
    const target = Math.min(1, rms * 6);
    this.level = target > this.level ? target : this.level * 0.85 + target * 0.15;

    const c = getAudioCtx();
    const ms = (f32.length / (c ? c.sampleRate : 48000)) * 1000;
    if (peak === 0) this.zeroMs += ms;
    else {
      this.zeroMs = 0;
      this.sawSignal = true;
    }

    if (!this.sending || !this.onFrame) {
      this._outN = 0;
      return;
    }
    // Downsample to the relay rate by averaging each window of input samples.
    for (let i = 0; i < f32.length; i++) {
      this._acc += f32[i];
      this._cnt++;
      this._pos += 1;
      if (this._pos >= this._ratio) {
        let s = this._acc / this._cnt;
        this._acc = 0;
        this._cnt = 0;
        this._pos -= this._ratio;
        if (s > 1) s = 1;
        else if (s < -1) s = -1;
        this._out[this._outN++] = s < 0 ? s * 0x8000 : s * 0x7fff;
        if (this._outN >= this._frameN) {
          this.onFrame(this._out.buffer.slice(0, this._frameN * 2), this.rate);
          this._outN = 0;
        }
      }
    }
  }

  stop() {
    this._closed = true;
    this.sending = false;
    this._nodes.forEach((n) => {
      try { n.disconnect(); } catch {}
      if (n.port) n.port.onmessage = null;
      if ("onaudioprocess" in n) n.onaudioprocess = null;
    });
    this._nodes = [];
    this.level = 0;
  }
}

/* ─── Relay playback (host) ─── */
const STALE_MS = 700; // a frame this much later than the best one seen is old news

export class RelayPlayer {
  constructor() {
    this.level = 0;
    this.lastFrameAt = 0;
    this.muted = false;
    this.dropped = 0; // frames thrown away (old, or queue too long)
    this._next = 0;
    this._gain = null;
    this._lastArrival = 0;
    this._gapMax = 0; // recent largest pause between arriving frames, ms
    this._minLag = null; // smallest (arrival time − server send time) seen
  }

  _ensure() {
    const c = getAudioCtx();
    if (!c) return null;
    if (c.state !== "running") c.resume().catch(() => {});
    if (!this._gain) {
      this._gain = c.createGain();
      this._gain.gain.value = this.muted ? 0 : 1;
      this._gain.connect(c.destination);
    }
    return c;
  }

  setMuted(m) {
    this.muted = !!m;
    if (this._gain) this._gain.gain.value = this.muted ? 0 : 1;
  }

  /** @param {{data: ArrayBuffer, rate?: number, t?: number}} frame
   *         `t` is the server's clock when it passed the frame on. */
  feed(frame) {
    const c = this._ensure();
    if (!c || !frame || !frame.data) return;

    // Old audio (replayed after a reconnect, or stuck behind a slow link) is
    // dropped: playing it would put the host seconds behind the speaker. The
    // two clocks differ, so "old" is measured against the best frame so far;
    // the baseline drifts up slowly so a link that simply got slower recovers.
    if (typeof frame.t === "number") {
      const lag = Date.now() - frame.t;
      if (this._minLag === null || lag < this._minLag) this._minLag = lag;
      else this._minLag += 1;
      if (lag - this._minLag > STALE_MS) {
        this.dropped++;
        return;
      }
    }

    let buf = frame.data;
    if (buf.buffer instanceof ArrayBuffer) {
      buf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    }
    const n = Math.floor(buf.byteLength / 2);
    if (!n) return;
    const i16 = new Int16Array(buf, 0, n);
    const rate = frame.rate || RELAY_RATE;
    const ab = c.createBuffer(1, n, rate);
    const ch = ab.getChannelData(0);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = i16[i] / 0x8000;
      ch[i] = v;
      sum += v * v;
    }
    const target = Math.min(1, Math.sqrt(sum / n) * 6);
    this.level = target > this.level ? target : this.level * 0.6 + target * 0.4;

    // How unevenly are frames arriving? On a steady link they come every
    // 40 ms; on a poor one they come in bursts with pauses in between.
    const nowMs = performance.now();
    const gap = this._lastArrival ? nowMs - this._lastArrival : 0;
    this._lastArrival = nowMs;
    this._gapMax = Math.max(gap, this._gapMax * 0.985);
    this.lastFrameAt = nowMs;

    // Cushion: enough queued audio to cover the pauses seen recently
    // (80 ms on a steady link, up to 1 s on a bursty one).
    const cushion = Math.min(1, Math.max(0.08, (this._gapMax / 1000) * 1.15));
    const cap = Math.min(2.6, Math.max(0.45, cushion * 2 + 0.3));
    const now = c.currentTime;
    // Underrun (start, or a network gap): rebuild the cushion.
    if (this._next < now + 0.01) this._next = now + cushion;
    // Too far behind real time: drop frames until the queue drains.
    if (this._next - now > cap) {
      this.dropped++;
      return;
    }
    const src = c.createBufferSource();
    src.buffer = ab;
    src.connect(this._gain);
    src.start(this._next);
    this._next += ab.duration;
  }

  /** True while frames are arriving (allowing for the pauses of a bursty link). */
  get active() {
    return this.activeWithin(Math.max(600, this._gapMax * 1.5));
  }

  /** True if a frame arrived within the last `ms` milliseconds. */
  activeWithin(ms) {
    return this.lastFrameAt > 0 && performance.now() - this.lastFrameAt < ms;
  }

  reset() {
    this._next = 0;
    this.level = 0;
    this.lastFrameAt = 0;
    this._lastArrival = 0;
    this._gapMax = 0;
    this._minLag = null;
  }

  stop() {
    this.reset();
    if (this._gain) {
      try { this._gain.disconnect(); } catch {}
      this._gain = null;
    }
  }
}

/* ─── Real level of an incoming (WebRTC) stream, for the host meter ─── */
export function watchStreamLevel(stream) {
  const c = getAudioCtx();
  const state = { level: 0, stop() {} };
  if (!c || !stream) return state;
  try {
    if (c.state !== "running") c.resume().catch(() => {});
    const src = c.createMediaStreamSource(stream);
    const an = c.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    const data = new Float32Array(an.fftSize);
    const id = setInterval(() => {
      an.getFloatTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const target = Math.min(1, Math.sqrt(sum / data.length) * 6);
      state.level = target > state.level ? target : state.level * 0.7 + target * 0.3;
    }, 60);
    state.stop = () => {
      clearInterval(id);
      try { src.disconnect(); } catch {}
      state.level = 0;
    };
  } catch (e) {
    console.warn("Level monitor unavailable:", e.message);
  }
  return state;
}
