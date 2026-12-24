import React, { useState, useEffect, useRef, useCallback } from "react";
import { Mic, Send, Hand, Square, X, LogOut } from "lucide-react";
import { getSocket, onConnState } from "../config/socket";
import { getIceConfig, optimizeSDP } from "../config/webrtc";
import {
  MicTap,
  RELAY_RATE_LOW,
  unlockAudio,
  installAutoUnlock,
  keepAwake,
  setMicSession,
} from "../config/audioRelay";
import {
  Btn,
  Card,
  LinkedInIcon,
  Dot,
  ConnPill,
  HoldToConfirm,
} from "../components/ui";
import TranscriptPanel from "../components/TranscriptPanel";
import LevelMeter from "../components/LevelMeter";

/* ─────────────────────────────────────────────────────────────
   Phone-frame shell (attendee view lives inside)
   ───────────────────────────────────────────────────────────── */
function PhoneShell({ children, tone = "paper" }) {
  const bgMap = {
    paper: "var(--paper)",
    soft: "var(--soft)",
    live: "var(--live)",
    ink: "var(--ink)",
  };
  return (
    <div
      className="min-h-screen w-full flex items-start md:items-center justify-center px-4 py-6"
      style={{ background: "var(--soft)" }}
    >
      <div
        className="w-full max-w-[420px] rounded-[28px] overflow-hidden border shadow-sm flex flex-col"
        style={{
          background: bgMap[tone],
          borderColor: "var(--line)",
          minHeight: "min(92vh, 820px)",
          color:
            tone === "live"
              ? "#062a17"
              : tone === "ink"
                ? "#fff"
                : "var(--ink)",
        }}
      >
        {children}
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────────────────────
   Microphone helpers
   ───────────────────────────────────────────────────────────── */
// Phones cannot run speech recognition and a live microphone stream together:
// on iPhone/iPad recognition takes the mic away from the call, and on Android
// the recogniser hears nothing and beeps into the call each time it restarts.
// The voice always comes first, so recognition on the guest's own device is
// only used on desktop browsers, where both work at once.
const IS_MOBILE =
  /Android|iPad|iPhone|iPod/i.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) ||
  !!navigator.userAgentData?.mobile ||
  // Tablets and phones that ask for the "desktop site" hide what they are;
  // a touch-first device with no mouse is still a phone or tablet.
  (navigator.maxTouchPoints > 0 &&
    !!window.matchMedia?.("(pointer: coarse)").matches &&
    !window.matchMedia?.("(any-pointer: fine)").matches);

const MIC_CONSTRAINTS = {
  audio: {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: { ideal: 1 },
  },
};

// Why this page cannot use a microphone at all, or null when it can:
//   "insecure"     not an https page (browsers only allow the mic on https/localhost)
//   "unsupported"  https, but this browser has no microphone support — typically
//                  the browser built into another app (Instagram, LinkedIn, …)
const micBlocker = () =>
  !window.isSecureContext
    ? "insecure"
    : navigator.mediaDevices?.getUserMedia
      ? null
      : "unsupported";

function micErrorKind(err) {
  const n = err?.name || "";
  if (n === "NotAllowedError" || n === "PermissionDeniedError" || n === "SecurityError")
    return "denied";
  if (n === "NotFoundError" || n === "DevicesNotFoundError" || n === "OverconstrainedError")
    return "nomic";
  return "error";
}

const MIC_PROBLEM_TEXT = {
  insecure:
    "This page is not on a secure (https) link, so your browser will not allow the microphone. Ask the host for the https link and join again.",
  unsupported:
    "This browser cannot use the microphone. If you opened the link inside another app, open it in Safari or Chrome instead and join again.",
  denied:
    "Microphone access is blocked. Allow the microphone for this site in your browser (tap the lock or “aA” icon next to the address), then try again.",
  nomic: "No microphone was found on this device.",
  error:
    "The microphone could not be started. Close other apps that use the mic (calls, voice recorders), then try again.",
  silent:
    "Your microphone is on but sending silence. End any phone call and close other apps using the mic, then try again.",
};

function MicWarning({ kind, onRetry }) {
  return (
    <div
      className="rounded-[12px] border px-3.5 py-3 mb-4 text-[13px] text-left"
      style={{ background: "#fef3c7", color: "#92400e", borderColor: "#fde68a" }}
      role="alert"
      data-testid="mic-warning"
    >
      <p className="font-semibold mb-1">Your microphone is not available</p>
      <p>{MIC_PROBLEM_TEXT[kind] || MIC_PROBLEM_TEXT.error}</p>
      {onRetry && kind === "denied" && (
        <button onClick={onRetry} className="mt-2 font-semibold underline">
          Check again
        </button>
      )}
    </div>
  );
}

export default function Attendee({ room, user, onExit }) {
  const [q, setQ] = useState("");
  const [fuStatus, setFuStatus] = useState(null);
  const [transcript, setTranscript] = useState([]);
  const [canRejoin, setCanRejoin] = useState(false);
  const [handoffCountdown, setHandoffCountdown] = useState(null);
  const [connState, setConnState] = useState("connected");
  const [hostGone, setHostGone] = useState(false);
  // How the voice currently reaches the host: 'webrtc' (direct) | 'relay' (via server) | null
  const [audioMode, setAudioMode] = useState(null);
  // 'idle' | 'starting' | 'live' | 'insecure' | 'denied' | 'nomic' | 'error' | 'silent'
  const [micState, setMicState] = useState("idle");
  // Result of the permission check made when the guest raises their hand
  const [micWarn, setMicWarn] = useState(micBlocker());
  // The browser is holding audio back until the guest taps the screen
  const [needTap, setNeedTap] = useState(false);
  // Is relayed audio really getting through? 'ok' | 'stalled' | 'host-away'
  const [relayFlow, setRelayFlow] = useState("ok");
  // One-line explanation after a turn or queue place was lost to a connection drop
  const [notice, setNotice] = useState(null);
  const pc = useRef(null);
  const stream = useRef(null);
  const tap = useRef(null);
  const recognition = useRef(null);
  const iceCandidateBuffer = useRef([]);
  const remoteDescSet = useRef(false);
  const wantLive = useRef(false);
  const gen = useRef(0); // each start/stop gets a number; a newer one cancels older work
  // Relay progress, from the server's acknowledgements
  const lastAck = useRef(-1); // highest frame number the server has confirmed
  const ackSeen = useRef(false);
  const ackAt = useRef(0);
  const hostOnline = useRef(true);
  const holding = useRef(false); // sending is paused while the link catches up
  const lowRate = useRef(false); // this turn dropped to the low data rate
  const inQueueRef = useRef(false);
  const relayTimer = useRef(null);
  const watchdog = useRef(null);
  const retryTimer = useRef(null);
  const seq = useRef(0);
  const srBlocked = useRef(false);
  const reacquired = useRef(false);
  const peerRetries = useRef(0);
  const s = useRef(getSocket());
  // Latest room id / user name for callbacks that must not change identity
  const roomId = room.id;
  const userRef = useRef(user);
  userRef.current = user;

  // Track connection state for ConnPill
  useEffect(() => onConnState(setConnState), []);
  // Audio can only start after a tap; make sure the first tap anywhere counts.
  useEffect(() => installAutoUnlock(), []);

  const report = useCallback(
    (status) => s.current.emit("speaker_audio_status", { roomId, status }),
    [roomId],
  );

  /* ─── Speaker-side speech recognition (captions from the guest's own mic) ─── */
  const stopSR = useCallback(() => {
    if (recognition.current) {
      const r = recognition.current;
      recognition.current = null;
      try {
        r.stop();
      } catch {}
      s.current.emit("sr_active", { roomId, active: false });
    }
  }, [roomId]);

  const startSR = useCallback(() => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR || IS_MOBILE || srBlocked.current) return;
    if (recognition.current) return;

    let errorRetries = 0;
    let announced = false;
    let idleEnds = 0; // recogniser sessions that ended without producing text
    const MAX_RETRIES = 8;
    const giveUp = () => {
      if (recognition.current === recog) recognition.current = null;
      s.current.emit("sr_active", { roomId, active: false });
    };

    const recog = new SR();
    recog.continuous = true;
    recog.interimResults = false;
    recog.lang = "en-US";
    recog.maxAlternatives = 1;

    recog.onresult = (event) => {
      errorRetries = 0; // reset on success
      idleEnds = 0;
      // Only claim "the guest is transcribing" once it has actually produced
      // text, so a recognizer that hears nothing never blocks host captions.
      if (!announced) {
        announced = true;
        s.current.emit("sr_active", { roomId, active: true });
      }
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) {
          const text = event.results[i][0].transcript.trim();
          if (text)
            s.current.emit("transcript_send", {
              roomId,
              speaker: userRef.current?.name || "Speaker",
              text,
            });
        }
      }
    };

    recog.onerror = (e) => {
      if (["no-speech", "audio-capture", "network"].includes(e.error)) {
        errorRetries++;
        if (errorRetries > MAX_RETRIES) {
          console.warn("Guest SR max retries reached");
          if (recognition.current === recog) recognition.current = null;
          s.current.emit("sr_active", { roomId, active: false });
          return;
        }
        setTimeout(
          () => {
            try {
              if (recognition.current === recog) recog.start();
            } catch {}
          },
          500 + errorRetries * 200,
        );
      }
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        if (recognition.current === recog) recognition.current = null;
        s.current.emit("sr_active", { roomId, active: false });
      }
    };

    recog.onend = () => {
      if (recognition.current !== recog) return;
      // A recogniser that keeps ending without ever hearing anything is not
      // working here: stop instead of restarting forever.
      if (++idleEnds > 20) {
        console.warn("Guest SR keeps ending without results, stopping");
        giveUp();
        return;
      }
      try {
        recog.start();
      } catch {}
    };

    try {
      recog.start();
      recognition.current = recog;
    } catch (err) {
      console.error("SR start failed:", err);
    }
  }, [roomId]);

  const myId = s.current?.id;
  const inQueue = room.queue?.some((x) => x.id === myId);
  const qPos = (room.queue?.findIndex((x) => x.id === myId) ?? -1) + 1;
  const speaking = room.currentSpeaker?.id === myId;

  /* ─── Voice path 2: relay through the server (always works) ─── */
  const startRelay = useCallback(() => {
    if (!wantLive.current || !tap.current || tap.current.sending) return;
    tap.current.sending = true;
    ackAt.current = performance.now();
    setRelayFlow("ok");
    setAudioMode("relay");
    report("relay");
    console.log("🔁 Voice is being relayed through the server");
  }, [report]);

  const stopRelay = useCallback(() => {
    if (tap.current) tap.current.sending = false;
  }, []);

  /* ─── Voice path 1: direct WebRTC link to the host ─── */
  const connectPeer = useCallback(async () => {
    const ms = stream.current;
    if (!ms || !wantLive.current) return;
    iceCandidateBuffer.current = [];
    remoteDescSet.current = false;
    if (pc.current) {
      try {
        pc.current.close();
      } catch {}
      pc.current = null;
    }

    const cfg = await getIceConfig(roomId);
    if (!wantLive.current || stream.current !== ms) return;
    const c = new RTCPeerConnection(cfg);
    pc.current = c;
    ms.getAudioTracks().forEach((t) => c.addTrack(t, ms));

    c.onicecandidate = (e) => {
      if (e.candidate)
        s.current.emit("webrtc_ice", { roomId, candidate: e.candidate, to: null });
    };

    // If the direct link drops or never forms, keep the voice flowing via the
    // relay and try a fresh direct link a couple of times in the background.
    const retryLater = () => {
      if (peerRetries.current >= 2) return;
      peerRetries.current++;
      clearTimeout(retryTimer.current);
      retryTimer.current = setTimeout(() => {
        if (pc.current === c && wantLive.current) connectPeer().catch(() => {});
      }, 6000);
    };

    // connectionState covers the whole link (network path AND encryption
    // handshake). Only "connected" means the host is really receiving audio;
    // one side can look reachable while the other never finishes connecting.
    c.onconnectionstatechange = () => {
      if (pc.current !== c) return;
      const state = c.connectionState;
      console.log(`🔗 Direct link: ${state}`);
      if (state === "connected") {
        peerRetries.current = 0;
        clearTimeout(retryTimer.current);
        stopRelay();
        setAudioMode("webrtc");
        report("direct");
      } else if (state === "failed") {
        startRelay();
        retryLater();
      } else if (state === "disconnected") {
        // The host hears nothing while the link is down: relay at once. If the
        // link recovers by itself, "connected" above switches back.
        startRelay();
        setTimeout(() => {
          if (pc.current === c && c.connectionState !== "connected") retryLater();
        }, 1500);
      }
    };

    const offer = await c.createOffer();
    if (pc.current !== c) return;
    const desc = { type: offer.type, sdp: optimizeSDP(offer.sdp) };
    await c.setLocalDescription(desc);
    if (pc.current !== c) return;
    s.current.emit("webrtc_offer", { roomId, offer: desc });
  }, [roomId, report, startRelay, stopRelay]);

  const stopRTC = useCallback(() => {
    wantLive.current = false;
    gen.current++; // cancels a start that is still waiting for the microphone
    clearTimeout(relayTimer.current);
    clearTimeout(retryTimer.current);
    clearInterval(watchdog.current);
    relayTimer.current = retryTimer.current = watchdog.current = null;
    stopSR();
    if (tap.current) {
      tap.current.stop();
      tap.current = null;
    }
    if (stream.current) {
      stream.current.getTracks().forEach((t) => t.stop());
      stream.current = null;
    }
    if (pc.current) {
      try {
        pc.current.close();
      } catch {}
      pc.current = null;
    }
    peerRetries.current = 0;
    reacquired.current = false;
    holding.current = false;
    setMicSession(false);
    setAudioMode(null);
    setMicState("idle");
    setNeedTap(false);
    setRelayFlow("ok");
  }, [stopSR]);

  const startRTC = useCallback(async () => {
    // A newer start (a second grant, a retry) or a stop cancels this one at
    // its next step, so two starts can never fight over the microphone.
    const my = ++gen.current;
    const live = () => gen.current === my && wantLive.current;
    const startedAt = performance.now();
    wantLive.current = true;
    setMicState("starting");
    report("starting");
    try {
      const blocker = micBlocker();
      if (blocker) {
        setMicState(blocker);
        report(blocker);
        return;
      }

      // 1. Microphone
      const wasRelaying = !!tap.current?.sending;
      const old = stream.current;
      if (old) old.getTracks().forEach((t) => t.stop());
      setMicSession(true);
      const ms = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
      if (!live()) {
        ms.getTracks().forEach((t) => t.stop());
        return;
      }
      stream.current = ms;
      setMicWarn(null);

      // 2. Tap the mic: real level for the on-screen meter + frames for the relay
      if (tap.current) tap.current.stop();
      const t = new MicTap(ms, {
        onFrame: (pcm, rate) => {
          const sk = s.current;
          if (!sk.connected) return; // never queue audio while offline
          // Live audio must not pile up. If the server has not confirmed the
          // last second of frames, the connection cannot keep up: stop
          // sending until it catches up, and use half the data from now on.
          let probe = false;
          if (ackSeen.current) {
            const backlog = seq.current - 1 - lastAck.current;
            if (backlog > (holding.current ? 10 : 25)) {
              if (!holding.current) {
                holding.current = true;
                if (!lowRate.current) {
                  lowRate.current = true;
                  t.setRate(RELAY_RATE_LOW);
                }
              }
              // Nothing confirmed for a while: send one frame to ask again.
              if (performance.now() - ackAt.current < 1500) return;
              ackAt.current = performance.now();
              probe = true;
            } else {
              holding.current = false;
            }
          }
          sk.emit("audio_frame", {
            roomId,
            seq: seq.current++,
            rate,
            data: pcm,
            ...(probe ? { ack: true } : null),
          });
        },
      });
      if (lowRate.current) t.setRate(RELAY_RATE_LOW);
      tap.current = t;
      t.start().catch((e) => console.warn("Mic tap failed:", e.message));
      setMicState("live");
      // Restarting a microphone that was on the relay: keep relaying at once.
      if (wasRelaying && pc.current?.connectionState !== "connected") {
        t.sending = true;
        ackAt.current = performance.now();
        report("relay");
      }

      // 3. Direct link first; relay if it is not up by the time the 3-second
      //    countdown ends, so the first words are not lost.
      clearTimeout(relayTimer.current);
      relayTimer.current = setTimeout(() => {
        if (live() && pc.current?.connectionState !== "connected") startRelay();
      }, Math.max(300, 2500 - (performance.now() - startedAt)));
      try {
        await connectPeer();
      } catch (e) {
        console.warn("Direct link failed, relaying instead:", e.message);
        if (live()) startRelay();
      }
      if (!live()) return;

      // 4. Captions from this phone, where the browser can do both at once
      startSR();

      // 5. Watchdog: the host must never get silence without anyone knowing.
      clearInterval(watchdog.current);
      let lastFrames = -1;
      let stalled = 0;
      let flow = "ok";
      watchdog.current = setInterval(() => {
        if (!live() || tap.current !== t) return;
        // (a) The audio engine is not running (the browser wants a tap first,
        //     or the phone was locked): the meter and the relay depend on it.
        stalled = t.frames === lastFrames ? stalled + 1 : 0;
        lastFrames = t.frames;
        if (stalled >= 2) unlockAudio();
        setNeedTap(stalled >= 2);

        // (b) Relayed audio: say "the host can hear you" only while the server
        //     keeps confirming frames and the host is connected. (No
        //     confirmation at all also means the audio is not getting through.)
        if (t.sending) {
          const quiet = performance.now() - ackAt.current > 2500;
          const now = !hostOnline.current
            ? "host-away"
            : stalled >= 2 || quiet
              ? "stalled"
              : "ok";
          if (now !== flow) {
            if (now === "stalled") report("stalled");
            else if (flow === "stalled") report("relay");
            flow = now;
            setRelayFlow(now);
          }
        } else if (flow !== "ok") {
          flow = "ok";
          setRelayFlow("ok");
        }

        // (c) The microphone itself went away or delivers nothing at all.
        const track = ms.getAudioTracks()[0];
        const dead = !track || track.readyState !== "live";
        const silent = !!track?.muted || (!t.sawSignal && t.zeroMs > 4000);
        if (!dead && !silent) {
          setMicState((m) => {
            if (m === "silent") report("mic-ok");
            return m === "silent" ? "live" : m;
          });
          return;
        }
        // Speech recognition is the usual thief of the mic: turn it off for good.
        if (recognition.current) {
          srBlocked.current = true;
          stopSR();
        }
        if (reacquired.current) {
          setMicState("silent");
          report("mic-silent");
          return;
        }
        // Take the microphone again, once, with a full restart of the call.
        reacquired.current = true;
        clearInterval(watchdog.current);
        startRTCRef.current?.();
      }, 1000);
    } catch (err) {
      if (gen.current !== my) return; // a newer start owns the screen now
      console.error("Microphone/WebRTC error:", err);
      const kind = micErrorKind(err);
      setMicState(kind);
      setMicWarn(kind === "error" ? null : kind);
      report(kind === "denied" ? "mic-denied" : kind === "nomic" ? "no-mic" : "mic-error");
    }
  }, [roomId, report, connectPeer, startRelay, startSR, stopSR]);

  const startRTCRef = useRef(null);
  startRTCRef.current = startRTC;

  /** "Raise hand" tap: unlock audio and get the mic permission prompt out of
   *  the way now, while the guest is looking at the screen. */
  const primeMic = useCallback(async () => {
    unlockAudio();
    const blocker = micBlocker();
    if (blocker) {
      setMicWarn(blocker);
      return;
    }
    try {
      const ms = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
      ms.getTracks().forEach((t) => t.stop());
      setMicWarn(null);
    } catch (err) {
      const kind = micErrorKind(err);
      setMicWarn(kind === "error" ? null : kind);
    }
  }, []);

  /* ─── socket wiring ─── */
  useEffect(() => {
    const sk = s.current;
    let isSpeaking = false;
    let countdownT = null;

    const on = (ev, fn) => {
      sk.on(ev, fn);
      return [ev, fn];
    };
    const subs = [
      on("floor_granted", () => {
        isSpeaking = true;
        setCanRejoin(false);
        // "Going live" 3-sec countdown (prototype handoff)
        setHandoffCountdown(3);
        if (countdownT) clearInterval(countdownT);
        countdownT = setInterval(() => {
          setHandoffCountdown((c) => {
            if (c === null) return null;
            if (c <= 1) {
              clearInterval(countdownT);
              countdownT = null;
              return null;
            }
            return c - 1;
          });
        }, 1000);
        // Start the mic immediately — capture and connection are set up during
        // the countdown so there is no dead air when it hits zero
        seq.current = 0;
        lastAck.current = -1;
        ackSeen.current = false;
        hostOnline.current = true;
        holding.current = false;
        lowRate.current = false;
        srBlocked.current = false;
        reacquired.current = false;
        peerRetries.current = 0;
        setNotice(null);
        startRTCRef.current?.();
      }),
      on("followup_approved", () => setFuStatus("approved")),
      on("followup_declined", () => {
        isSpeaking = false;
        setFuStatus("declined");
        stopRTC();
        setTimeout(() => setFuStatus(null), 3000);
      }),
      on("speech_ended", () => {
        setFuStatus(null);
        setHandoffCountdown(null);
        if (!isSpeaking) stopRTC();
      }),
      on("speech_done_can_rejoin", () => {
        isSpeaking = false;
        setCanRejoin(true);
        setHandoffCountdown(null);
        stopRTC();
      }),
      on("removed_from_speaking", () => {
        isSpeaking = false;
        setFuStatus(null);
        setCanRejoin(false);
        setHandoffCountdown(null);
        stopRTC();
      }),
      on("host_disconnected", () => setHostGone(true)),
      on("host_reconnected", () => {
        setHostGone(false);
        // The host has a new connection: the old direct link is dead, so make
        // a new one. The relay carries the voice in the meantime.
        if (wantLive.current && stream.current) {
          startRelay();
          peerRetries.current = 0;
          connectPeer().catch(() => {});
        }
      }),
      on("transcript_update", (e) => setTranscript((p) => [...p.slice(-29), e])),
      on("webrtc_answer", async ({ answer }) => {
        try {
          const c = pc.current;
          if (c && c.signalingState === "have-local-offer") {
            await c.setRemoteDescription(answer);
            if (pc.current !== c) return;
            remoteDescSet.current = true;
            // Flush buffered ICE candidates
            while (iceCandidateBuffer.current.length > 0) {
              const cand = iceCandidateBuffer.current.shift();
              try {
                await c.addIceCandidate(cand);
              } catch {}
            }
          }
        } catch (err) {
          console.error("WebRTC answer error:", err);
        }
      }),
      on("webrtc_ice", async ({ candidate }) => {
        try {
          if (!candidate) return;
          if (!remoteDescSet.current) {
            // Buffer until remote description is set
            iceCandidateBuffer.current.push(candidate);
            return;
          }
          if (pc.current && pc.current.signalingState !== "closed")
            await pc.current.addIceCandidate(candidate);
        } catch (err) {
          console.warn("ICE candidate error:", err.message);
        }
      }),
      // The server confirms relayed frames (and says whether the host is connected)
      on("audio_ack", ({ seq: n, host } = {}) => {
        if (typeof n !== "number" || n >= seq.current) return; // from an earlier turn
        if (n > lastAck.current) lastAck.current = n;
        ackSeen.current = true;
        ackAt.current = performance.now();
        hostOnline.current = host !== false;
      }),
      // The host stopped receiving the direct link: relay now, then rebuild it.
      on("need_relay", () => {
        if (!wantLive.current || !tap.current) return;
        startRelay();
        if (peerRetries.current >= 2) return;
        peerRetries.current++;
        clearTimeout(retryTimer.current);
        retryTimer.current = setTimeout(() => {
          if (wantLive.current) connectPeer().catch(() => {});
        }, 3000);
      }),
      // A dropped connection ends this guest's turn and queue place on the
      // server, so the microphone must go off here too.
      on("disconnect", () => {
        if (wantLive.current) {
          isSpeaking = false;
          setHandoffCountdown(null);
          stopRTC();
          setNotice("Your connection dropped, so your turn ended. Raise your hand to speak again.");
        } else if (inQueueRef.current) {
          setNotice("Your connection dropped and you lost your place in the queue. Raise your hand again.");
        }
      }),
      // Handle socket reconnection — re-join room
      on("connect", () => {
        if (roomId) {
          sk.emit("join_room_attendee", { roomId, user: userRef.current });
        }
      }),
    ];

    return () => {
      // Remove only OUR handlers; other parts of the app listen to the same events.
      subs.forEach(([ev, fn]) => sk.off(ev, fn));
      if (countdownT) clearInterval(countdownT);
      stopRTC();
    };
  }, [stopRTC, startRelay, connectPeer, roomId]);

  // Whatever the reason this guest stopped being the speaker, the mic goes off.
  const wasSpeaking = useRef(false);
  useEffect(() => {
    if (wasSpeaking.current && !speaking && wantLive.current) stopRTC();
    wasSpeaking.current = speaking;
  }, [speaking, stopRTC]);

  // A locked phone stops sending the microphone: keep the screen on while
  // waiting in the queue and while speaking.
  inQueueRef.current = !!inQueue;
  useEffect(() => {
    if (!inQueue && !speaking) return;
    return keepAwake();
  }, [inQueue, speaking]);

  const reactions = ["🔥", "❤️", "👍", "👏", "🎉", "💡"];
  const micProblem = ["insecure", "unsupported", "denied", "nomic", "error", "silent"].includes(micState);
  // Voice is not reaching the host right now, although the microphone works
  const hostAway = audioMode !== "webrtc" && (hostGone || relayFlow === "host-away");
  const relayStalled = audioMode === "relay" && relayFlow === "stalled";

  /* ═════════════════════════════════════════════════════════════
     STATE: Handoff countdown — 3-2-1 "you're going live"
     ═════════════════════════════════════════════════════════════ */
  if (speaking && handoffCountdown !== null) {
    return (
      <PhoneShell tone="ink">
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center">
          <p
            className="uppercase tracking-[0.25em] text-xs font-semibold mb-6"
            style={{ color: "rgba(255,255,255,0.6)" }}
          >
            You're going live
          </p>
          <div
            className="text-[180px] leading-none font-extrabold"
            style={{
              fontFamily: "var(--font-display)",
              color: "var(--live)",
              textShadow:
                "0 8px 60px color-mix(in oklab, var(--live) 50%, transparent)",
            }}
          >
            {handoffCountdown}
          </div>
          <p
            className="mt-6 text-sm"
            style={{ color: "rgba(255,255,255,0.55)" }}
          >
            Take a breath. Speak clearly.
          </p>
        </div>
      </PhoneShell>
    );
  }

  /* ═════════════════════════════════════════════════════════════
     STATE: Speaking
     ═════════════════════════════════════════════════════════════ */
  if (speaking) {
    return (
      <PhoneShell tone="live">
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center">
          <div
            className="w-28 h-28 rounded-full flex items-center justify-center mb-5 live-ring"
            style={{
              background: "#fff",
              boxShadow: "0 12px 40px rgba(0,0,0,0.15)",
            }}
          >
            <Mic size={50} style={{ color: "var(--live)" }} />
          </div>
          <h2
            className="text-3xl font-extrabold mb-2"
            style={{ fontFamily: "var(--font-display)", color: "#062a17" }}
          >
            {micProblem
              ? "You can't be heard yet"
              : hostAway || relayStalled
                ? "You can't be heard right now"
                : "You're live"}
          </h2>
          <p
            className="mb-5 text-sm"
            style={{ color: "#062a17", opacity: 0.75 }}
            data-testid="mic-status"
          >
            {micProblem
              ? "Your turn has started, but your microphone is not working."
              : micState === "starting"
                ? "Turning on your microphone… If your phone asks, tap Allow."
                : hostAway
                  ? "The host's connection dropped. Waiting for them to come back…"
                  : relayStalled
                    ? needTap
                      ? "Your microphone is paused. Tap the screen to turn it back on."
                      : "Your connection is weak. Reconnecting your voice…"
                    : audioMode === "webrtc"
                      ? "The host can hear you (direct connection)"
                      : audioMode === "relay"
                        ? "The host can hear you (relayed connection)"
                        : "Connecting your voice to the host…"}
          </p>

          {micProblem ? (
            <div
              className="rounded-xl px-4 py-3 mb-5 text-sm text-left w-full max-w-[300px]"
              style={{
                background: "#fff",
                color: "#7f1d1d",
                border: "1px solid rgba(239,68,68,0.35)",
              }}
              role="alert"
            >
              <p className="mb-3">{MIC_PROBLEM_TEXT[micState]}</p>
              {!["insecure", "unsupported", "nomic"].includes(micState) && (
                <button
                  onClick={() => {
                    unlockAudio();
                    reacquired.current = false;
                    startRTC();
                  }}
                  className="w-full rounded-[10px] py-2.5 font-semibold flex items-center justify-center gap-2 active:scale-[0.98]"
                  style={{ background: "#062a17", color: "#fff" }}
                >
                  <Mic size={16} /> Turn on microphone
                </button>
              )}
            </div>
          ) : (
            <div className="w-full max-w-[220px] mb-2">
              <LevelMeter
                getLevel={() => tap.current?.level || 0}
                color="#062a17"
                bars={30}
                height={36}
              />
            </div>
          )}
          {!micProblem && (
            <p
              className="text-xs mb-5"
              style={{ color: "#062a17", opacity: 0.6 }}
            >
              {needTap && audioMode !== "webrtc"
                ? "Tap anywhere on the screen to activate your microphone"
                : "The bars move when your mic picks up your voice"}
            </p>
          )}

          {fuStatus === "pending" && (
            <div
              className="rounded-xl px-3 py-2 mb-4 text-sm"
              style={{
                background: "rgba(255,255,255,0.2)",
                border: "1px solid rgba(255,255,255,0.3)",
                color: "#062a17",
              }}
            >
              Waiting for host approval…
            </div>
          )}
          {fuStatus === "approved" && (
            <div
              className="rounded-xl px-3 py-2 mb-4 text-sm font-semibold"
              style={{
                background: "#fff",
                color: "#062a17",
              }}
            >
              ✓ You may continue
            </div>
          )}
          {fuStatus === "declined" && (
            <div
              className="rounded-xl px-3 py-2 mb-4 text-sm"
              style={{
                background: "rgba(239,68,68,0.18)",
                color: "#7f1d1d",
                border: "1px solid rgba(239,68,68,0.25)",
              }}
            >
              Follow-up declined
            </div>
          )}

          <div className="space-y-3 w-full max-w-[260px]">
            {fuStatus !== "pending" && (
              <button
                onClick={() => {
                  s.current.emit("signal_followup", room.id);
                  setFuStatus("pending");
                }}
                className="w-full rounded-[12px] py-3 font-semibold flex items-center justify-center gap-2 transition-all active:scale-[0.98]"
                style={{
                  background: "rgba(255,255,255,0.22)",
                  color: "#062a17",
                  border: "1px solid rgba(255,255,255,0.32)",
                }}
              >
                <Hand size={18} /> Request follow-up
              </button>
            )}
            <HoldToConfirm
              label="Hold to end turn"
              duration={1200}
              variant="ink"
              onConfirm={() => {
                s.current.emit("end_speech", room.id);
                stopRTC();
              }}
              className="w-full"
              sz="lg"
            >
              <Square size={18} /> Hold to end turn
            </HoldToConfirm>
          </div>
        </div>
      </PhoneShell>
    );
  }

  /* ═════════════════════════════════════════════════════════════
     STATE: Post-speech rejoin
     ═════════════════════════════════════════════════════════════ */
  if (canRejoin && !inQueue) {
    return (
      <PhoneShell>
        <div className="flex-1 flex flex-col items-center justify-center p-6">
          <Card
            className="w-full text-center animate-slide-up"
            style={{ background: "var(--paper)" }}
          >
            <div
              className="w-14 h-14 rounded-2xl flex items-center justify-center mx-auto mb-4"
              style={{
                background: "color-mix(in oklab, var(--accent) 14%, white)",
              }}
            >
              <Hand size={26} style={{ color: "var(--accent)" }} />
            </div>
            <h2
              className="text-xl font-extrabold mb-2"
              style={{ fontFamily: "var(--font-display)", color: "var(--ink)" }}
            >
              Your turn ended
            </h2>
            <p className="text-sm mb-6" style={{ color: "var(--muted)" }}>
              Would you like to ask a follow-up?
            </p>
            <div className="space-y-2.5">
              <Btn
                v="primary"
                sz="lg"
                onClick={() => {
                  s.current.emit("rejoin_queue", { roomId: room.id, user });
                  setCanRejoin(false);
                }}
                className="w-full"
              >
                <Hand size={18} /> Rejoin queue
              </Btn>
              <Btn
                v="outline"
                sz="lg"
                onClick={() => setCanRejoin(false)}
                className="w-full"
              >
                Stay as audience
              </Btn>
            </div>
          </Card>
        </div>
      </PhoneShell>
    );
  }

  /* ═════════════════════════════════════════════════════════════
     STATE: Main view (idle or in-queue)
     ═════════════════════════════════════════════════════════════ */
  return (
    <PhoneShell>
      {/* ── Phone header ── */}
      <header
        className="px-5 pt-5 pb-3 flex justify-between items-center border-b"
        style={{ borderColor: "var(--line)" }}
      >
        <div className="min-w-0">
          <h1
            className="font-extrabold text-base truncate"
            style={{ fontFamily: "var(--font-display)", color: "var(--ink)" }}
          >
            {room.name}
          </h1>
          <p
            className="text-xs flex items-center gap-1.5 mt-0.5"
            style={{ color: "var(--muted)" }}
          >
            {room.currentSpeaker ? (
              <>
                <Dot kind="live" pulse size={6} />
                <span className="truncate">
                  {room.currentSpeaker.name} speaking
                </span>
              </>
            ) : (
              "Waiting for speaker"
            )}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <ConnPill
            state={
              connState === "connected"
                ? "good"
                : connState === "reconnecting"
                  ? "reconnecting"
                  : "lost"
            }
          />
          <button
            onClick={() => {
              s.current.emit("leave_room", room.id);
              onExit();
            }}
            className="p-2 rounded-lg"
            style={{ color: "var(--muted)" }}
            title="Exit"
          >
            <LogOut size={16} />
          </button>
        </div>
      </header>

      {/* ── Host disconnected warning ── */}
      {hostGone && (
        <div
          className="px-5 py-2.5 text-center text-sm font-medium border-b"
          style={{
            background: "#fef3c7",
            color: "#92400e",
            borderColor: "#fde68a",
          }}
        >
          Host connection lost. Waiting for reconnection...
        </div>
      )}

      {/* ── Turn or queue place lost to a connection drop ── */}
      {notice && !inQueue && (
        <div
          className="px-5 py-2.5 text-center text-sm font-medium border-b"
          style={{ background: "#fef3c7", color: "#92400e", borderColor: "#fde68a" }}
          role="alert"
          data-testid="guest-notice"
        >
          {notice}
        </div>
      )}

      {/* ── Live caption ribbon ── */}
      {room.currentSpeaker && transcript.length > 0 && (
        <div
          className="px-5 py-2.5 border-b text-[13px] line-clamp-2"
          style={{
            background: "color-mix(in oklab, var(--accent) 8%, white)",
            borderColor: "var(--line)",
            color: "var(--ink)",
          }}
        >
          <span
            className="uppercase text-[10px] font-bold tracking-wider mr-2"
            style={{ color: "var(--accent)" }}
          >
            Live caption
          </span>
          {transcript[transcript.length - 1]?.text}
        </div>
      )}

      {/* ── Body ── */}
      <div className="flex-1 overflow-y-auto px-5 py-5">
        {inQueue ? (
          <>
            <div
              className="rounded-[14px] border p-6 text-center mb-4"
              style={{ background: "var(--paper)", borderColor: "var(--line)" }}
            >
              <p
                className="text-[11px] uppercase font-bold tracking-[0.15em] mb-2"
                style={{ color: "var(--muted)" }}
              >
                Your position
              </p>
              <div
                className="text-[84px] leading-none font-extrabold mb-1"
                style={{
                  fontFamily: "var(--font-display)",
                  color: "var(--accent)",
                }}
              >
                {qPos}
              </div>
              <p className="text-sm" style={{ color: "var(--muted)" }}>
                {qPos === 1
                  ? "You're next!"
                  : `${qPos - 1} ${qPos - 1 === 1 ? "person" : "people"} ahead`}
              </p>
              {room.queue && (
                <p className="text-xs mt-2" style={{ color: "var(--muted)" }}>
                  {room.queue.length} total in queue
                </p>
              )}
            </div>

            {micWarn && <MicWarning kind={micWarn} onRetry={primeMic} />}

            <div
              className="rounded-[14px] border p-4 mb-4"
              style={{ background: "var(--paper)", borderColor: "var(--line)" }}
            >
              <label
                className="text-[13px] font-medium mb-2 block"
                style={{ color: "var(--muted)" }}
              >
                Your question (optional)
              </label>
              <textarea
                value={q}
                onChange={(e) => setQ(e.target.value)}
                className="w-full rounded-[12px] p-3 text-sm outline-none resize-none"
                style={{
                  background: "var(--soft)",
                  border: "1px solid var(--line)",
                  color: "var(--ink)",
                }}
                rows={3}
                placeholder="What do you want to ask?"
              />
              <Btn
                v="primary"
                sz="md"
                onClick={() => {
                  if (q.trim()) {
                    s.current.emit("submit_question", {
                      roomId: room.id,
                      text: q,
                    });
                    setQ("");
                  }
                }}
                className="w-full mt-3"
              >
                <Send size={14} /> Submit question
              </Btn>
            </div>

            <div className="text-center mb-5">
              <button
                onClick={() => s.current.emit("leave_queue", room.id)}
                className="text-sm font-semibold"
                style={{ color: "#ef4444" }}
              >
                Leave queue
              </button>
            </div>

            <TranscriptPanel transcript={transcript} compact />
          </>
        ) : (
          <>
            <div
              className="rounded-[14px] border p-5 text-center mb-4"
              style={{ background: "var(--paper)", borderColor: "var(--line)" }}
            >
              <div
                className="w-14 h-14 rounded-2xl flex items-center justify-center mx-auto mb-3"
                style={{
                  background: "color-mix(in oklab, var(--accent) 14%, white)",
                }}
              >
                <span
                  className="text-xl font-bold"
                  style={{ color: "var(--accent)" }}
                >
                  {user.name?.charAt(0)?.toUpperCase() || "?"}
                </span>
              </div>
              <h3
                className="font-extrabold text-lg"
                style={{
                  fontFamily: "var(--font-display)",
                  color: "var(--ink)",
                }}
              >
                {user.name}
              </h3>
              {user.linkedin && (
                <a
                  href={
                    user.linkedin.startsWith("http")
                      ? user.linkedin
                      : `https://linkedin.com/in/${user.linkedin}`
                  }
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-center gap-1 text-sm mt-1.5"
                  style={{ color: "var(--accent)" }}
                >
                  <LinkedInIcon size={14} /> LinkedIn profile
                </a>
              )}
            </div>

            <Btn
              v="accent"
              sz="lg"
              onClick={() => {
                // Ask for the microphone now (needs this tap), then queue up.
                setNotice(null);
                primeMic();
                s.current.emit("join_queue", { roomId: room.id, user });
              }}
              className={`w-full py-4 text-base ${micWarn ? "mb-3" : "mb-6"}`}
            >
              <Mic size={20} /> Raise hand to speak
            </Btn>
            {micWarn && <MicWarning kind={micWarn} />}

            <div className="text-center mb-6">
              <p
                className="text-[11px] font-bold uppercase tracking-[0.15em] mb-3"
                style={{ color: "var(--muted)" }}
              >
                Reactions
              </p>
              <div className="flex justify-center gap-2 flex-wrap">
                {reactions.map((e) => (
                  <button
                    key={e}
                    onClick={() =>
                      s.current.emit("send_reaction", {
                        roomId: room.id,
                        emoji: e,
                      })
                    }
                    className="w-11 h-11 rounded-xl text-xl active:scale-90 transition border"
                    style={{
                      background: "var(--paper)",
                      borderColor: "var(--line)",
                    }}
                  >
                    {e}
                  </button>
                ))}
              </div>
            </div>

            <TranscriptPanel transcript={transcript} compact />
          </>
        )}
      </div>
    </PhoneShell>
  );
}
