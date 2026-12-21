"use client";

import { useEffect, useRef } from "react";

type Vec = { x: number; y: number; z: number };

const NODES = 24;
const RADIUS = 28;
const FOCAL = 220;

function fibonacci(): Vec[] {
  const points: Vec[] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < NODES; i += 1) {
    const y = 1 - (i / (NODES - 1)) * 2;
    const radius = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    points.push({ x: Math.cos(theta) * radius, y, z: Math.sin(theta) * radius });
  }
  return points;
}

function edges(points: Vec[]): [number, number][] {
  const links: [number, number][] = [];
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      const dx = points[i].x - points[j].x;
      const dy = points[i].y - points[j].y;
      const dz = points[i].z - points[j].z;
      if (dx * dx + dy * dy + dz * dz < 0.55) links.push([i, j]);
    }
  }
  return links;
}

function rotate(point: Vec, yaw: number, pitch: number): Vec {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const x1 = point.x * cy + point.z * sy;
  const z1 = -point.x * sy + point.z * cy;
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  return { x: x1, y: point.y * cp - z1 * sp, z: point.y * sp + z1 * cp };
}

function project(point: Vec, cx: number, cy: number): { x: number; y: number; z: number; scale: number } {
  const scale = FOCAL / (FOCAL + point.z * RADIUS);
  return { x: cx + point.x * RADIUS * scale, y: cy + point.y * RADIUS * scale, z: point.z, scale };
}

const SPHERE = fibonacci();
const LINKS = edges(SPHERE);
const ORBITS = [
  { tilt: 0.72, spin: 0.18, rx: 100, ry: 46 },
  { tilt: 0.72 + (2 * Math.PI) / 3, spin: 0.18 + (2 * Math.PI) / 3, rx: 100, ry: 46 },
  { tilt: 0.72 + (4 * Math.PI) / 3, spin: 0.18 + (4 * Math.PI) / 3, rx: 100, ry: 46 },
];

export function Nebula() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let yaw = 0.55;
    let pitch = 0.42;
    let targetYaw = yaw;
    let targetPitch = pitch;
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    let frame = 0;
    let raf = 0;

    const onDown = (event: PointerEvent) => {
      if (reduce) return;
      dragging = true;
      lastX = event.clientX;
      lastY = event.clientY;
      canvas.setPointerCapture(event.pointerId);
    };
    const onMove = (event: PointerEvent) => {
      if (!dragging || reduce) return;
      targetYaw += (event.clientX - lastX) * 0.01;
      targetPitch = Math.max(-0.9, Math.min(0.9, targetPitch + (event.clientY - lastY) * 0.01));
      lastX = event.clientX;
      lastY = event.clientY;
    };
    const onUp = () => {
      dragging = false;
    };
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", onUp);

    const draw = () => {
      const size = canvas.clientWidth;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(size * dpr)) {
        canvas.width = Math.round(size * dpr);
        canvas.height = Math.round(size * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size, size);
      const dark = document.documentElement.dataset.theme === "dark";
      const ink = dark ? "236,236,240" : "23,23,23";
      const emerald = dark ? "#34d399" : "#22a35a";
      const cx = size / 2;
      const cy = size / 2;

      if (!reduce) {
        if (!dragging) targetYaw += 0.004;
        yaw += (targetYaw - yaw) * 0.12;
        pitch += (targetPitch - pitch) * 0.12;
      }

      const orbitPoint = (orbit: (typeof ORBITS)[number], t: number, offset: number): Vec => {
        const x = Math.cos(t) * (orbit.rx + offset);
        const y = Math.sin(t) * (orbit.ry + offset * 0.4);
        const tilted = { x, y: y * Math.cos(orbit.tilt) - 0 * Math.sin(orbit.tilt), z: y * Math.sin(orbit.tilt) };
        const spun = {
          x: tilted.x * Math.cos(orbit.spin) + tilted.z * Math.sin(orbit.spin),
          y: tilted.y,
          z: -tilted.x * Math.sin(orbit.spin) + tilted.z * Math.cos(orbit.spin),
        };
        return rotate({ x: spun.x / RADIUS, y: spun.y / RADIUS, z: spun.z / RADIUS }, yaw, pitch);
      };

      const drawOrbit = (front: boolean) => {
        ORBITS.forEach((orbit, orbitIndex) => {
          for (const offset of [-1.4, 1.4]) {
            ctx.beginPath();
            let started = false;
            for (let step = 0; step <= 72; step += 1) {
              const point = project(orbitPoint(orbit, (step / 72) * Math.PI * 2, offset), cx, cy);
              const visible = front ? point.z >= 0 : point.z < 0;
              if (!visible) {
                started = false;
                continue;
              }
              if (!started) {
                ctx.moveTo(point.x, point.y);
                started = true;
              } else ctx.lineTo(point.x, point.y);
            }
            ctx.strokeStyle = `rgba(${ink},${front ? 0.42 : 0.16})`;
            ctx.lineWidth = 1;
            ctx.stroke();
          }
          const electronT = (reduce ? 0.8 : frame / 70) + orbitIndex * 1.7;
          const electron = project(orbitPoint(orbit, electronT, 0), cx, cy);
          if ((front && electron.z >= 0) || (!front && electron.z < 0)) {
            ctx.fillStyle = orbitIndex === 0 ? emerald : `rgba(${ink},0.9)`;
            ctx.beginPath();
            ctx.arc(electron.x, electron.y, 2.2, 0, Math.PI * 2);
            ctx.fill();
          }
        });
      };

      drawOrbit(false);

      const projected = SPHERE.map((point) => project(rotate(point, yaw, pitch), cx, cy));
      for (const [a, b] of LINKS) {
        const depth = (projected[a].z + projected[b].z) / 2;
        ctx.strokeStyle = `rgba(${ink},${0.18 + (depth + 1) * 0.22})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(projected[a].x, projected[a].y);
        ctx.lineTo(projected[b].x, projected[b].y);
        ctx.stroke();
      }
      projected
        .map((point, index) => ({ point, index }))
        .sort((a, b) => a.point.z - b.point.z)
        .forEach(({ point, index }) => {
          ctx.fillStyle = index % 8 === 0 ? emerald : `rgba(${ink},${0.35 + (point.z + 1) * 0.3})`;
          ctx.beginPath();
          ctx.arc(point.x, point.y, 1.5 * point.scale, 0, Math.PI * 2);
          ctx.fill();
        });

      drawOrbit(true);
      frame += 1;
      if (!reduce) raf = requestAnimationFrame(draw);
    };

    draw();
    const theme = new MutationObserver(() => {
      if (reduce) draw();
    });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      cancelAnimationFrame(raf);
      theme.disconnect();
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onUp);
    };
  }, []);

  return <canvas ref={ref} className="nebula" aria-label="Shared brain atom" />;
}
