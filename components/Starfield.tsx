"use client";

import { useEffect, useRef } from "react";
import { drawNexusMark, isMotionPaused, subscribeMotion, useNexusMotion } from "./NexusEmblem";

type FieldStar = { x: number; y: number; r: number; a: number; tw: number; ph: number };
type Body = { kind: "planet" | "ringed" | "dot"; x: number; y: number; s: number; ph: number; dense: boolean };
type Sprite = { canvas: HTMLCanvasElement; pad: number };

const FIELD: FieldStar[] = Array.from({ length: 168 }, (_, i) => {
  const major = i % 23 === 0;
  return {
    x: ((i * 137.508) % 997) / 997,
    y: ((i * 73.71) % 991) / 991,
    r: major ? 1.2 : 0.26 + (i % 4) * 0.15,
    a: major ? 0.82 : 0.18 + (i % 6) * 0.07,
    tw: 0.45 + (i % 7) * 0.11,
    ph: i * 0.47,
  };
});

const BODIES: Body[] = [
  { kind: "planet", x: 0.12, y: 0.4, s: 0.56, ph: 0.4, dense: true },
  { kind: "planet", x: 0.185, y: 0.68, s: 0.27, ph: 1.5, dense: false },
  { kind: "planet", x: 0.67, y: 0.24, s: 0.3, ph: 2.15, dense: true },
  { kind: "ringed", x: 0.87, y: 0.5, s: 0.66, ph: 0.75, dense: true },
  { kind: "dot", x: 0.93, y: 0.15, s: 0.08, ph: 1.2, dense: false },
];

export function MotionToggle() {
  const { paused, toggle } = useNexusMotion();
  return (
    <button type="button" className="quiet motion-toggle" aria-pressed={paused} onClick={toggle}>
      {paused ? "Resume motion" : "Pause motion"}
    </button>
  );
}

