import { useEffect, useRef } from "react";
import type { BarrierSample, FeedFreshness } from "../types/telemetry";
import { formatMmSigned, formatMw } from "../lib/displayLabels";

interface BarrierStripChartProps {
  history: BarrierSample[];
  latest: BarrierSample | null;
  freshness?: FeedFreshness;
}

const HEIGHT_PX = 78;

export function BarrierStripChart({ history, latest, freshness = "fresh" }: BarrierStripChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const draw = () => {
      const width = Math.max(240, container.clientWidth);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(HEIGHT_PX * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${HEIGHT_PX}px`;

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, HEIGHT_PX);

      const isDark = document.documentElement.classList.contains("dark");
      const bg = isDark ? "#0D1519" : "#F6F8F9";
      const gridColor = isDark ? "rgba(255,255,255,0.06)" : "rgba(15,23,42,0.06)";
      const floorColor = isDark ? "rgba(248,113,113,0.72)" : "rgba(180,35,24,0.72)";
      const dLineColor = isDark ? "#67C4B4" : "#0F766E";
      const hLineColor = isDark ? "#FBBF24" : "#B45309";
      const radiusColor = isDark ? "rgba(148,163,184,0.55)" : "rgba(71,85,105,0.55)";
      const laserColor = isDark ? "rgba(56,189,248,0.22)" : "rgba(14,116,144,0.16)";
      const textColor = isDark ? "rgba(226,232,240,0.75)" : "rgba(30,41,59,0.75)";

      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, HEIGHT_PX);

      const padL = 36;
      const padR = 10;
      const padT = 8;
      const padB = 14;
      const plotW = Math.max(40, width - padL - padR);
      const plotH = HEIGHT_PX - padT - padB;

      // Range: -1 mm .. 9 mm so h(x) around 0 and d(x) around 2..8 mm stay legible
      const minY = -0.5;
      const maxY = 8.5;
      const toY = (mm: number) => {
        const clamped = Math.max(minY, Math.min(maxY, mm));
        return padT + ((maxY - clamped) / (maxY - minY)) * plotH;
      };

      // Subtle grid lines at 0, 2, 4, 6 mm
      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;
      for (const tick of [0, 4, 6]) {
        const y = Math.round(toY(tick)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(width - padR, y);
        ctx.stroke();
      }

      // 2.00 mm Keep-out floor dashed
      const floorY = Math.round(toY(2.0)) + 0.5;
      ctx.save();
      ctx.strokeStyle = floorColor;
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(padL, floorY);
      ctx.lineTo(width - padR, floorY);
      ctx.stroke();
      ctx.restore();

      // Axis labels on left
      ctx.fillStyle = textColor;
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText("6 mm", padL - 5, toY(6));
      ctx.fillStyle = floorColor;
      ctx.fillText("2.0", padL - 5, toY(2.0));
      ctx.fillStyle = textColor;
      ctx.fillText("0.0", padL - 5, toY(0));

      if (history.length >= 2) {
        const count = history.length;
        const stepX = plotW / Math.max(1, count - 1);

        // Laser output bar along bottom band (up to 16 px high, confirmed samples only)
        ctx.fillStyle = laserColor;
        const barW = Math.max(1.5, stepX * 0.9);
        for (let i = 0; i < count; i++) {
          if (history[i].actuator_output_confirmed !== true) continue;
          const mw = Math.max(0, Math.min(1000, history[i].applied_laser_mw));
          if (mw <= 0) continue;
          const x = padL + i * stepX;
          const h = (mw / 1000) * 14;
          ctx.fillRect(x, HEIGHT_PX - padB - h, barW, h);
        }

        // Pulsatile carotid radius R(t) subtle trace
        ctx.beginPath();
        ctx.strokeStyle = radiusColor;
        ctx.lineWidth = 1;
        for (let i = 0; i < count; i++) {
          const x = padL + i * stepX;
          const y = toY(history[i].carotid_radius_mm);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();

        // CBF h(x) trace
        ctx.beginPath();
        ctx.strokeStyle = hLineColor;
        ctx.lineWidth = 1.3;
        for (let i = 0; i < count; i++) {
          const x = padL + i * stepX;
          const y = toY(history[i].cbf_h_mm);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();

        // Primary signed distance d(x,t) trace
        ctx.beginPath();
        ctx.strokeStyle = dLineColor;
        ctx.lineWidth = 2;
        for (let i = 0; i < count; i++) {
          const x = padL + i * stepX;
          const y = toY(history[i].signed_dist_mm);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      } else {
        ctx.fillStyle = textColor;
        ctx.font = '11px system-ui, -apple-system, sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("Waiting for barrier samples...", padL + plotW / 2, HEIGHT_PX / 2);
      }

      ctx.restore();
    };

    draw();
    const ro = new ResizeObserver(() => draw());
    ro.observe(container);
    const mo = new MutationObserver(() => draw());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [history]);

  return (
    <section
      aria-label="10-second barrier and clearance strip chart"
      className="border-t border-[var(--border-line)] bg-[var(--bg-surface)] px-3 py-1.5 shrink-0"
    >
      <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2.5 gap-y-0.5 text-[10.5px] leading-tight text-[var(--text-meta)]">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
          <span className="font-semibold uppercase tracking-[0.06em] text-[var(--text-ink)]">
            10s Barrier Envelope
          </span>
          <span className="inline-flex items-center gap-1 numeral">
            <span className="h-1.5 w-3 rounded-full bg-[#0F766E] dark:bg-[#67C4B4]" />
            d(x): {latest ? formatMmSigned(latest.signed_dist_mm) : "Not sampled"}
          </span>
          <span className="inline-flex items-center gap-1 numeral">
            <span className="h-1.5 w-3 rounded-full bg-[#B45309] dark:bg-[#FBBF24]" />
            h(x): {latest ? formatMmSigned(latest.cbf_h_mm) : "Not sampled"}
          </span>
          <span className="inline-flex items-center gap-1 numeral">
            <span className="h-0.5 w-3 border-t border-dashed border-[#B42318] dark:border-[#F87171]" />
            2.00 mm floor
          </span>
          <span className="hidden sm:inline-flex items-center gap-1 numeral">
            <span className="h-1.5 w-3 rounded-sm bg-[#0E7490]/40 dark:bg-[#38BDF8]/40" />
            R(t): {latest ? `${latest.carotid_radius_mm.toFixed(2)} mm` : "--"} · Laser:{" "}
            {!latest
              ? "Not sampled"
              : freshness !== "fresh" || latest.actuator_output_confirmed !== true
                ? "Unconfirmed"
                : formatMw(latest.applied_laser_mw)}
          </span>
        </div>
        <span className="numeral text-[10px]">
          {history.length} samples (~{((history.length * 33) / 1000).toFixed(1)}s)
        </span>
      </div>
      <div ref={containerRef} className="w-full overflow-hidden rounded border border-[var(--border-line)]">
        <canvas ref={canvasRef} className="block w-full" />
      </div>
    </section>
  );
}
