import React from "react";

// The SpeakApp mark (public/logo.svg) is seven bars of a voice waveform. The
// loading screen is that same mark, speaking: each bar keeps its height from
// the logo and swells in turn, so a wave travels across it.
// Styles live in styles/index.css (.sa-loading); index.html shows the same
// markup before the app's code has arrived, so the two blend into each other.
const BARS = [30, 56, 76, 92, 84, 64, 44]; // % of the mark's height

export default function LoadingPage({ message = "Loading…" }) {
  return (
    <div className="sa-loading" role="status" aria-live="polite">
      <div className="sa-loading-mark" aria-hidden="true">
        {BARS.map((h, i) => (
          <span key={i} style={{ height: `${h}%`, animationDelay: `${(i * 0.11 - 1.3).toFixed(2)}s` }} />
        ))}
      </div>
      <p className="sa-loading-name">
        Speak<span>App</span>
      </p>
      <p className="sa-loading-msg">{message}</p>
    </div>
  );
}
