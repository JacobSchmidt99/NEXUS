"use client";

import { useEffect, useRef, useState } from "react";

type Strand = { a: number; phase: number; alpha: number; tilt: number };

const STRANDS: Strand[] = Array.from({ length: 26 }, (_, i) => ({
  a: i * 2.399,
  phase: i * 0.62,
  alpha: 0.16 + (i % 5) * 0.045,
  tilt: 0.52 + (i % 6) * 0.045,
}));

const PARTICLES = Array.from({ length: 65 }, (_, i) => ({
  orbit: 0.48 + (((i * 47) % 65) / 64) * 0.77,
  speed: 0.35 + (i % 7) * 0.06,
  tilt: 0.62 + (i % 6) * 0.05,
  phase: i * 2.399,
  tint: i % 7 === 0,
  major: i % 9 === 0,
}));

let motionStarted = false;
let motionPaused = false;
const motionListeners = new Set<() => void>();

function emitMotion() {
  for (const listener of motionListeners) listener();
}

function bootMotion() {
  if (motionStarted || typeof window === "undefined") return;
  motionStarted = true;
  const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
  let saved: string | null = null;
  try {
    saved = localStorage.getItem("nexus-motion");
  } catch {
    // Storage can be blocked. Reduced motion still pauses.
  }
  motionPaused = preference.matches || saved === "paused";
  preference.addEventListener("change", (event) => {
    if (!event.matches) return;
    motionPaused = true;
    emitMotion();
  });
}

export function isMotionPaused() {
  bootMotion();
  return motionPaused;
}

export function subscribeMotion(listener: () => void) {
  bootMotion();
  motionListeners.add(listener);
  return () => {
    motionListeners.delete(listener);
  };
}

export function toggleMotion() {
  bootMotion();
  motionPaused = !motionPaused;
  try {
    localStorage.setItem("nexus-motion", motionPaused ? "paused" : "playing");
  } catch {
    // The in-memory pause still applies for this view.
  }
  emitMotion();
}

export function useNexusMotion() {
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    const sync = () => setPaused(motionPaused);
    const unsubscribe = subscribeMotion(sync);
    sync();
    return unsubscribe;
  }, []);
  return { paused, toggle: toggleMotion };
}

export function drawNexusMark(ctx: CanvasRenderingContext2D, r: number, time: number, still: boolean) {
  const pulse = still ? 1 : 1 + 0.03 * Math.sin(time * 0.85);
  const bloomR = r * (still ? 1.12 : 1.05 + 0.12 * Math.sin(time * 0.8));
  const bloomA = still ? 0.2 : 0.14 + 0.07 * Math.sin(time * 0.8);
  const glow = ctx.createRadialGradient(0, 0, bloomR * 0.12, 0, 0, bloomR * 1.7);
  glow.addColorStop(0, `rgba(255,255,255,${bloomA})`);
  glow.addColorStop(0.42, `rgba(255,255,255,${bloomA * 0.28})`);
  glow.addColorStop(1, "rgba(255,255,255,0)");
  ctx.save();
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(0, 0, bloomR * 1.7, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalCompositeOperation = "lighter";
  const weight = Math.max(0.4, Math.min(1.15, r / 55));
  for (const s of STRANDS) {
    ctx.beginPath();
    for (let j = 0; j <= 72; j++) {
      const u = (j / 72) * Math.PI * 2;
      const a = u + time * 0.45 + s.phase;
      const rad = r * pulse * (0.6 + 0.3 * Math.cos(u + s.phase * 0.65) + 0.035 * Math.sin(u * 3));
      const x = Math.cos(a) * rad;
      const y = Math.sin(a) * rad * s.tilt;
      const rot = s.a + time * 0.14;
      const px = x * Math.cos(rot) - y * Math.sin(rot);
      const py = x * Math.sin(rot) + y * Math.cos(rot);
      if (j === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = `rgba(255,255,255,${s.alpha})`;
    ctx.lineWidth = weight;
    ctx.stroke();
  }
  const dot = Math.max(0.55, r / 62);
  for (const p of PARTICLES) {
    const a = p.phase + time * p.speed;
    const rad = r * p.orbit;
    const x = Math.cos(a) * rad;
    const y = Math.sin(a) * rad * p.tilt;
    const alpha = still ? 0.62 : 0.28 + 0.46 * (0.5 + 0.5 * Math.sin(time * 1.8 + p.phase));
    ctx.fillStyle = p.tint ? `rgba(62,224,143,${alpha})` : `rgba(255,255,255,${alpha})`;
    ctx.beginPath();
    ctx.arc(x, y, (p.major ? 1.55 : 0.78) * dot, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalCompositeOperation = "source-over";
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.7, 0, Math.PI * 2);
  ctx.strokeStyle = "rgba(255,255,255,.5)";
  ctx.lineWidth = Math.max(0.6, weight);
  ctx.stroke();
  const coreR = r * 0.46;
  const core = ctx.createRadialGradient(0, 0, 0, 0, 0, coreR);
  core.addColorStop(0, "rgba(62,224,143,1)");
  core.addColorStop(0.28, "rgba(62,224,143,.9)");
  core.addColorStop(0.46, "rgba(255,255,255,.96)");
  core.addColorStop(0.7, "rgba(255,255,255,.16)");
  core.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = core;
  ctx.beginPath();
  ctx.arc(0, 0, coreR, 0, Math.PI * 2);
  ctx.fill();
  const pin = Math.max(1.15, r * 0.09);
  ctx.fillStyle = "#3ee08f";
  ctx.beginPath();
  ctx.arc(0, 0, pin, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "rgba(255,255,255,.9)";
  ctx.beginPath();
  ctx.arc(0, 0, pin * 0.42, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

export function NexusEmblem({ size = 26, animated = false }: { size?: number; animated?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let t = animated ? 0 : 1.15;
    let last = 0;
    let frame = 0;

    const draw = (still: boolean) => {
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      canvas.style.width = `${size}px`;
      canvas.style.height = `${size}px`;
      canvas.width = Math.round(size * dpr);
      canvas.height = Math.round(size * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size, size);
      const cx = size / 2;
      const cy = size / 2;
      ctx.save();
      ctx.translate(cx, cy);
      drawNexusMark(ctx, size * 0.24, t, still);
      ctx.restore();
    };

    const tick = (ms: number) => {
      frame = 0;
      const still = !animated || isMotionPaused() || document.hidden;
      if (still) {
        last = 0;
        draw(true);
        return;
      }
      const dt = last ? Math.min((ms - last) / 1000, 0.05) : 0;
      last = ms;
      t += dt;
      draw(false);
      frame = requestAnimationFrame(tick);
    };

    const resume = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      last = 0;
      frame = requestAnimationFrame(tick);
    };
    const unsubscribe = subscribeMotion(resume);
    document.addEventListener("visibilitychange", resume);
    frame = requestAnimationFrame(tick);

    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", resume);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [animated, size]);

  return (
    <canvas
      ref={ref}
      className="nexus-emblem"
      style={{ width: size, height: size }}
      aria-hidden="true"
    />
  );
}
