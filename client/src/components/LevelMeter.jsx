import React, { useEffect, useRef } from "react";

/**
 * Live audio level bars driven by a real signal.
 * `getLevel` returns the current level, 0..1. The bars stay flat when there is
 * no sound, so a dead microphone is visible instead of hidden by an animation.
 */
export default function LevelMeter({
  getLevel,
  bars = 30,
  height = 36,
  color = "var(--live)",
}) {
  const root = useRef(null);
  const fn = useRef(getLevel);
  fn.current = getLevel;

  useEffect(() => {
    let raf = 0;
    let t = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const el = root.current;
      if (!el) return;
      t += 1;
      let lvl = 0;
      try { lvl = Number(fn.current?.()) || 0; } catch { lvl = 0; }
      lvl = Math.max(0, Math.min(1, lvl));
      const kids = el.children;
      for (let i = 0; i < kids.length; i++) {
        // Shape the bars like a waveform: taller in the middle, moving a little.
        const shape = 0.55 + 0.45 * Math.sin((i / kids.length) * Math.PI);
        const wobble = 0.75 + 0.25 * Math.sin(t * 0.35 + i * 1.7);
        const h = 8 + lvl * shape * wobble * 92;
        kids[i].style.height = `${h}%`;
        kids[i].style.opacity = lvl > 0.02 ? "1" : "0.35";
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <div
      ref={root}
      className="flex items-end justify-center gap-[3px]"
      style={{ height }}
      aria-hidden="true"
    >
      {Array.from({ length: bars }).map((_, i) => (
        <span
          key={i}
          style={{
            width: 3,
            height: "8%",
            background: color,
            borderRadius: 2,
            opacity: 0.35,
            transition: "height 70ms linear",
          }}
        />
      ))}
    </div>
  );
}
