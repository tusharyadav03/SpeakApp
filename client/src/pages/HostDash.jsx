import React, { useState, useEffect, useRef, useCallback } from "react";
import {
  Mic,
  Volume2,
  VolumeX,
  Power,
  Play,
  Square,
  Hand,
  X,
  Check,
  Users,
  MessageSquare,
  UserMinus,
  Monitor,
  Link as LinkIcon,
  UserPlus,
  Bell,
} from "lucide-react";
import { getSocket, onConnState } from "../config/socket";
import { getIceConfig, optimizeSDP, getConnectionStats } from "../config/webrtc";
import {
  RelayPlayer,
  MicTap,
  watchStreamLevel,
  unlockAudio,
  installAutoUnlock,
} from "../config/audioRelay";
import {
  CaptionEngine,
  CAPTION_MODELS,
  captionQuality,
  setCaptionQuality,
} from "../config/captions";
import { langName } from "../config/languages";
import { useCaptionFeed } from "../hooks/useCaptions";
import { useJoinBase, JOIN_MODE_NOTE } from "../config/joinUrl";
import {
  Logo,
  Btn,
  Card,
  QR,
  CopyBtn,
  Dot,
  ConnPill,
  HoldToConfirm,
} from "../components/ui";
import LinkedInBadge from "../components/LinkedInBadge";
import TranscriptPanel from "../components/TranscriptPanel";
import LevelMeter from "../components/LevelMeter";

// What the speaker's phone reported about its microphone → text for the host
const GUEST_AUDIO_PROBLEM = {
  insecure: (n) =>
    `${n}'s phone opened a non-secure (http) link, so its browser refuses microphone access. Ask them to rejoin by scanning the QR code shown here.`,
  unsupported: (n) =>
    `${n} opened the link in a browser that cannot use the microphone (usually the browser inside another app). Ask them to open it in Safari or Chrome.`,
  stalled: (n) =>
    `${n}'s phone has stopped sending sound (screen locked, app in the background, or a weak connection).`,
  "mic-denied": (n) =>
    `${n} has not allowed microphone access on their phone yet.`,
  "no-mic": (n) => `No microphone was found on ${n}'s device.`,
  "mic-error": (n) =>
    `${n}'s microphone could not start (another app may be using it).`,
  "mic-silent": (n) =>
    `${n}'s microphone is sending silence (a phone call or another app may be using it).`,
};

// Languages the standard caption model handles well. For the others the host
// is told that the high-accuracy model does a better job.
const STANDARD_IS_GOOD = new Set([
  "en", "es", "fr", "de", "it", "pt", "nl", "ru", "pl", "ca", "sv", "tr", "ja",
  "ko", "zh", "id", "uk", "no", "fi", "da", "cs", "ro", "el", "hu", "ms",
]);

function AudioStatus({ status }) {
  const tones = {
    good: { color: "var(--live)", bg: "color-mix(in oklab, var(--live) 12%, white)", border: "color-mix(in oklab, var(--live) 30%, white)" },
    muted: { color: "var(--muted)", bg: "var(--soft)", border: "var(--line)" },
    warn: { color: "#92400e", bg: "#fef3c7", border: "#fde68a" },
    bad: { color: "#7f1d1d", bg: "#fee2e2", border: "#fecaca" },
  };
  const t = tones[status.tone] || tones.muted;
  return (
    <p
      className="text-xs font-medium rounded-[10px] px-3 py-1.5 mb-4 inline-block max-w-sm"
      style={{ color: t.color, background: t.bg, border: `1px solid ${t.border}` }}
      role={status.tone === "bad" || status.tone === "warn" ? "alert" : "status"}
      data-testid="audio-status"
      data-tone={status.tone}
    >
      {status.text}
    </p>
  );
}

