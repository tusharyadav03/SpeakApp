// ─── WebRTC configuration ────────────────────────────────────────────────────
// The speaker's phone tries a direct WebRTC link to the host first (lowest
// latency). STUN is always available; TURN is optional and comes from the
// server (/api/ice) when the deployment has TURN credentials configured.
//
// A direct link is NOT guaranteed (strict Wi-Fi, mobile data, no TURN). When it
// does not come up, audio is relayed through the app's own server instead —
// see audioRelay.js — so the host always hears the guest.

import { API } from "./api";

const STUN_ONLY = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

const BASE = {
  bundlePolicy: "max-bundle",
  rtcpMuxPolicy: "require",
  iceCandidatePoolSize: 2,
};

let cached = { at: 0, iceServers: STUN_ONLY, hasTurn: false };
let inflight = null;

async function refresh() {
  try {
    const r = await fetch(`${API}/api/ice`, { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (Array.isArray(j.iceServers) && j.iceServers.length) {
      cached = { at: Date.now(), iceServers: j.iceServers, hasTurn: !!j.hasTurn };
    }
  } catch (e) {
    console.warn("ICE config fetch failed, using STUN only:", e.message);
    cached = { ...cached, at: Date.now() };
  }
  return cached;
}

/** RTCPeerConnection config. Never rejects; waits at most ~1.5 s for the server. */
export async function getIceConfig() {
  const fresh = Date.now() - cached.at < 5 * 60 * 1000;
  if (!fresh) {
    if (!inflight) inflight = refresh().finally(() => { inflight = null; });
    await Promise.race([inflight, new Promise((res) => setTimeout(res, 1500))]);
  }
  return { ...BASE, iceServers: cached.iceServers };
}

// Warm the cache as soon as the app loads.
getIceConfig();

// ─── Opus tuning ─────────────────────────────────────────────────────────────
// Turn on Opus forward error correction so short packet loss is concealed.
// The payload type is read from the SDP (it is not always 111), and a
// parameter that is already present is left alone.
export function optimizeSDP(sdp) {
  if (!sdp) return sdp;
  const m = sdp.match(/a=rtpmap:(\d+) opus\/48000/i);
  if (!m) return sdp;
  const pt = m[1];
  const line = new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`);
  if (!line.test(sdp)) return sdp;
  return sdp.replace(line, (_all, params) => {
    const parts = params.split(";").map((p) => p.trim()).filter(Boolean);
    if (!parts.some((p) => p.startsWith("useinbandfec="))) parts.push("useinbandfec=1");
    return `a=fmtp:${pt} ${parts.join(";")}`;
  });
}

// ─── Connection quality monitor ──────────────────────────────────────────────
export async function getConnectionStats(pc) {
  if (!pc || pc.connectionState === "closed") return null;
  try {
    const stats = await pc.getStats();
    const result = { packetsLost: 0, jitter: 0, roundTripTime: 0, bytesReceived: 0, quality: "good" };
    stats.forEach((report) => {
      if (report.type === "inbound-rtp" && report.kind === "audio") {
        result.packetsLost = report.packetsLost || 0;
        result.jitter = report.jitter || 0;
        result.bytesReceived = report.bytesReceived || 0;
      }
      if (report.type === "candidate-pair" && report.state === "succeeded") {
        result.roundTripTime = report.currentRoundTripTime || 0;
      }
    });
    if (result.jitter > 0.1 || result.roundTripTime > 0.5) result.quality = "poor";
    else if (result.jitter > 0.05 || result.roundTripTime > 0.2) result.quality = "fair";
    return result;
  } catch {
    return null;
  }
}
