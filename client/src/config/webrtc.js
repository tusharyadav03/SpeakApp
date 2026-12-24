// ─── WebRTC configuration ────────────────────────────────────────────────────
// The speaker's phone tries a direct WebRTC link to the host first (lowest
// latency). STUN is always available; TURN is optional and is handed out by
// the server only to the two ends of a live link (the host and the current
// speaker), over the socket, when the deployment has TURN configured.
//
// A direct link is NOT guaranteed (strict Wi-Fi, mobile data, no TURN). When it
// does not come up, audio is relayed through the app's own server instead —
// see audioRelay.js — so the host always hears the guest.

import { getSocket } from "./socket";

const STUN_ONLY = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

const BASE = {
  bundlePolicy: "max-bundle",
  rtcpMuxPolicy: "require",
  iceCandidatePoolSize: 2,
};

// Only an answer that includes TURN is worth remembering (for 5 minutes).
let cached = null;

/**
 * RTCPeerConnection config for a link in `roomId`.
 * Never rejects; waits at most ~1.5 s for the server, then uses STUN only.
 */
export async function getIceConfig(roomId) {
  if (cached && Date.now() - cached.at < 5 * 60 * 1000)
    return { ...BASE, iceServers: cached.iceServers };
  const sk = getSocket();
  const res = await new Promise((resolve) => {
    if (!roomId || !sk.connected) return resolve(null);
    sk.timeout(1500).emit("get_ice", { roomId }, (err, r) => resolve(err ? null : r));
  });
  if (res && Array.isArray(res.iceServers) && res.iceServers.length) {
    if (res.hasTurn) cached = { at: Date.now(), iceServers: res.iceServers };
    return { ...BASE, iceServers: res.iceServers };
  }
  return { ...BASE, iceServers: STUN_ONLY };
}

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
