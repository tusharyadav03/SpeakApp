import { useEffect, useState } from "react";
import { API } from "./api";

// Which address should the QR code send guests to?
//
//   public      a real https address — works from anywhere
//   lan         this computer's https address on the local Wi-Fi (self-signed);
//               only phones on the same Wi-Fi can open it
//   local-only  "localhost" — nothing but this computer can open it
//   insecure    plain http — phones open it but refuse microphone access

const host = window.location.hostname;
const isLocalhost = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host);
// Addresses that only work inside the local network: private IPs, carrier/VPN
// ranges (100.64–100.127), ".local" computer names and bare names without a dot.
const isPrivateIp =
  /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host) ||
  /\.local\.?$/i.test(host) ||
  (!host.includes(".") && !host.includes(":"));
const isHttps = window.location.protocol === "https:";

function resolve(info) {
  const origin = window.location.origin;
  if (info?.publicUrl) return { base: info.publicUrl, mode: "public" };
  if (isHttps && !isLocalhost && !isPrivateIp) return { base: origin, mode: "public" };
  if (info?.lanHttpsUrl) return { base: info.lanHttpsUrl, mode: "lan" };
  if (isLocalhost) return { base: origin, mode: "local-only" };
  if (!isHttps) return { base: origin, mode: "insecure" };
  return { base: origin, mode: "lan" };
}

export function useJoinBase() {
  const [state, setState] = useState(() => resolve(null));
  useEffect(() => {
    let alive = true;
    fetch(`${API}/api/net-info`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((info) => { if (alive && info) setState(resolve(info)); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  return state;
}

export const JOIN_MODE_NOTE = {
  lan:
    "Local test link: works only for phones on this same Wi-Fi. The phone shows a one-time “connection is not private” warning — in Chrome tap Advanced, then Proceed; on an iPhone tap Show Details, then “visit this website”. For guests anywhere else, open the app from its public https address.",
  "local-only":
    "This address only works on this computer, so a phone cannot open the QR code. Start the server with https enabled or use the app's public https address.",
  insecure:
    "This is a plain http link. Phones will open it but refuse microphone access, so guests cannot be heard. Use the https address.",
};