export default function HostDash({ room, onEnd }) {
  const [followUp, setFollowUp] = useState(null);
  const [rxns, setRxns] = useState([]);
  const [audioOn, setAudioOn] = useState(true);
  const [audioBlocked, setAudioBlocked] = useState(false);
  // Live captions: {state: 'off'|'loading'|'ready'|'error', pct, message, quality}
  const [cap, setCap] = useState({ state: "off" });
  // Language the current speaker is being captioned in (null = not known yet)
  const [capLang, setCapLang] = useState(null);
  const [quality, setQuality] = useState(captionQuality);
  // Caption the host's own microphone while nobody else is speaking
  const [hostMic, setHostMic] = useState(false);
  const [hostMicErr, setHostMicErr] = useState(null);
  const [connState, setConnState] = useState("connected");
  // How the speaker's voice is arriving: 'direct' (WebRTC) | 'relay' (via server) | null
  const [audioPath, setAudioPath] = useState(null);
  // Latest microphone status reported by the speaker's phone
  const [guestAudio, setGuestAudio] = useState(null);
  // True when a speaker has been live for a while and no audio has arrived
  const [audioLate, setAudioLate] = useState(false);
  const audio = useRef(null);
  const remoteStream = useRef(null);
  const pc = useRef(null);
  const pcConnected = useRef(false);
  // The direct link went quiet and the speaker's phone was asked to relay
  const relayAsked = useRef(false);
  const player = useRef(null);
  const levelWatch = useRef(null);
  const audioOnRef = useRef(true);
  const engine = useRef(null);
  const capTap = useRef(null); // reads the speaker's direct audio for captions
  const capPath = useRef(null); // which path carries the voice right now
  const iceCandidateBuffer = useRef([]);
  const remoteDescSet = useRef(false);
  const s = useRef(getSocket());
  const { transcript, interim } = useCaptionFeed(s.current, 50);

  // Track connection state
  useEffect(() => onConnState(setConnState), []);
  // Sound can only start after a click; any click on the dashboard unlocks it.
  useEffect(() => installAutoUnlock(), []);

  /* ────────────── audio gate ────────────── */
  const enableAudio = () => {
    unlockAudio();
    player.current?.setMuted(false);
    const el = audio.current;
    if (!el) return;
    if (!el.srcObject && remoteStream.current) el.srcObject = remoteStream.current;
    el.muted = false;
    if (!el.srcObject) {
      // Nothing on the direct link (yet) — the relay player is already unmuted.
      setAudioBlocked(false);
      setAudioOn(true);
      return;
    }
    const p = el.play();
    if (p && typeof p.then === "function") {
      p.then(() => {
        setAudioBlocked(false);
        setAudioOn(true);
      }).catch((err) => {
        console.warn("enableAudio still blocked:", err.message);
        setAudioBlocked(true);
      });
    }
  };

  /* ────────────── live captions ──────────────
     The speech model runs in this browser and listens to the audio that is
     already arriving from the speaker's phone (see config/captions.js). */
  const attachCapTap = useCallback(() => {
    const ms = remoteStream.current;
    if (!ms || capTap.current || !engine.current?.running) return;
    const tap = new MicTap(ms, {
      onFrame: (pcm, rate) => {
        // While the relay carries the voice, the direct stream is silent.
        if (capPath.current !== "relay") engine.current?.pushPCM(pcm, rate);
      },
    });
    tap.sending = true;
    capTap.current = tap;
    tap.start().catch(() => {});
  }, []);

  const detachCapTap = useCallback(() => {
    capTap.current?.stop();
    capTap.current = null;
  }, []);

  const startCaptions = useCallback(
    (q) => {
      if (engine.current) return;
      unlockAudio();
      const eng = new CaptionEngine({
        onStatus: (st) => {
          if (engine.current !== eng) return;
          if (st.state === "error") engine.current = null; // allow another try
          setCap(st);
          if (st.state === "ready") attachCapTap();
        },
        onCaption: (c) =>
          s.current.emit("transcript_send", {
            roomId: room.id,
            speaker: c.speaker?.name,
            text: c.text,
            lang: c.lang,
            interim: c.interim,
            seg: c.seg,
          }),
        onLanguage: (l) => {
          if (engine.current === eng) setCapLang(l);
        },
      });
      engine.current = eng;
      eng.start(q);
      try { localStorage.setItem("sa_captions", "1"); } catch {}
    },
    [room.id, attachCapTap],
  );

  const stopCaptions = useCallback(
    (forget = true) => {
      const eng = engine.current;
      engine.current = null;
      eng?.stop();
      detachCapTap();
      setCap({ state: "off" });
      setCapLang(null);
      setHostMic(false);
      if (forget) {
        try { localStorage.removeItem("sa_captions"); } catch {}
      }
    },
    [detachCapTap],
  );

  const changeQuality = (q) => {
    setQuality(q);
    setCaptionQuality(q);
    if (engine.current) {
      stopCaptions(false);
      startCaptions(q);
    }
  };

  // A host who used captions before gets them again without asking (the model
  // is already stored in the browser, so nothing big is downloaded).
  useEffect(() => {
    let wanted = false;
    try { wanted = localStorage.getItem("sa_captions") === "1"; } catch {}
    if (wanted) startCaptions();
    return () => {
      const eng = engine.current;
      engine.current = null;
      eng?.stop();
      capTap.current?.stop();
      capTap.current = null;
    };
  }, []);

  // Tell the engine whose voice it is hearing: the guest who has the floor,
  // or the host (if they asked for their own microphone to be captioned).
  const capWho = room.currentSpeaker
    ? { id: room.currentSpeaker.id, name: room.currentSpeaker.name, lang: room.currentSpeaker.lang || "" }
    : hostMic
      ? { id: "host", name: "Host", lang: "" }
      : null;
  useEffect(() => {
    const eng = engine.current;
    if (!eng?.running) return;
    setCapLang(null);
    eng.setSpeaker(capWho ? { id: capWho.id, name: capWho.name } : null, capWho?.lang);
  }, [cap.state, capWho?.id, capWho?.name, capWho?.lang]);

  // The host's own microphone, only while no guest is speaking.
  const guestLive = !!room.currentSpeaker;
  useEffect(() => {
    if (!hostMic || guestLive || cap.state !== "ready") return;
    let cancelled = false;
    let tap = null;
    let stream = null;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        tap = new MicTap(stream, {
          onFrame: (pcm, rate) => engine.current?.pushPCM(pcm, rate),
        });
        tap.sending = true;
        await tap.start();
        if (cancelled) tap.stop();
        else setHostMicErr(null);
      } catch (e) {
        if (cancelled) return;
        console.warn("Host microphone unavailable:", e?.message || e);
        setHostMic(false);
        setHostMicErr("Allow the microphone in this browser to caption your own voice.");
      }
    })();
    return () => {
      cancelled = true;
      tap?.stop();
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [hostMic, guestLive, cap.state]);

  /* ────────────── socket + webrtc wiring ────────────── */
  useEffect(() => {
    const sk = s.current;
    // Decide which path is live right now and keep the two from playing at once.
    const syncAudioPath = () => {
      const pl = player.current;
      // Once the direct link is up the phone stops relaying, so a short pause
      // in relayed frames means "switch to the direct link now" — waiting
      // longer would be a gap of silence at every hand-over.
      const quick = pcConnected.current && !relayAsked.current;
      const relayLive = !!pl && (quick ? pl.activeWithin(160) : pl.active);
      const path = relayLive ? "relay" : pcConnected.current ? "direct" : null;
      if (audio.current) audio.current.muted = !audioOnRef.current || relayLive;
      capPath.current = path;
      setAudioPath((p) => (p === path ? p : path));
    };
    const pathTimer = setInterval(syncAudioPath, 120);

    // A direct link can look connected and still carry nothing (the phone
    // changed network, a router dropped the path). If no audio data arrives
    // for over a second, ask the phone to send through the server instead of
    // waiting several seconds for the browser to notice.
    let lastBytes = -1;
    let lastGrowth = 0;
    let lastAsk = 0;
    const rtpTimer = setInterval(async () => {
      const c = pc.current;
      if (!c || !pcConnected.current) {
        lastBytes = -1;
        return;
      }
      const st = await getConnectionStats(c);
      if (!st || pc.current !== c) return;
      const now = performance.now();
      if (lastBytes < 0 || st.bytesReceived > lastBytes) {
        if (lastBytes >= 0 && relayAsked.current && !player.current?.active) relayAsked.current = false;
        lastBytes = st.bytesReceived;
        lastGrowth = now;
        return;
      }
      if (now - lastGrowth > 1200 && now - lastAsk > 4000 && !player.current?.active) {
        lastAsk = now;
        relayAsked.current = true;
        console.warn("Direct link is silent: asking the speaker's phone to relay");
        sk.emit("need_relay", { roomId: room.id });
      }
    }, 500);

    const onFollowup = ({ speakerName }) => setFollowUp(speakerName);
    const onReaction = (emoji) => {
      const id = Date.now() + Math.random();
      setRxns((p) => [...p, { id, emoji, left: Math.random() * 80 + 10 }]);
      setTimeout(() => setRxns((p) => p.filter((r) => r.id !== id)), 3500);
    };

    const onOffer = async ({ from, offer }) => {
      try {
        // Reset buffer for new connection
        iceCandidateBuffer.current = [];
        remoteDescSet.current = false;
        pcConnected.current = false;
        relayAsked.current = false;

        if (pc.current) {
          try { pc.current.close(); } catch {}
          pc.current = null;
        }
        const cfg = await getIceConfig(room.id);
        const c = new RTCPeerConnection(cfg);
        pc.current = c;

        c.ontrack = (e) => {
          if (pc.current !== c) return;
          const el = audio.current;
          const ms = e.streams[0] || new MediaStream([e.track]);
          if (!el) return;
          remoteStream.current = ms;
          el.srcObject = ms;
          levelWatch.current?.stop();
          levelWatch.current = watchStreamLevel(ms);
          detachCapTap();
          attachCapTap();
          if (!audioOnRef.current) {
            // Host muted the monitor on purpose: keep it muted.
            el.muted = true;
            el.play().catch(() => {});
            return;
          }
          el.muted = false;
          const tryPlay = () => el.play();
          tryPlay()
            .then(() => {
              setAudioBlocked(false);
              setAudioOn(true);
            })
            .catch((err) => {
              console.warn("Unmuted autoplay blocked:", err.message);
              el.muted = true;
              tryPlay().catch(() => {});
              setAudioBlocked(true);
              setAudioOn(false);
            });
        };

        c.onicecandidate = (e) => {
          if (e.candidate)
            sk.emit("webrtc_ice", { roomId: room.id, candidate: e.candidate, to: from });
        };

        // connectionState covers the network path AND the encryption
        // handshake; only "connected" means audio is really arriving.
        c.onconnectionstatechange = () => {
          if (pc.current !== c) return;
          console.log(`🔗 Host direct link: ${c.connectionState}`);
          pcConnected.current = c.connectionState === "connected";
          syncAudioPath();
        };

        await c.setRemoteDescription(offer);
        if (pc.current !== c) return;
        remoteDescSet.current = true;
        // Flush any buffered candidates
        while (iceCandidateBuffer.current.length > 0) {
          const cand = iceCandidateBuffer.current.shift();
          try { await c.addIceCandidate(cand); } catch {}
        }
        if (pc.current !== c) return;
        const ans = await c.createAnswer();
        if (pc.current !== c) return;
        const desc = { type: ans.type, sdp: optimizeSDP(ans.sdp) };
        await c.setLocalDescription(desc);
        sk.emit("webrtc_answer", { roomId: room.id, answer: desc, to: from });
      } catch (err) {
        console.error("WebRTC error:", err);
      }
    };

    const onIce = async ({ candidate }) => {
      try {
        if (!candidate) return;
        if (!remoteDescSet.current) {
          iceCandidateBuffer.current.push(candidate);
          return;
        }
        if (pc.current && pc.current.signalingState !== "closed")
          await pc.current.addIceCandidate(candidate);
      } catch (err) {
        console.warn("Host ICE candidate error:", err.message);
      }
    };

    // Relayed voice. The speaker's phone only sends these while its direct
    // link is not connected, so whenever they arrive they are the audio to play.
    const onAudioFrame = (frame) => {
      if (!player.current) {
        player.current = new RelayPlayer();
        player.current.setMuted(!audioOnRef.current);
      }
      player.current.feed(frame);
      // Captions hear every relayed frame, including ones played late.
      engine.current?.pushPCM(frame.data, frame.rate);
      syncAudioPath();
    };

    const onGuestAudio = ({ status }) => setGuestAudio(status);

    // Host reconnection — rejoin room on socket reconnect
    const onReconnect = () => {
      // hostKey proves this browser created the event (see server: host_rejoin)
      if (room.id) sk.emit("host_rejoin", { roomId: room.id, hostKey: room.hostKey });
    };

    const subs = [
      ["followup_signal", onFollowup],
      ["reaction_received", onReaction],
      ["webrtc_offer", onOffer],
      ["webrtc_ice", onIce],
      ["audio_frame", onAudioFrame],
      ["speaker_audio_status", onGuestAudio],
      ["connect", onReconnect],
    ];
    subs.forEach(([ev, fn]) => sk.on(ev, fn));

    return () => {
      // Remove only OUR handlers; other parts of the app listen to the same events.
      subs.forEach(([ev, fn]) => sk.off(ev, fn));
      clearInterval(pathTimer);
      clearInterval(rtpTimer);
      if (pc.current) {
        try { pc.current.close(); } catch {}
        pc.current = null;
      }
      pcConnected.current = false;
      levelWatch.current?.stop();
      levelWatch.current = null;
      player.current?.stop();
      player.current = null;
      detachCapTap();
    };
  }, [room?.id]);

  useEffect(() => {
    audioOnRef.current = audioOn;
    player.current?.setMuted(!audioOn);
    if (audio.current) {
      audio.current.muted = !audioOn || !!player.current?.active;
      if (audioOn && audio.current.srcObject)
        audio.current.play().catch(() => {});
    }
  }, [audioOn]);

  // A new speaker (or none): drop the previous speaker's audio link and status.
  const speakerId = room.currentSpeaker?.id || null;
  useEffect(() => {
    setAudioPath(null);
    setGuestAudio(null);
    setAudioLate(false);
    if (!speakerId) return;
    return () => {
      if (pc.current) {
        try { pc.current.close(); } catch {}
        pc.current = null;
      }
      pcConnected.current = false;
      relayAsked.current = false;
      levelWatch.current?.stop();
      levelWatch.current = null;
      detachCapTap();
      player.current?.reset();
      remoteStream.current = null;
      if (audio.current) audio.current.srcObject = null;
    };
  }, [speakerId]);

  // Say so if a speaker is live but nothing has arrived after a while.
  useEffect(() => {
    if (!speakerId || audioPath) {
      setAudioLate(false);
      return;
    }
    const t = setTimeout(() => setAudioLate(true), 9000);
    return () => clearTimeout(t);
  }, [speakerId, audioPath]);

  const { base: joinBase, mode: joinMode } = useJoinBase();
  const joinUrl = `${joinBase}?room=${room.id}`;
  const joinNote = JOIN_MODE_NOTE[joinMode] || null;
  const speakerName = room.currentSpeaker?.name || "The guest";
  const guestProblem = GUEST_AUDIO_PROBLEM[guestAudio]?.(speakerName) || null;
  const audioStatus = guestProblem
    ? { tone: "bad", text: guestProblem }
    : audioPath === "direct"
      ? { tone: "good", text: "Audio connected · direct link" }
      : audioPath === "relay"
        ? { tone: "good", text: "Audio connected · relayed through the server" }
        : audioLate
          ? {
              tone: "warn",
              text: `No audio from ${speakerName}'s phone yet. Ask them to keep the page open and allow the microphone.`,
            }
          : { tone: "muted", text: `Connecting to ${speakerName}'s microphone…` };
  const getLevel = () =>
    Math.max(levelWatch.current?.level || 0, player.current?.active ? player.current.level : 0);
  const presenterUrl = `${window.location.origin}?presenter=${room.id}`;
  const capNote =
    cap.state !== "ready" || !room.currentSpeaker ? null : (
      <p className="text-xs mb-4" style={{ color: "var(--muted)" }} data-testid="caption-note">
        {capLang
          ? `Captions: ${langName(capLang)} ${room.currentSpeaker.lang ? "(chosen by the speaker)" : "(detected)"}`
          : "Captions: listening for the language…"}
        {capLang && cap.quality === "base" && !STANDARD_IS_GOOD.has(capLang) && (
          <span className="block mt-0.5">
            For better {langName(capLang)} captions, choose "High accuracy" between speakers.
          </span>
        )}
      </p>
    );
  const currentSpeaker = room.currentSpeaker;

  return (
    <div
      className="h-screen flex flex-col overflow-hidden"
      style={{ background: "var(--soft)", color: "var(--ink)" }}
    >
      {/* ────────── Floating reactions ────────── */}
      <div className="fixed inset-0 pointer-events-none overflow-hidden z-40">
        {rxns.map((r) => (
          <div
            key={r.id}
            className="absolute bottom-0 text-5xl float-up"
            style={{ left: `${r.left}%` }}
          >
            {r.emoji}
          </div>
        ))}
      </div>

      {/* ────────── Follow-up modal ────────── */}
      {followUp && (
        <div
          className="fixed inset-0 flex items-center justify-center z-50 p-4"
          style={{ background: "rgba(11,12,16,0.38)", backdropFilter: "blur(3px)" }}
        >
          <Card className="max-w-sm w-full text-center animate-slide-up">
            <div
              className="w-12 h-12 rounded-2xl flex items-center justify-center mx-auto mb-4"
              style={{ background: "color-mix(in oklab, var(--accent) 14%, white)" }}
            >
              <Hand size={22} style={{ color: "var(--accent)" }} />
            </div>
            <h2
              className="text-lg font-bold mb-1"
              style={{ fontFamily: "var(--font-display)" }}
            >
              Follow-up request
            </h2>
            <p className="text-sm mb-5" style={{ color: "var(--muted)" }}>
              <span style={{ color: "var(--accent)", fontWeight: 600 }}>{followUp}</span>{" "}
              wants to continue
            </p>
            <div className="flex gap-3">
              <Btn
                v="outline"
                onClick={() => {
                  s.current.emit("followup_response", {
                    roomId: room.id,
                    approved: false,
                  });
                  setFollowUp(null);
                }}
                className="flex-1"
              >
                <X size={16} /> Decline
              </Btn>
              <Btn
                v="primary"
                onClick={() => {
                  s.current.emit("followup_response", {
                    roomId: room.id,
                    approved: true,
                  });
                  setFollowUp(null);
                }}
                className="flex-1"
              >
                <Check size={16} /> Allow
              </Btn>
            </div>
          </Card>
        </div>
      )}

      <audio ref={audio} autoPlay playsInline muted={!audioOn || audioPath === "relay"} />

      {/* ────────── Audio blocked banner ────────── */}
      {audioBlocked && (
        <div
          className="px-4 py-2.5 flex items-center justify-center gap-4 shrink-0 border-b"
          style={{
            background: "#fef3c7",
            color: "#92400e",
            borderColor: "#fde68a",
          }}
        >
          <span className="font-medium text-sm">
            🔇 Browser blocked audio playback
          </span>
          <Btn v="primary" sz="xs" onClick={enableAudio}>
            Enable audio
          </Btn>
        </div>
      )}

      {/* ────────── Pending join requests (waiting room) ────────── */}
      {room.pendingJoins?.length > 0 && (
        <div
          className="px-4 py-2.5 shrink-0 border-b space-y-2"
          style={{
            background: "color-mix(in oklab, var(--accent) 8%, white)",
            borderColor: "color-mix(in oklab, var(--accent) 22%, white)",
          }}
        >
          <div className="flex items-center gap-2 mb-1">
            <Bell size={14} style={{ color: "var(--accent)" }} />
            <span className="text-sm font-semibold" style={{ color: "var(--ink)" }}>
              {room.pendingJoins.length} waiting to join
            </span>
          </div>
          {room.pendingJoins.map((p) => (
            <div key={p.id} className="flex items-center justify-between gap-2 p-2 rounded-lg"
              style={{ background: "var(--paper)", border: "1px solid var(--line)" }}>
              <div className="flex items-center gap-2 min-w-0">
                <div className="w-7 h-7 rounded-lg flex items-center justify-center text-xs font-bold shrink-0"
                  style={{ background: "color-mix(in oklab, var(--accent) 14%, white)", color: "var(--accent)" }}>
                  <UserPlus size={14} />
                </div>
                <span className="text-sm font-medium truncate" style={{ color: "var(--ink)" }}>{p.name}</span>
              </div>
              <div className="flex gap-1.5 shrink-0">
                <Btn v="primary" sz="xs"
                  onClick={() => s.current.emit("approve_join", { roomId: room.id, userId: p.id })}>
                  <Check size={12} /> Accept
                </Btn>
                <Btn v="danger" sz="xs"
                  onClick={() => s.current.emit("reject_join", { roomId: room.id, userId: p.id })}>
                  <X size={12} />
                </Btn>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ────────── Live captions: offer / progress / own microphone ────────── */}
      {(cap.state !== "ready" || !room.currentSpeaker) && (
        <div
          className="px-4 py-2.5 flex items-center justify-center flex-wrap gap-x-4 gap-y-2 shrink-0 border-b"
          style={{
            background:
              cap.state === "error"
                ? "#fef3c7"
                : "color-mix(in oklab, var(--accent) 10%, white)",
            color: cap.state === "error" ? "#92400e" : "var(--ink)",
            borderColor:
              cap.state === "error"
                ? "#fde68a"
                : "color-mix(in oklab, var(--accent) 22%, white)",
          }}
          data-testid="captions-banner"
          data-state={cap.state}
        >
          {cap.state === "off" && (
            <>
              <span className="font-medium text-sm">
                💬 Live captions, translated for every guest (one-time download, about{" "}
                {CAPTION_MODELS[quality].mb} MB)
              </span>
              <Btn v="accent" sz="xs" onClick={() => startCaptions(quality)}>
                Turn on captions
              </Btn>
            </>
          )}
          {cap.state === "loading" && (
            <span className="font-medium text-sm" role="status">
              Getting live captions ready… {cap.pct || 0}%
            </span>
          )}
          {cap.state === "error" && (
            <>
              <span className="font-medium text-sm" role="alert">
                {cap.message || "Live captions could not start."}
              </span>
              <Btn v="primary" sz="xs" onClick={() => startCaptions(quality)}>
                Try again
              </Btn>
            </>
          )}
          {cap.state === "ready" && quality === "small" && cap.quality === "base" && (
            <span className="text-xs w-full text-center" style={{ color: "var(--muted)" }}>
              High accuracy needs a newer graphics card than this computer has, so the standard captions are in use.
            </span>
          )}
          {cap.state === "ready" && (
            <>
              <span className="font-medium text-sm">
                {hostMic
                  ? "🎙️ Your microphone is being captioned until a guest speaks"
                  : hostMicErr || "🎙️ Caption your own microphone between speakers"}
              </span>
              <Btn
                v={hostMic ? "outline" : "accent"}
                sz="xs"
                onClick={() => {
                  setHostMicErr(null);
                  setHostMic((v) => !v);
                }}
              >
                {hostMic ? "Stop my mic" : "Start my mic"}
              </Btn>
            </>
          )}
          {(cap.state === "off" || cap.state === "ready") && (
            <label className="text-xs flex items-center gap-1.5" style={{ color: "var(--muted)" }}>
              Accuracy
              <select
                value={quality}
                onChange={(e) => changeQuality(e.target.value)}
                className="text-xs rounded-md border px-1.5 py-1 bg-white"
                style={{ borderColor: "var(--line)", color: "var(--ink)" }}
                title="High accuracy is better for Hindi, Arabic and many other languages, but is a bigger download and needs a fast computer"
              >
                {Object.entries(CAPTION_MODELS).map(([k, m]) => (
                  <option key={k} value={k}>
                    {m.label} ({m.mb} MB)
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      {/* ────────── Header ────────── */}
      <header
        className="h-14 flex items-center justify-between px-4 md:px-6 shrink-0 border-b"
        style={{ background: "var(--paper)", borderColor: "var(--line)" }}
      >
        <div className="flex items-center gap-3">
          <Logo sm />
          <div className="h-5 w-px" style={{ background: "var(--line)" }} />
          <span
            className="mono px-2.5 py-1 rounded-lg text-xs font-semibold tracking-wider border"
            style={{
              background: "var(--soft)",
              color: "var(--ink)",
              borderColor: "var(--line)",
            }}
          >
            {room.id}
          </span>
          <span
            className="text-xs hidden md:inline"
            style={{ color: "var(--muted)" }}
          >
            <Users size={12} className="inline mr-1" />
            {room.attendeeCount || 0} joined
          </span>
          <ConnPill state={connState === "connected" ? "good" : connState === "reconnecting" ? "reconnecting" : "lost"} />
        </div>
        <div className="flex items-center gap-1.5">
          <Btn
            v={audioOn ? "primary" : "outline"}
            sz="xs"
            title={audioOn ? "Mute monitor" : "Unmute monitor"}
            onClick={() => {
              if (!audioOn) enableAudio();
              else {
                setAudioOn(false);
                player.current?.setMuted(true);
                if (audio.current) audio.current.muted = true;
              }
            }}
          >
            {audioOn ? <Volume2 size={14} /> : <VolumeX size={14} />}
          </Btn>
          <Btn
            v={cap.state === "ready" ? "live" : "outline"}
            sz="xs"
            disabled={cap.state === "loading"}
            data-testid="captions-toggle"
            data-state={cap.state}
            data-lang={capLang || ""}
            title={
              cap.state === "ready"
                ? "Live captions are on. Click to turn them off."
                : cap.state === "loading"
                  ? "Getting live captions ready…"
                  : "Turn on live captions and translation"
            }
            onClick={() => {
              if (cap.state === "ready") stopCaptions();
              else if (cap.state !== "loading") startCaptions(quality);
            }}
          >
            <MessageSquare size={14} />
            {cap.state === "ready" ? (
              <>
                <Dot kind="ink" size={6} />
                <span className="hidden sm:inline">
                  {capLang && capWho ? langName(capLang) : "Captions on"}
                </span>
              </>
            ) : cap.state === "loading" ? (
              <span>{cap.pct || 0}%</span>
            ) : (
              <span className="hidden sm:inline">Captions</span>
            )}
          </Btn>
          <Btn
            v="outline"
            sz="xs"
            title="Open projection window"
            onClick={() => window.open(presenterUrl, "_blank", "noopener")}
          >
            <Monitor size={14} />
            <span className="hidden sm:inline">Project</span>
          </Btn>
          {currentSpeaker && (
            <>
              <Btn
                v="outline"
                sz="xs"
                onClick={() => s.current.emit("end_speech", room.id)}
              >
                <Square size={14} /> End turn
              </Btn>
              <Btn
                v="danger"
                sz="xs"
                title="Remove current speaker"
                onClick={() => s.current.emit("remove_speaker", room.id)}
              >
                <UserMinus size={14} />
              </Btn>
            </>
          )}
          <HoldToConfirm
            label=""
            duration={1500}
            variant="danger"
            sz="xs"
            onConfirm={() => {
              s.current.emit("end_event", room.id);
              onEnd();
            }}
          >
            <Power size={14} />
            <span className="hidden sm:inline text-[11px]">Hold to end</span>
          </HoldToConfirm>
        </div>
      </header>

      {/* ────────── Body: 3 columns ────────── */}
      <div className="flex-1 flex gap-3 p-3 min-h-0">
        {/* LEFT: Queue */}
        <aside
          className="w-72 shrink-0 rounded-[14px] border flex flex-col overflow-hidden hidden lg:flex"
          style={{ background: "var(--paper)", borderColor: "var(--line)" }}
        >
          <div
            className="px-4 py-3 flex items-center gap-2 shrink-0 border-b"
            style={{ borderColor: "var(--line)" }}
          >
            <Users size={15} style={{ color: "var(--accent)" }} />
            <h2
              className="font-semibold text-sm"
              style={{ fontFamily: "var(--font-display)", color: "var(--ink)" }}
            >
              Queue
            </h2>
            <span
              className="ml-auto text-xs font-medium px-2 py-0.5 rounded-full"
              style={{
                background: "var(--soft)",
                color: "var(--muted)",
                border: "1px solid var(--line)",
              }}
            >
              {room.queue?.length || 0}
            </span>
          </div>
          <div className="flex-1 overflow-y-auto p-2.5 space-y-2 min-h-0">
            {!room.queue?.length ? (
              <p
                className="text-center py-8 text-sm"
                style={{ color: "var(--muted)" }}
              >
                No one in queue
              </p>
            ) : (
              room.queue.map((p, i) => (
                <div
                  key={p.id}
                  className="rounded-[12px] p-3 border"
                  style={{
                    background: "var(--soft)",
                    borderColor: "var(--line)",
                  }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <div
                        className="w-7 h-7 rounded-lg flex items-center justify-center font-bold text-xs shrink-0"
                        style={{
                          background:
                            "color-mix(in oklab, var(--accent) 14%, white)",
                          color: "var(--accent)",
                        }}
                      >
                        {i + 1}
                      </div>
                      <div className="min-w-0">
                        <span
                          className="font-semibold text-sm block truncate"
                          style={{ color: "var(--ink)" }}
                        >
                          {p.name}
                        </span>
                        {p.linkedin && (
                          <LinkedInBadge url={p.linkedin} size={32} />
                        )}
                      </div>
                    </div>
                    <div className="flex gap-1 shrink-0">
                      <Btn
                        v="primary"
                        sz="xs"
                        disabled={!!room.currentSpeaker}
                        onClick={() =>
                          s.current.emit("grant_floor", {
                            roomId: room.id,
                            userId: p.id,
                          })
                        }
                      >
                        <Play size={11} />
                      </Btn>
                      <Btn
                        v="danger"
                        sz="xs"
                        onClick={() =>
                          s.current.emit("remove_from_queue", {
                            roomId: room.id,
                            userId: p.id,
                          })
                        }
                      >
                        <X size={11} />
                      </Btn>
                    </div>
                  </div>
                  {p.question && (
                    <div
                      className="mt-2 p-2 rounded-lg text-xs border-l-2"
                      style={{
                        background: "var(--paper)",
                        color: "var(--muted)",
                        borderLeftColor: "var(--accent)",
                      }}
                    >
                      "{p.question}"
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </aside>

        {/* CENTER: Stage */}
        <main
          className="flex-1 rounded-[14px] border flex flex-col items-center justify-center p-6 min-w-0 relative overflow-hidden"
          style={{
            background: "var(--paper)",
            borderColor: "var(--line)",
          }}
        >
          {currentSpeaker ? (
            <div className="text-center w-full max-w-md">
              <div className="flex items-center justify-center mb-4">
                <div
                  className="w-24 h-24 rounded-full flex items-center justify-center live-ring"
                  style={{
                    background: "var(--live)",
                    boxShadow:
                      "0 10px 40px color-mix(in oklab, var(--live) 40%, transparent)",
                  }}
                >
                  <Mic size={40} color="#062a17" />
                </div>
              </div>
              <h2
                className="text-2xl font-extrabold mb-1"
                style={{ fontFamily: "var(--font-display)", color: "var(--ink)" }}
              >
                {currentSpeaker.name}
              </h2>
              <div className="flex items-center justify-center gap-1.5 mb-3">
                <Dot kind="live" pulse size={8} />
                <p
                  className="text-sm font-semibold tracking-wide"
                  style={{ color: "var(--live)" }}
                >
                  LIVE
                </p>
              </div>
              {currentSpeaker.linkedin && (
                <div className="flex justify-center mb-3">
                  <LinkedInBadge url={currentSpeaker.linkedin} size={40} />
                </div>
              )}
              <div className="mx-auto max-w-xs mb-3">
                <LevelMeter getLevel={getLevel} color="var(--live)" height={40} bars={36} />
              </div>
              <AudioStatus status={audioStatus} />
              {capNote}
              <div
                className="pt-4 flex items-center justify-center gap-3 border-t"
                style={{ borderColor: "var(--line)" }}
              >
                <div
                  className="p-1.5 rounded-lg border"
                  style={{
                    background: "var(--paper)",
                    borderColor: "var(--line)",
                  }}
                >
                  <QR value={joinUrl} size={56} />
                </div>
                <div className="text-left">
                  <p className="text-xs mb-0.5" style={{ color: "var(--muted)" }}>
                    Scan to join
                  </p>
                  <div className="flex items-center gap-1">
                    <code
                      className="mono font-bold text-base"
                      style={{ color: "var(--accent)" }}
                    >
                      {room.id}
                    </code>
                    <CopyBtn text={joinUrl} />
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="text-center">
              <div
                className="p-3 rounded-2xl mb-4 inline-block border"
                style={{
                  background: "var(--paper)",
                  borderColor: "var(--line)",
                }}
              >
                <QR value={joinUrl} size={180} />
              </div>
              <h2
                className="text-xl font-extrabold mb-2"
                style={{ fontFamily: "var(--font-display)", color: "var(--ink)" }}
              >
                Scan to join
              </h2>
              <div className="flex items-center justify-center gap-2 mb-2">
                <code
                  className="mono font-bold text-2xl"
                  style={{ color: "var(--accent)" }}
                >
                  {room.id}
                </code>
                <CopyBtn text={room.id} />
              </div>
              <p className="text-xs" style={{ color: "var(--muted)" }}>
                or share link:
              </p>
              <div className="flex items-center justify-center gap-1.5 mt-1">
                <LinkIcon size={12} style={{ color: "var(--muted)" }} />
                <code
                  className="text-xs break-all max-w-[220px]"
                  style={{ color: "var(--muted)" }}
                >
                  {joinUrl}
                </code>
                <CopyBtn text={joinUrl} />
              </div>
              {joinNote && (
                <p
                  className="text-xs mt-4 mx-auto max-w-sm rounded-[10px] px-3 py-2 text-left"
                  style={{ background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}
                  data-testid="join-note"
                >
                  {joinNote}
                </p>
              )}
            </div>
          )}
        </main>

        {/* RIGHT: Transcript */}
        <aside
          className="w-[420px] shrink-0 rounded-[14px] border flex flex-col overflow-hidden hidden lg:flex"
          style={{ background: "var(--paper)", borderColor: "var(--line)" }}
        >
          <TranscriptPanel transcript={transcript} interim={interim} compact />
        </aside>
      </div>

      {/* ────────── Mobile fallback ────────── */}
      <div className="lg:hidden flex-1 overflow-auto p-3 space-y-3">
        <Card>
          {currentSpeaker ? (
            <div className="text-center">
              <div
                className="w-16 h-16 rounded-full flex items-center justify-center mx-auto mb-2 live-ring"
                style={{ background: "var(--live)" }}
              >
                <Mic size={28} color="#062a17" />
              </div>
              <h2
                className="text-lg font-extrabold"
                style={{ fontFamily: "var(--font-display)", color: "var(--ink)" }}
              >
                {currentSpeaker.name}
              </h2>
              <div className="flex items-center justify-center gap-1">
                <Dot kind="live" pulse />
                <span
                  className="text-xs font-semibold"
                  style={{ color: "var(--live)" }}
                >
                  LIVE
                </span>
              </div>
              <div className="mt-2">
                <AudioStatus status={audioStatus} />
              {capNote}
              </div>
            </div>
          ) : (
            <div className="text-center">
              <div
                className="p-2 rounded-xl mb-3 inline-block border"
                style={{ borderColor: "var(--line)" }}
              >
                <QR value={joinUrl} size={100} />
              </div>
              <p className="text-sm font-semibold" style={{ color: "var(--ink)" }}>
                Room:{" "}
                <code className="mono" style={{ color: "var(--accent)" }}>
                  {room.id}
                </code>{" "}
                <CopyBtn text={joinUrl} />
              </p>
              {joinNote && (
                <p
                  className="text-xs mt-3 rounded-[10px] px-3 py-2 text-left"
                  style={{ background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}
                >
                  {joinNote}
                </p>
              )}
            </div>
          )}
        </Card>

        {/* Mobile queue */}
        {room.queue?.length > 0 && (
          <Card>
            <div className="flex items-center gap-2 mb-3">
              <Users size={14} style={{ color: "var(--accent)" }} />
              <span className="font-semibold text-sm" style={{ fontFamily: "var(--font-display)" }}>
                Queue ({room.queue.length})
              </span>
            </div>
            <div className="space-y-2">
              {room.queue.map((p, i) => (
                <div key={p.id} className="flex items-center justify-between gap-2 p-2 rounded-lg" style={{ background: "var(--soft)" }}>
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="w-6 h-6 rounded-md flex items-center justify-center text-xs font-bold shrink-0"
                      style={{ background: "color-mix(in oklab, var(--accent) 14%, white)", color: "var(--accent)" }}>
                      {i + 1}
                    </span>
                    <span className="text-sm font-medium truncate">{p.name}</span>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <Btn v="primary" sz="xs" disabled={!!room.currentSpeaker}
                      onClick={() => s.current.emit("grant_floor", { roomId: room.id, userId: p.id })}>
                      <Play size={11} />
                    </Btn>
                    <Btn v="danger" sz="xs"
                      onClick={() => s.current.emit("remove_from_queue", { roomId: room.id, userId: p.id })}>
                      <X size={11} />
                    </Btn>
                  </div>
                </div>
              ))}
            </div>
          </Card>
        )}

        <TranscriptPanel transcript={transcript} interim={interim} compact />
      </div>
    </div>
  );
}