export function Starfield() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    isMotionPaused();
    let w = 0;
    let h = 0;
    let t = 0;
    let last = 0;
    let frame = 0;
    let spriteSize = "";
    const spriteCache = new Map<string, Sprite>();
    let grainTile: HTMLCanvasElement | null = null;

    const cssVar = (name: string, fallback: string) => {
      try {
        const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
        return value || fallback;
      } catch {
        return fallback;
      }
    };

    const breath = (phase: number, amount: number) => (isMotionPaused() ? 1 : 1 + amount * Math.sin(t * 0.85 + phase));

    const drawHatched = (g: CanvasRenderingContext2D, r: number, dense: boolean) => {
      g.save();
      g.beginPath();
      g.arc(0, 0, r, 0, Math.PI * 2);
      g.clip();
      const gap = Math.max(1.6, r / (dense ? 18 : 12));
      for (let y = -r; y <= r; y += gap) {
        const ny = y / r;
        const half = Math.sqrt(Math.max(0, 1 - ny * ny)) * r;
        if (half < 0.6) continue;
        g.beginPath();
        const steps = 22;
        const waves = 1.15 + Math.abs(ny) * 1.5;
        for (let i = 0; i <= steps; i++) {
          const u = i / steps;
          const x = -half + u * 2 * half;
          const yy = y + Math.sin(u * Math.PI * waves + ny * 5.2) * gap * 0.4;
          if (i === 0) g.moveTo(x, yy);
          else g.lineTo(x, yy);
        }
        g.strokeStyle = `rgba(255,255,255,${0.42 + 0.55 * (1 - Math.min(1, Math.abs(ny)))})`;
        g.lineWidth = Math.max(0.7, r / 32);
        g.stroke();
      }
      g.restore();
      g.beginPath();
      g.arc(0, 0, r, 0, Math.PI * 2);
      g.strokeStyle = "rgba(255,255,255,.92)";
      g.lineWidth = Math.max(1, r / 24);
      g.stroke();
    };

    const ringTracks = [
      { sx: 1.32, sy: 0.26, width: 1.15, speed: 0.72 },
      { sx: 1.52, sy: 0.3, width: 0.8, speed: 0.58 },
      { sx: 1.72, sy: 0.34, width: 0.5, speed: 0.46 },
      { sx: 1.9, sy: 0.38, width: 0.32, speed: 0.36 },
    ] as const;
    const ringParticles = Array.from({ length: 18 }, (_, i) => {
      const track = i % ringTracks.length;
      const index = Math.floor(i / ringTracks.length);
      const count = Math.ceil((18 - track) / ringTracks.length);
      return { track, base: (index / count) * Math.PI * 2 };
    });

    const drawRings = (x: number, y: number, r: number, back: boolean) => {
      const rot = -0.28 + Math.sin(t * 0.45) * 0.06;
      const start = back ? Math.PI : 0;
      const end = back ? Math.PI * 2 : Math.PI;
      const mul = back ? 0.62 : 1;
      ctx.save();
      ctx.translate(x, y);
      ctx.lineCap = "round";
      ctx.setLineDash([2.4, 3.6]);
      ctx.lineDashOffset = -t * 24;
      for (const track of ringTracks) {
        ctx.beginPath();
        ctx.ellipse(0, 0, r * track.sx, r * track.sy, rot, start, end);
        ctx.strokeStyle = `rgba(255,255,255,${0.88 * mul})`;
        ctx.lineWidth = Math.max(0.6, track.width);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      for (const particle of ringParticles) {
        const track = ringTracks[particle.track];
        let angle = (particle.base + t * track.speed) % (Math.PI * 2);
        if (angle < 0) angle += Math.PI * 2;
        const far = angle > Math.PI;
        if (far !== back) continue;
        const ex = Math.cos(angle) * r * track.sx;
        const ey = Math.sin(angle) * r * track.sy;
        const px = ex * Math.cos(rot) - ey * Math.sin(rot);
        const py = ex * Math.sin(rot) + ey * Math.cos(rot);
        ctx.fillStyle = `rgba(255,255,255,${back ? 0.55 : 0.95})`;
        ctx.beginPath();
        ctx.arc(px, py, back ? 0.75 : 1.15, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    };

    const bodySprite = (kind: Body["kind"], radius: number, dense: boolean): Sprite | null => {
      const dpr = Math.min(devicePixelRatio || 1, 2);
      const key = `${kind}:${Math.round(radius * 10)}:${dense ? 1 : 0}:${dpr}`;
      const cached = spriteCache.get(key);
      if (cached) return cached;
      const pad = radius * 1.25;
      const px = Math.max(2, Math.ceil(pad * 2 * dpr));
      const c = document.createElement("canvas");
      c.width = px;
      c.height = px;
      const g = c.getContext("2d");
      if (!g) return null;
      g.scale(dpr, dpr);
      g.translate(pad, pad);
      if (kind === "dot") {
        g.fillStyle = "#fff";
        g.beginPath();
        g.arc(0, 0, Math.max(1, radius), 0, Math.PI * 2);
        g.fill();
      } else drawHatched(g, radius, dense !== false);
      const sprite = { canvas: c, pad };
      spriteCache.set(key, sprite);
      return sprite;
    };

    const grainCanvas = () => {
      if (grainTile) return grainTile;
      try {
        const c = document.createElement("canvas");
        c.width = 128;
        c.height = 128;
        const g = c.getContext("2d");
        if (!g) return null;
        const img = g.createImageData(128, 128);
        for (let i = 0; i < img.data.length; i += 4) {
          const n = (Math.random() * 255) | 0;
          img.data[i] = n;
          img.data[i + 1] = n;
          img.data[i + 2] = n;
          img.data[i + 3] = n > 168 ? 42 : n < 28 ? 26 : 0;
        }
        g.putImageData(img, 0, 0);
        grainTile = c;
        return c;
      } catch {
        return null;
      }
    };

    const bloom = (x: number, y: number, radius: number, alpha: number) => {
      const glow = ctx.createRadialGradient(x, y, radius * 0.15, x, y, radius * 2.7);
      glow.addColorStop(0, `rgba(255,255,255,${alpha})`);
      glow.addColorStop(0.42, `rgba(255,255,255,${alpha * 0.28})`);
      glow.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(x, y, radius * 2.7, 0, Math.PI * 2);
      ctx.fill();
    };

    const drawNexusStar = (cx: number, cy: number, r: number) => {
      ctx.save();
      ctx.translate(cx, cy);
      drawNexusMark(ctx, r, t, isMotionPaused());
      ctx.restore();
    };

    const drawCore = () => {
      if (!w || !h) return;
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = cssVar("--void", "#0c0e12");
      ctx.fillRect(0, 0, w, h);
      for (const s of FIELD) {
        const tw = isMotionPaused() ? 1 : 0.58 + 0.42 * Math.sin(t * s.tw + s.ph);
        ctx.fillStyle = `rgba(255,255,255,${Math.max(0, Math.min(1, s.a * tw))})`;
        ctx.beginPath();
        ctx.arc(s.x * w, s.y * h, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
      const cx = w * 0.5;
      const cy = h * 0.47;
      const starR = Math.min(w * 0.11, h * 0.26, 92);
      const unit = Math.min(w, h) * 0.22;
      const narrow = w < 720;
      for (const body of BODIES) {
        const rad = unit * body.s * (narrow ? 0.76 : 1);
        if (rad < 5) continue;
        const bob = isMotionPaused() ? 0 : Math.sin(t * 0.55 + body.ph) * 3;
        const x = body.x * w + bob;
        const y = body.y * h + Math.cos(t * 0.4 + body.ph) * (isMotionPaused() ? 0 : 3);
        if (Math.hypot(x - cx, y - cy) < starR + rad * 0.9) continue;
        const scale = breath(body.ph, 0.07);
        bloom(x, y, rad * scale, 0.18 * (isMotionPaused() ? 1 : 0.75 + 0.25 * Math.sin(t * 0.9 + body.ph)));
        if (body.kind === "ringed") {
          drawRings(x, y, rad * scale, true);
          ctx.beginPath();
          ctx.fillStyle = cssVar("--void", "#0c0e12");
          ctx.arc(x, y, rad * scale, 0, Math.PI * 2);
          ctx.fill();
        }
        const sprite = bodySprite(body.kind, rad, body.dense);
        if (sprite) {
          const size = sprite.pad * 2 * scale;
          ctx.drawImage(sprite.canvas, x - size / 2, y - size / 2, size, size);
        }
        if (body.kind === "ringed") drawRings(x, y, rad * scale, false);
      }
      drawNexusStar(cx, cy, starR);
      const tile = grainCanvas();
      if (tile) {
        ctx.save();
        ctx.globalAlpha = 0.14;
        const pattern = ctx.createPattern(tile, "repeat");
        if (pattern) {
          ctx.fillStyle = pattern;
          ctx.fillRect(0, 0, w, h);
        }
        ctx.restore();
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    };

    const tick = (ms: number) => {
      frame = 0;
      if (isMotionPaused() || document.hidden) {
        last = 0;
        return;
      }
      const dt = last ? Math.min((ms - last) / 1000, 0.05) : 0;
      last = ms;
      t += dt;
      drawCore();
      frame = requestAnimationFrame(tick);
    };

    const syncMotion = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      last = 0;
      if (!isMotionPaused() && !document.hidden) frame = requestAnimationFrame(tick);
    };

    const resizeCore = () => {
      w = canvas.clientWidth;
      h = canvas.clientHeight;
      if (w && h) {
        const dpr = Math.min(devicePixelRatio || 1, 2);
        const key = `${Math.round(w)}x${Math.round(h)}`;
        if (key !== spriteSize) {
          spriteCache.clear();
          spriteSize = key;
        }
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawCore();
      }
      syncMotion();
    };

    const onVisible = () => syncMotion();
    const unsubscribe = subscribeMotion(syncMotion);
    document.addEventListener("visibilitychange", onVisible);
    const observer = new ResizeObserver(resizeCore);
    observer.observe(canvas);
    resizeCore();

    return () => {
      unsubscribe();
      if (frame) cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", onVisible);
      observer.disconnect();
    };
  }, []);

  return <canvas id="core" ref={ref} aria-label="Animated NEXUS star" />;
}
