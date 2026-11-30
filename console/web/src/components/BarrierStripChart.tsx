import { useEffect, useRef } from "react";
import type { BarrierSample, FeedFreshness } from "../types/telemetry";
import { formatMmSigned, formatMw } from "../lib/displayLabels";
import { resolveCanonicalClearance } from "../lib/truthContract";

interface BarrierStripChartProps {
  history: BarrierSample[];
  latest: BarrierSample | null;
  freshness?: FeedFreshness;
}

const HEIGHT_PX = 232;
const WINDOW_MS = 10000;
const GAP_BREAK_MS = 250;

function clampCanvasX(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

export function BarrierStripChart({ history, latest, freshness = "fresh" }: BarrierStripChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const draw = () => {
      const width = Math.max(280, container.clientWidth);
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
      const bg = isDark ? "#0C1217" : "#FAFBF9";
      const laneDivider = isDark ? "rgba(255,255,255,0.20)" : "rgba(17,19,24,0.16)";
      const gridColor = isDark ? "rgba(255,255,255,0.13)" : "rgba(15,23,42,0.08)";
      const gapShade = isDark ? "rgba(148,163,184,0.16)" : "rgba(100,116,139,0.14)";
      const gapBorder = isDark ? "rgba(148,163,184,0.40)" : "rgba(71,85,105,0.34)";
      const gapHatch = isDark ? "rgba(148,163,184,0.28)" : "rgba(71,85,105,0.24)";
      const floorColor = isDark ? "rgba(248,113,113,0.92)" : "rgba(153,27,27,0.90)";
      const breachFill = isDark ? "rgba(248,113,113,0.14)" : "rgba(153,27,27,0.10)";
      const dLineColor = isDark ? "#67C4B4" : "#0F5E54";
      const hLineColor = isDark ? "#E0AE58" : "#8A4F00";
      const radiusColor = isDark ? "rgba(203,213,225,0.85)" : "rgba(71,85,105,0.85)";
      const laserColor = isDark ? "#38BDF8" : "#0369A1";
      const epochMarkerColor = isDark ? "#79BCC8" : "#0E6E86";
      const axisStroke = isDark ? "rgba(226,232,240,0.44)" : "rgba(17,19,24,0.34)";
      const textColor = isDark ? "rgba(226,232,240,0.92)" : "rgba(30,41,59,0.90)";
      const laneTagColor = isDark ? "rgba(226,232,240,0.86)" : "rgba(30,41,59,0.84)";

      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, HEIGHT_PX);

      const padL = 90;
      const padR = 14;
      const plotW = Math.max(40, width - padL - padR);

      // Dedicated top epoch band (y=2..19), plus separated tracks & 16px inter-track gutters
      // Lane 1: Clearance d(x) & Vessel R(t) ref on [1.5, 6.5] mm
      const l1Top = 22;
      const l1H = 52;
      const toY1 = (mm: number) => l1Top + ((6.5 - Math.max(1.5, Math.min(6.5, mm))) / 5.0) * l1H;

      // Lane 2: Margin h(x) on [-0.25, +1.25] mm (36 px/mm gives clear floor separation; >+1.25 dashed)
      const l2Top = 90;
      const l2H = 54;
      const toY2 = (mm: number) => l2Top + ((1.25 - Math.max(-0.25, Math.min(1.25, mm))) / 1.5) * l2H;

      // Lane 3: Confirmed Laser [0, 1000] mW
      const l3Top = 160;
      const l3H = 44;
      const axisY = l3Top + l3H;

      // Vertical grid ticks at -10s, -7.5s, -5s, -2.5s, Now
      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;
      for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
        const x = Math.round(padL + frac * plotW) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, l1Top);
        ctx.lineTo(x, axisY);
        ctx.stroke();
      }

      for (const tick of [4.0, 6.5]) {
        const y = Math.round(toY1(tick)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.stroke();
      }
      for (const tick of [0.5, 1.0, 1.25]) {
        const y = Math.round(toY2(tick)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.stroke();
      }

      // Faint dashed 1000 mW reference guide across Lane 3 + left axis tick stubs at 1000 and 0
      const laserTopY = l3Top + 4;
      ctx.save();
      ctx.strokeStyle = gridColor;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(padL, Math.round(laserTopY) + 0.5);
      ctx.lineTo(padL + plotW, Math.round(laserTopY) + 0.5);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = axisStroke;
      ctx.beginPath();
      ctx.moveTo(padL - 4, Math.round(laserTopY) + 0.5);
      ctx.lineTo(padL, Math.round(laserTopY) + 0.5);
      ctx.moveTo(padL - 4, axisY + 0.5);
      ctx.lineTo(padL, axisY + 0.5);
      ctx.stroke();
      ctx.restore();

      // Full-width crisp 1px dividers inside 16px gutters separating the 3 lanes
      ctx.strokeStyle = laneDivider;
      ctx.beginPath();
      ctx.moveTo(0, 82.5);
      ctx.lineTo(width, 82.5);
      ctx.moveTo(0, 152.5);
      ctx.lineTo(width, 152.5);
      ctx.stroke();

      // Lane 1: 2.00 mm keep-out floor coordinates
      const floorY = Math.round(toY1(2.0)) + 0.5;

      // Lane 2: h < 0 breach tint + 0.00 mm boundary datum
      const zeroY = Math.round(toY2(0.0)) + 0.5;
      ctx.fillStyle = breachFill;
      ctx.fillRect(padL, zeroY, plotW, l2Top + l2H - zeroY);

      // Two-column left gutter: x=6 series name (no tick collision), x=padL-7 well-spaced numeric bounds
      ctx.textBaseline = "middle";

      // Lane 1 gutter
      ctx.textAlign = "left";
      ctx.fillStyle = laneTagColor;
      ctx.font = '600 10px "Geist Mono", ui-monospace, monospace';
      ctx.fillText("d(x) mm", 6, l1Top + l1H * 0.5);
      ctx.textAlign = "right";
      ctx.font = '10.5px "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = textColor;
      ctx.fillText("6.5", padL - 7, l1Top + 4);
      ctx.fillStyle = floorColor;
      ctx.fillText("2.0", padL - 7, floorY);

      // Lane 2 gutter
      ctx.textAlign = "left";
      ctx.fillStyle = laneTagColor;
      ctx.font = '600 10px "Geist Mono", ui-monospace, monospace';
      ctx.fillText("h(x) mm", 6, l2Top + l2H * 0.5);
      ctx.textAlign = "right";
      ctx.font = '10.5px "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = textColor;
      ctx.fillText("+1.25", padL - 7, l2Top + 4);
      ctx.fillStyle = floorColor;
      ctx.fillText("0.0", padL - 7, zeroY);

      // Lane 3 gutter
      ctx.textAlign = "left";
      ctx.fillStyle = laneTagColor;
      ctx.font = '600 10px "Geist Mono", ui-monospace, monospace';
      ctx.fillText("Laser mW", 6, l3Top + l3H * 0.5);
      ctx.textAlign = "right";
      ctx.font = '10.5px "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = textColor;
      ctx.fillText("1000", padL - 7, laserTopY);
      ctx.fillText("0", padL - 7, axisY - 2);

      // Continuous X-axis baseline with 4px downward tick marks
      ctx.strokeStyle = axisStroke;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, axisY + 0.5);
      ctx.lineTo(padL + plotW, axisY + 0.5);
      for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
        const x = Math.round(padL + frac * plotW) + 0.5;
        ctx.moveTo(x, axisY + 0.5);
        ctx.lineTo(x, axisY + 4.5);
      }
      ctx.stroke();

      ctx.fillStyle = textColor;
      ctx.textBaseline = "top";
      ctx.textAlign = "left";
      ctx.fillText("-10s", padL, axisY + 7);
      ctx.textAlign = "center";
      ctx.fillText("-7.5s", padL + plotW * 0.25, axisY + 7);
      ctx.fillText("-5s", padL + plotW * 0.5, axisY + 7);
      ctx.fillText("-2.5s", padL + plotW * 0.75, axisY + 7);
      ctx.textAlign = "right";
      ctx.fillText("Now", padL + plotW, axisY + 7);

      const refSample = latest ?? (history.length > 0 ? history[history.length - 1] : null);
      if (history.length >= 2 && refSample) {
        const nowTimeMs = refSample.rx_ms ?? refSample.elapsed_ms;
        const startWindowMs = nowTimeMs - WINDOW_MS;
        let firstIdx = history.findIndex((s) => (s.rx_ms ?? s.elapsed_ms) >= startWindowMs);
        if (firstIdx < 0) firstIdx = history.length;
        else if (firstIdx > 0) firstIdx -= 1;
        const win = history.slice(firstIdx);

        const toX = (s: BarrierSample) => {
          const t = s.rx_ms ?? s.elapsed_ms;
          return padL + ((t - startWindowMs) / WINDOW_MS) * plotW;
        };

        const isGapAfterPrev = (i: number): boolean => {
          if (i <= 0) return true;
          const prev = win[i - 1];
          const curr = win[i];
          const rxDelta =
            curr.rx_ms !== undefined && prev.rx_ms !== undefined
              ? curr.rx_ms - prev.rx_ms
              : curr.elapsed_ms - prev.elapsed_ms;
          const elapsedDelta = curr.elapsed_ms - prev.elapsed_ms;
          return rxDelta > GAP_BREAK_MS || elapsedDelta > GAP_BREAK_MS || elapsedDelta < 0;
        };

        // Strict plot-area clipping (including top y=2..18 annotation gutter for [E#] badges)
        ctx.save();
        ctx.beginPath();
        ctx.rect(padL, 2, plotW, axisY - 2);
        ctx.clip();

        const drawGapBand = (xStart: number, xEnd: number) => {
          const wBand = xEnd - xStart;
          if (wBand <= 2) return;
          ctx.save();
          ctx.beginPath();
          ctx.rect(xStart, l1Top, wBand, axisY - l1Top);
          ctx.clip();
          ctx.fillStyle = gapShade;
          ctx.fillRect(xStart, l1Top, wBand, axisY - l1Top);
          ctx.strokeStyle = gapHatch;
          ctx.lineWidth = 1;
          const totalH = axisY - l1Top;
          for (let hx = xStart - totalH; hx < xEnd + totalH; hx += 8) {
            ctx.beginPath();
            ctx.moveTo(hx, axisY);
            ctx.lineTo(hx + totalH, l1Top);
            ctx.stroke();
          }
          ctx.restore();
          ctx.strokeStyle = gapBorder;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(xStart + 0.5, l1Top);
          ctx.lineTo(xStart + 0.5, axisY);
          ctx.moveTo(xEnd + 0.5, l1Top);
          ctx.lineTo(xEnd + 0.5, axisY);
          ctx.stroke();
        };

        // Pre-session unfilled buffer rendered as flat recessed backdrop + SESSION START hairline (never Gap hatch!)
        if (win.length > 0) {
          const xBoot = Math.min(padL + plotW, Math.max(padL, toX(win[0])));
          if (xBoot - padL > 3) {
            ctx.save();
            ctx.fillStyle = isDark ? "rgba(148,163,184,0.06)" : "rgba(15,23,42,0.045)";
            ctx.fillRect(padL, l1Top, xBoot - padL, axisY - l1Top);
            ctx.strokeStyle = gapBorder;
            ctx.setLineDash([2, 3]);
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(Math.round(xBoot) + 0.5, l1Top);
            ctx.lineTo(Math.round(xBoot) + 0.5, axisY);
            ctx.stroke();
            ctx.setLineDash([]);
            if (xBoot - padL >= 94) {
              ctx.fillStyle = isDark ? "rgba(203,213,225,0.82)" : "rgba(51,65,85,0.85)";
              ctx.font = '500 9.5px "Geist Mono", ui-monospace, monospace';
              ctx.textAlign = "left";
              ctx.textBaseline = "top";
              ctx.fillText("Pre-stream (no samples)", padL + 6, l1Top + 6);
            }
            ctx.restore();
          }
        }
        for (let i = 1; i < win.length; i++) {
          if (isGapAfterPrev(i)) {
            const x0 = Math.max(padL, toX(win[i - 1]));
            const x1 = Math.min(padL + plotW, toX(win[i]));
            drawGapBand(x0, x1);
          }
        }

        // High-contrast vertical epoch markers extending all the way through Laser mW
        ctx.save();
        ctx.font = '700 10px "Geist Mono", ui-monospace, monospace';
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        for (let i = 1; i < win.length; i++) {
          const prevEpoch = win[i - 1].authority_epoch;
          const currEpoch = win[i].authority_epoch;
          if (
            prevEpoch !== undefined &&
            currEpoch !== undefined &&
            prevEpoch !== currEpoch
          ) {
            const x = Math.round(toX(win[i])) + 0.5;
            const isHeldEpoch =
              win[i].motion_mode === "MOTION_INHIBITED" ||
              win[i].infeasible_hold ||
              (currEpoch > prevEpoch &&
                win[i].applied_laser_mw === 0 &&
                win[i - 1].applied_laser_mw > 0);
            const markerStroke = isHeldEpoch
              ? isDark
                ? "#F87171"
                : "#DC2626"
              : epochMarkerColor;
            const markerLabel = isHeldEpoch ? `E${currEpoch} HELD` : `E${currEpoch}`;
            ctx.strokeStyle = markerStroke;
            ctx.lineWidth = 1.25;
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            ctx.moveTo(x, l1Top);
            ctx.lineTo(x, axisY);
            ctx.stroke();
            ctx.setLineDash([]);
            const lw = ctx.measureText(markerLabel).width + 10;
            const px = Math.min(padL + plotW - lw - 2, x + 3);
            ctx.fillStyle = bg;
            ctx.fillRect(px, 3, lw, 15);
            ctx.strokeStyle = markerStroke;
            ctx.lineWidth = 1.25;
            ctx.strokeRect(px + 0.5, 3.5, lw - 1, 14);
            ctx.fillStyle = markerStroke;
            ctx.fillText(markerLabel, px + 5, 10.5);
          }
        }
        ctx.restore();

        // Dedicated Lane 3: Thin top UNCONF status ribbon (never full 1000 mW amplitude!) + confirmed 0 mW baseline at axisY
        const ribbonFill = isDark ? "rgba(167, 139, 250, 0.34)" : "rgba(124, 58, 237, 0.24)";
        const ribbonBorder = isDark ? "rgba(167, 139, 250, 0.85)" : "rgba(109, 40, 217, 0.72)";
        const drawUnconfSpan = (xA: number, xB: number) => {
          const wU = Math.max(3, xB - xA);
          const yRibbon = l3Top + 1;
          const hRibbon = 6;
          ctx.save();
          // Thin 6px top status strip only (leaves 0..1000 mW power field clearly unpowered)
          ctx.fillStyle = ribbonFill;
          ctx.fillRect(xA, yRibbon, wU, hRibbon);
          ctx.strokeStyle = ribbonBorder;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(xA, yRibbon + hRibbon + 0.5);
          ctx.lineTo(xB, yRibbon + hRibbon + 0.5);
          ctx.stroke();
          // Subtle dashed baseline along axisY showing unconfirmed zero-power gap
          ctx.strokeStyle = isDark ? "rgba(167, 139, 250, 0.55)" : "rgba(109, 40, 217, 0.48)";
          ctx.lineWidth = 1.4;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(xA, axisY - 0.5);
          ctx.lineTo(xB, axisY - 0.5);
          ctx.stroke();
          ctx.setLineDash([]);
          if (wU >= 40) {
            const pillTxt = "UNCONF";
            ctx.font = '700 9px "Geist Mono", ui-monospace, monospace';
            const pw = ctx.measureText(pillTxt).width + 8;
            const pxU = xA + (wU - pw) * 0.5;
            const pyU = l3Top + 11;
            ctx.fillStyle = isDark ? "#3B285C" : "#EDE9FE";
            ctx.strokeStyle = ribbonBorder;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(pxU, pyU, pw, 14, 3);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = isDark ? "#EDE9FE" : "#5B21B6";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(pillTxt, xA + wU * 0.5, pyU + 7);
          }
          ctx.restore();
        };

        let unconfStartX: number | null = null;
        let unconfEndX = 0;
        for (let i = 0; i < win.length; i++) {
          const s = win[i];
          const isUnconf = s.actuator_output_confirmed !== true;
          const x = toX(s);
          if (isUnconf && (unconfStartX === null || isGapAfterPrev(i))) {
            if (unconfStartX !== null) drawUnconfSpan(unconfStartX, unconfEndX);
            unconfStartX = x;
            unconfEndX = x;
          } else if (isUnconf) {
            unconfEndX = x;
          } else if (unconfStartX !== null) {
            drawUnconfSpan(unconfStartX, Math.max(x, unconfEndX));
            unconfStartX = null;
          }
        }
        if (unconfStartX !== null) {
          drawUnconfSpan(unconfStartX, unconfEndX);
        }

        ctx.save();
        ctx.strokeStyle = isDark ? "rgba(56, 189, 248, 0.78)" : "rgba(3, 105, 161, 0.72)";
        ctx.lineWidth = 1.8;
        let zeroSeg = false;
        for (let i = 0; i < win.length; i++) {
          const s = win[i];
          const confirmedZero = s.actuator_output_confirmed === true && s.applied_laser_mw <= 0;
          if (!confirmedZero || i === 0 || isGapAfterPrev(i)) {
            if (zeroSeg) {
              ctx.stroke();
              zeroSeg = false;
            }
          }
          if (confirmedZero) {
            const x = toX(s);
            if (!zeroSeg) {
              ctx.beginPath();
              ctx.moveTo(x, axisY - 0.5);
              zeroSeg = true;
            } else {
              ctx.lineTo(x, axisY - 0.5);
            }
          }
        }
        if (zeroSeg) ctx.stroke();
        ctx.restore();

        ctx.fillStyle = laserColor;
        const barW = Math.max(2, plotW / 240);
        for (let i = 0; i < win.length; i++) {
          const s = win[i];
          if (s.actuator_output_confirmed !== true) continue;
          const mw = Math.max(0, Math.min(1000, s.applied_laser_mw));
          if (mw <= 0) continue;
          const x = toX(s);
          const hPx = Math.max(3, (mw / 1000) * (l3H - 4));
          ctx.fillRect(x - barW * 0.5, axisY - hPx, barW, hPx);
        }

        // Strict break-on-gap line renderer with background halo so traces stay legible near floor lines
        const drawTrace = (
          color: string,
          lineW: number,
          dash: number[],
          getY: (s: BarrierSample) => number,
          halo = false,
          ceilMax?: number,
          getVal?: (s: BarrierSample) => number
        ) => {
          const renderPass = (passColor: string, passW: number, passDash: number[], onlyClamped: boolean) => {
            ctx.save();
            ctx.strokeStyle = passColor;
            ctx.lineWidth = passW;
            if (passDash.length > 0) ctx.setLineDash(passDash);
            let segOpen = false;
            for (let i = 0; i < win.length; i++) {
              const s = win[i];
              const clamped = ceilMax !== undefined && getVal !== undefined && getVal(s) > ceilMax;
              if (clamped !== onlyClamped) {
                if (segOpen) {
                  ctx.stroke();
                  segOpen = false;
                }
                continue;
              }
              const x = toX(s);
              const y = getY(s);
              if (i === 0 || isGapAfterPrev(i) || !segOpen) {
                if (segOpen) ctx.stroke();
                ctx.beginPath();
                ctx.moveTo(x, y);
                segOpen = true;
              } else {
                ctx.lineTo(x, y);
              }
            }
            if (segOpen) ctx.stroke();
            ctx.restore();
          };
          if (halo) renderPass(bg, lineW + 1.6, [], false);
          renderPass(color, lineW, dash, false);
          if (ceilMax !== undefined && getVal !== undefined) {
            renderPass(color, lineW, [3, 3], true);
          }
        };

        drawTrace(radiusColor, 1.35, [4, 3], (s) => toY1(s.carotid_radius_mm));
        drawTrace(dLineColor, 1.9, [], (s) => toY1(s.signed_dist_mm), true, 6.5, (s) => s.signed_dist_mm);
        drawTrace(hLineColor, 1.9, [], (s) => toY2(s.cbf_h_mm), true, 1.25, (s) => s.cbf_h_mm);

        // Draw 2.00 mm floor and 0.00 mm datum ABOVE traces so contact against threshold stays crisp & never vanishes
        ctx.save();
        ctx.strokeStyle = floorColor;
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(padL, floorY);
        ctx.lineTo(padL + plotW, floorY);
        ctx.moveTo(padL, zeroY);
        ctx.lineTo(padL + plotW, zeroY);
        ctx.stroke();
        ctx.restore();

        // Compact ceiling indicator when visible trace exceeds +1.25 mm high-res band
        if (win.some((s) => s.cbf_h_mm > 1.25)) {
          ctx.fillStyle = hLineColor;
          ctx.font = '600 9px "Geist Mono", ui-monospace, monospace';
          ctx.textAlign = "left";
          ctx.textBaseline = "top";
          ctx.fillText(">+1.25 (dashed)", padL + 4, l2Top + 2);
        }

        // Pin min h(x) diamond & masked numeric pill inside Lane 2 so gridlines never strike through text
        let minSampleIdx = -1;
        let minSampleVal = Infinity;
        for (let i = 0; i < win.length; i++) {
          if (Number.isFinite(win[i].cbf_h_mm) && win[i].cbf_h_mm < minSampleVal) {
            minSampleVal = win[i].cbf_h_mm;
            minSampleIdx = i;
          }
        }
        if (minSampleIdx >= 0 && minSampleVal <= 0.35) {
          const mx = clampCanvasX(toX(win[minSampleIdx]), padL + 6, padL + plotW - 6);
          const my = toY2(minSampleVal);
          ctx.save();
          ctx.fillStyle = minSampleVal < 0 ? floorColor : hLineColor;
          ctx.strokeStyle = bg;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(mx, my - 4);
          ctx.lineTo(mx + 4, my);
          ctx.lineTo(mx, my + 4);
          ctx.lineTo(mx - 4, my);
          ctx.closePath();
          ctx.stroke();
          ctx.fill();
          const minTxt = `min ${formatMmSigned(minSampleVal)}`;
          ctx.font = '600 9.5px "Geist Mono", ui-monospace, monospace';
          const twM = ctx.measureText(minTxt).width + 6;
          const thM = 13;
          const placeRight = mx <= padL + plotW - 84;
          const rxM = placeRight ? mx + 5 : mx - 5 - twM;
          const ryM = Math.max(l2Top + 2, my - thM - 3);
          ctx.fillStyle = bg;
          ctx.beginPath();
          ctx.roundRect(rxM, ryM, twM, thM, 3);
          ctx.fill();
          ctx.fillStyle = minSampleVal < 0 ? floorColor : hLineColor;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(minTxt, rxM + 3, ryM + thM * 0.5);
          ctx.restore();
        }

        ctx.restore();
      } else {
        // Draw floor & zero datum lines while waiting
        ctx.save();
        ctx.strokeStyle = floorColor;
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(padL, floorY);
        ctx.lineTo(padL + plotW, floorY);
        ctx.moveTo(padL, zeroY);
        ctx.lineTo(padL + plotW, zeroY);
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = textColor;
        ctx.font = '11px system-ui, -apple-system, sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("Waiting for barrier samples...", padL + plotW / 2, (l1Top + l2Top + l2H) / 2);
      }

      ctx.save();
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
  }, [history, latest]);

  // Compute gap count over visible samples inside 10s window (~300 nominal @ 30 Hz)
  const nowTimeMs = latest ? (latest.rx_ms ?? latest.elapsed_ms) : 0;
  const startWindowMs = nowTimeMs - WINDOW_MS;
  const visibleWin = latest
    ? history.filter((s) => (s.rx_ms ?? s.elapsed_ms) >= startWindowMs)
    : [];
  const visibleCount = visibleWin.length;
  let gapCount = 0;
  let unconfCount = 0;
  for (let i = 0; i < visibleWin.length; i++) {
    const curr = visibleWin[i];
    if (i > 0) {
      const prev = visibleWin[i - 1];
      const rxDelta = (curr.rx_ms ?? curr.elapsed_ms) - (prev.rx_ms ?? prev.elapsed_ms);
      if (rxDelta > GAP_BREAK_MS) {
        gapCount += 1;
      }
      if (curr.actuator_output_confirmed !== true && prev.actuator_output_confirmed === true) {
        unconfCount += 1;
      }
    } else if (curr.actuator_output_confirmed !== true) {
      unconfCount += 1;
    }
  }
  const populatedSec =
    visibleWin.length >= 2
      ? Math.min(
          10.0,
          Math.max(
            0.1,
            ((visibleWin[visibleWin.length - 1].rx_ms ?? visibleWin[visibleWin.length - 1].elapsed_ms) -
              (visibleWin[0].rx_ms ?? visibleWin[0].elapsed_ms)) /
              1000
          )
        )
      : 0;
  const obsHz = visibleWin.length >= 2 ? Math.round(visibleCount / populatedSec) : 0;
  const latestCanon = resolveCanonicalClearance(latest);

  return (
    <section
      aria-label="10-second barrier and clearance strip chart"
      className="border-t border-[var(--border-line)] bg-[var(--bg-surface)] px-3 py-1.5 shrink-0"
    >
      <div className="mb-1 flex flex-col gap-0.5 text-[11px] leading-tight text-[var(--text-meta)]">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold uppercase tracking-[0.06em] text-[var(--text-ink)] whitespace-nowrap">
            10s Barrier Envelope
          </span>
          <span className="numeral-optical text-[11px] whitespace-nowrap">
            {visibleCount} samples ({obsHz > 0 ? `~${obsHz} Hz telemetry · ` : ""}
            {populatedSec < 9.5 ? `${populatedSec.toFixed(1)}s / 10s` : "10.0s window"} ·{" "}
            {gapCount === 1 ? "1 stream gap" : `${gapCount} stream gaps`}
            {unconfCount > 0 ? ` · ${unconfCount} unconf` : ""})
          </span>
        </div>
        <div className="flex flex-nowrap overflow-hidden items-center gap-x-2 text-[10.5px]">
          <span className="inline-flex items-center gap-1 numeral whitespace-nowrap">
            <span className="h-2 w-2 rounded-full bg-[#0F5E54] dark:bg-[#67C4B4]" />
            <span>d(x) {Number.isFinite(latestCanon.dMm) ? `${latestCanon.dMm.toFixed(2)} mm` : "N/A"}</span>
          </span>
          <span className="inline-flex items-center gap-1 numeral whitespace-nowrap">
            <span className="h-2 w-2 rounded-full bg-[#8A4F00] dark:bg-[#E0AE58]" />
            <span>h(x) {Number.isFinite(latestCanon.hMm) ? formatMmSigned(latestCanon.hMm) : "N/A"}</span>
          </span>
          <span className="inline-flex items-center gap-1 numeral whitespace-nowrap">
            <span className="h-0.5 w-[18px] border-t-2 border-dashed border-[#DC2626] dark:border-[#F87171]" />
            <span>Floor 2.00</span>
          </span>
          <span className="hidden sm:inline-flex items-center gap-1 numeral whitespace-nowrap">
            <span className="h-0.5 w-[18px] border-t-2 border-dashed border-[#64748B] dark:border-[#CBD5E1]" />
            <span>R(t) {latest ? `${latest.carotid_radius_mm.toFixed(2)} mm` : "N/A"}</span>
          </span>
          <span className="hidden sm:inline-flex items-center gap-1 numeral whitespace-nowrap">
            <span className="h-2 w-2 rounded-xs bg-[#0369A1] dark:bg-[#38BDF8]" />
            <span>
              Laser now{" "}
              {!latest
                ? "N/A"
                : freshness !== "fresh" || latest.actuator_output_confirmed !== true
                  ? "Unconf"
                  : formatMw(latest.applied_laser_mw)}
            </span>
          </span>
          <span className="hidden md:inline-flex items-center gap-1 numeral-optical whitespace-nowrap">
            <span
              className="h-2.5 w-2.5 rounded-xs border border-[#475569] dark:border-[#94A3B8]"
              style={{
                background:
                  "repeating-linear-gradient(-45deg, rgba(100,116,139,0.38) 0 2px, rgba(100,116,139,0.10) 2px 4px)",
              }}
            />
            <span>Gap &gt;250ms</span>
          </span>
          <span className="hidden lg:inline-flex items-center gap-1 numeral-optical whitespace-nowrap">
            <span className="h-2.5 w-2.5 rounded-xs border border-[#7C3AED] dark:border-[#A78BFA] bg-[#7C3AED]/25 dark:bg-[#A78BFA]/30" />
            <span>Unconf</span>
          </span>
        </div>
      </div>
      <div ref={containerRef} className="w-full overflow-hidden rounded border border-[var(--border-line)]">
        <canvas ref={canvasRef} className="block w-full" />
      </div>
    </section>
  );
}
