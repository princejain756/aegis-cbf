import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AegisTelemetrySnapshot,
  FeedFreshness,
  OperatorAuthorityPhase,
} from "../types/telemetry";
import { STAGE_CALIBRATION, sampleVesselBoundsAtXNorm } from "../lib/stageCalibration";
import {
  formatViewportWitnessLabel,
  isAuthorityArmed,
  resolveAuthorityPresentation,
  resolveCanonicalClearance,
} from "../lib/truthContract";

interface SurgicalViewportProps {
  snapshot: AegisTelemetrySnapshot | null;
  trail: [number, number, number][];
  freshness: FeedFreshness;
  authorityPhase: OperatorAuthorityPhase;
  theme: "light" | "dark";
  drawerOpen: boolean;
  onSetTarget: (x: number, y: number, z: number) => void;
}

interface StageRect {
  vw: number;
  vh: number;
  drawW: number;
  drawH: number;
  offsetX: number;
  offsetY: number;
  scale: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function mmToScreen(
  xMm: number,
  yMm: number,
  carotidRadiusMm: number,
  rect: StageRect
): { x: number; y: number } {
  const { drawW, drawH, offsetX, offsetY, scale } = rect;
  const { pxPerMm, mmXSpan } = STAGE_CALIBRATION;
  const xNorm = clamp(0.5 + (xMm / mmXSpan) * 0.56, 0.21, 0.79);
  const { topYNorm } = sampleVesselBoundsAtXNorm(xNorm);
  const pulsePx = (carotidRadiusMm - 3.2) * pxPerMm;
  const wallTopY = offsetY + (topYNorm * STAGE_CALIBRATION.naturalHeight - pulsePx) * scale;
  const clearanceMm = yMm - carotidRadiusMm;
  const x = offsetX + xNorm * drawW;
  const y = clamp(wallTopY - clearanceMm * pxPerMm * scale, offsetY + 26, offsetY + drawH - 28);
  return { x, y };
}

function screenToMm(
  clientX: number,
  clientY: number,
  containerRect: DOMRect,
  carotidRadiusMm: number,
  rect: StageRect
): { xMm: number; yMm: number } {
  const sx = clientX - containerRect.left;
  const sy = clientY - containerRect.top;
  const { drawW, offsetX, offsetY, scale } = rect;
  const { pxPerMm, mmXSpan } = STAGE_CALIBRATION;

  const xNorm = clamp((sx - offsetX) / Math.max(1, drawW), 0.22, 0.78);
  const xMm = ((xNorm - 0.5) / 0.56) * mmXSpan;
  const { topYNorm } = sampleVesselBoundsAtXNorm(xNorm);
  const pulsePx = (carotidRadiusMm - 3.2) * pxPerMm;
  const wallTopY = offsetY + (topYNorm * STAGE_CALIBRATION.naturalHeight - pulsePx) * scale;
  const clearanceMm = (wallTopY - sy) / Math.max(0.1, pxPerMm * scale);
  const yMm = clamp(carotidRadiusMm + clearanceMm, -2.0, 11.5);
  return {
    xMm: Number(xMm.toFixed(2)),
    yMm: Number(yMm.toFixed(2)),
  };
}

function drawArrow(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: string,
  width: number,
  dashed: boolean,
  openHead = false,
  headLen = 9.5
) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 3) return;
  const ux = dx / len;
  const uy = dy / len;

  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.setLineDash(dashed ? [6, 5] : []);
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1 - ux * (openHead ? 2 : headLen * 0.65), y1 - uy * (openHead ? 2 : headLen * 0.65));
  ctx.stroke();

  ctx.setLineDash([]);
  ctx.beginPath();
  if (openHead) {
    ctx.moveTo(x1 - ux * headLen + uy * (headLen * 0.46), y1 - uy * headLen - ux * (headLen * 0.46));
    ctx.lineTo(x1, y1);
    ctx.lineTo(x1 - ux * headLen - uy * (headLen * 0.46), y1 - uy * headLen + ux * (headLen * 0.46));
    ctx.stroke();
  } else {
    ctx.moveTo(x1, y1);
    ctx.lineTo(x1 - ux * headLen + uy * (headLen * 0.46), y1 - uy * headLen - ux * (headLen * 0.46));
    ctx.lineTo(x1 - ux * headLen - uy * (headLen * 0.46), y1 - uy * headLen + ux * (headLen * 0.46));
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

export function SurgicalViewport({
  snapshot,
  trail,
  freshness,
  authorityPhase,
  theme,
  drawerOpen,
  onSetTarget,
}: SurgicalViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [size, setSize] = useState<{ vw: number; vh: number }>({ vw: 960, vh: 700 });
  const [dragging, setDragging] = useState(false);

  const isDark = theme === "dark";
  const posterSrc = isDark ? "/media/stage_dark.jpg" : "/media/stage_daylight.jpg";
  const videoSrc = isDark ? "/media/stage_dark_pulse.mp4" : "/media/stage_daylight_pulse.mp4";
  const [videoFailed, setVideoFailed] = useState(false);

  useEffect(() => {
    setVideoFailed(false);
  }, [theme]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setSize({ vw: Math.round(r.width), vh: Math.round(r.height) });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /* Aspect-preserving framing keeps surgical ROI large when Diagnostics opens + syncs scale bar */
  const rect: StageRect = useMemo(() => {
    const padX = 0;
    const availW = Math.max(240, size.vw - padX);
    const cropFactor = drawerOpen ? 0.76 : 0.94;
    const scale = Math.min(
      availW / (STAGE_CALIBRATION.naturalWidth * cropFactor),
      size.vh / (STAGE_CALIBRATION.naturalHeight * (drawerOpen ? 0.88 : 1.0))
    );
    const drawW = STAGE_CALIBRATION.naturalWidth * scale;
    const drawH = STAGE_CALIBRATION.naturalHeight * scale;
    return {
      vw: size.vw,
      vh: size.vh,
      drawW,
      drawH,
      offsetX: (size.vw - drawW) / 2,
      offsetY: (size.vh - drawH) / 2,
      scale,
    };
  }, [size, drawerOpen]);

  const presentation = resolveAuthorityPresentation({ snapshot, freshness, authorityPhase });
  const vesselR = snapshot?.carotid_radius_mm ?? 3.2;
  const tipMm = snapshot?.tip_pos_mm ?? [-9.5, 8.2, 1.2];
  const targetMm = snapshot?.intent_target_mm ?? [9.5, 6.2, 0.6];
  const canonicalClearance = useMemo(() => resolveCanonicalClearance(snapshot), [snapshot]);
  const signedDist = canonicalClearance.dMm;
  const isInhibited = presentation.viewportMotionHeld;
  const isConfirmedInhibited = !presentation.isUnresolved && freshness === "fresh" && snapshot?.motion_mode === "MOTION_INHIBITED";
  const isArmedCbfHold =
    !presentation.isUnresolved &&
    freshness === "fresh" &&
    isAuthorityArmed(snapshot) &&
    snapshot?.motion_mode === "MOTION_INHIBITED";
  const isConfirmedHeld = isConfirmedInhibited && !isArmedCbfHold;
  const cbfActive = !!snapshot?.cbf_active && presentation.canDragTarget;
  const tipGhost =
    !snapshot ||
    !snapshot.driver_online ||
    freshness !== "fresh" ||
    presentation.viewportMotionHeld ||
    snapshot.actuator_output_confirmed !== true;

  /* Pause physiological vessel pulse loop whenever motion/driver is held or offline */
  useEffect(() => {
    const video = videoRef.current;
    if (!video || videoFailed) return;
    if (tipGhost) {
      if (!video.paused) video.pause();
    } else if (video.paused) {
      void video.play().catch(() => {
        /* ignore autoplay policy block */
      });
    }
  }, [tipGhost, videoFailed, theme]);

  /* Map live tip strictly via sampled vessel wall + canonical snapshot d(x) so caliper === left rail */
  const tipCoords = useMemo(() => {
    const xNorm = clamp(0.5 + (tipMm[0] / STAGE_CALIBRATION.mmXSpan) * 0.56, 0.21, 0.79);
    const { topYNorm } = sampleVesselBoundsAtXNorm(xNorm);
    const pulsePx = (vesselR - 3.2) * STAGE_CALIBRATION.pxPerMm;
    const wallTopY =
      rect.offsetY + (topYNorm * STAGE_CALIBRATION.naturalHeight - pulsePx) * rect.scale;
    const tipX = rect.offsetX + xNorm * rect.drawW;
    const distPx =
      Math.max(-2.0, Number.isFinite(signedDist) ? signedDist : 3.2) *
      STAGE_CALIBRATION.pxPerMm *
      rect.scale;
    const tipY = clamp(wallTopY - distPx, rect.offsetY + 28, rect.offsetY + rect.drawH - 28);
    return { tipX, tipY, wallTopY, xNorm };
  }, [tipMm, vesselR, signedDist, rect]);

  const targetCoords = useMemo(
    () => mmToScreen(targetMm[0], targetMm[1], vesselR, rect),
    [targetMm, vesselR, rect]
  );

  /* Render HiDPI tactical overlay synchronized pixel-for-pixel with calibrated photo */
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.vw * dpr));
    canvas.height = Math.max(1, Math.round(rect.vh * dpr));
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.vw, rect.vh);
    canvas.dataset.witnessLabel = "";

    const intentColor = isDark ? "#79BCC8" : "#0E6E86";
    const shellColor = isDark ? "#38BDF8" : "#0284C7";
    const amberColor = isDark ? "#E0AE58" : "#B46B00";
    const verifiedColor = isDark ? "#67C4B4" : "#13675D";
    const faultColor = isDark ? "#EE8A82" : "#A72D26";
    const compact = rect.vw < 820 ? 0.82 : 1.0;

    const pulsePx = (vesselR - 3.2) * STAGE_CALIBRATION.pxPerMm;
    const shellOffsetPx = 2.0 * STAGE_CALIBRATION.pxPerMm * rect.scale;
    const profilePts = STAGE_CALIBRATION.vesselProfile.map((p) => {
      const x = rect.offsetX + p.xNorm * rect.drawW;
      const wallY = rect.offsetY + (p.topYNorm * STAGE_CALIBRATION.naturalHeight - pulsePx) * rect.scale;
      const shellY = wallY - shellOffsetPx;
      return { x, wallY, shellY };
    });

    /* 1. Contoured 2.00 mm CBF Keep-Out Cushion along actual photographed carotid anatomy */
    if (profilePts.length > 2) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(profilePts[0].x, profilePts[0].shellY);
      for (let i = 1; i < profilePts.length; i++) {
        ctx.lineTo(profilePts[i].x, profilePts[i].shellY);
      }
      for (let i = profilePts.length - 1; i >= 0; i--) {
        ctx.lineTo(profilePts[i].x, profilePts[i].wallY);
      }
      ctx.closePath();
      ctx.fillStyle = isInhibited
        ? isDark
          ? "rgba(238, 138, 130, 0.14)"
          : "rgba(167, 45, 38, 0.10)"
        : cbfActive
          ? isDark
            ? "rgba(56, 189, 248, 0.16)"
            : "rgba(2, 132, 199, 0.12)"
          : isDark
            ? "rgba(56, 189, 248, 0.10)"
            : "rgba(2, 132, 199, 0.08)";
      ctx.fill();

      /* Outer 2.00 mm safety boundary contour matches sky-blue legend key across all states */
      ctx.beginPath();
      ctx.moveTo(profilePts[0].x, profilePts[0].shellY);
      for (let i = 1; i < profilePts.length; i++) {
        ctx.lineTo(profilePts[i].x, profilePts[i].shellY);
      }
      ctx.strokeStyle = shellColor;
      ctx.lineWidth = (cbfActive ? 2.4 : 2.0) * compact;
      ctx.setLineDash([]);
      ctx.stroke();
      ctx.restore();
    }

    /* 1b. 28 mm laser shaft safety envelope calibrated strictly along measured cylindrical centerline */
    const shaftLenPx = Math.min(rect.drawW * 0.23, 28 * STAGE_CALIBRATION.pxPerMm * rect.scale * 0.55);
    const shaftUx = 0.714;
    const shaftUy = -0.7;
    const shaftEndX = tipCoords.tipX + shaftLenPx * shaftUx;
    const shaftEndY = tipCoords.tipY + shaftLenPx * shaftUy;
    const shaftCloser =
      !!snapshot &&
      Number.isFinite(snapshot.shaft_clearance_mm) &&
      Number.isFinite(snapshot.tip_clearance_mm) &&
      snapshot.shaft_clearance_mm + 0.005 < snapshot.tip_clearance_mm;
    const highlightShaftAmber = shaftCloser && cbfActive && !isInhibited && !tipGhost;
    ctx.save();
    ctx.strokeStyle = highlightShaftAmber
      ? isDark
        ? "rgba(224, 174, 88, 0.24)"
        : "rgba(217, 119, 6, 0.22)"
      : isInhibited
        ? "rgba(248, 113, 113, 0.14)"
        : isDark
          ? "rgba(148, 163, 184, 0.14)"
          : "rgba(71, 85, 105, 0.12)";
    ctx.lineWidth = (highlightShaftAmber ? 10 : 6) * compact;
    ctx.lineCap = "round";
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(tipCoords.tipX, tipCoords.tipY);
    ctx.lineTo(shaftEndX, shaftEndY);
    ctx.stroke();

    ctx.strokeStyle = highlightShaftAmber
      ? amberColor
      : isInhibited
        ? isDark
          ? "rgba(248, 113, 113, 0.65)"
          : "rgba(185, 28, 28, 0.55)"
        : isDark
          ? "rgba(148, 163, 184, 0.45)"
          : "rgba(71, 85, 105, 0.36)";
    ctx.lineWidth = 1.8 * compact;
    ctx.setLineDash(isInhibited ? [5, 4] : []);
    ctx.beginPath();
    ctx.moveTo(tipCoords.tipX, tipCoords.tipY);
    ctx.lineTo(shaftEndX, shaftEndY);
    ctx.stroke();
    ctx.restore();

    /* 2. Observed hardware trail (dotted historical path, bright contrast over light & dark plates) */
    if (trail.length >= 2) {
      ctx.save();
      ctx.beginPath();
      trail.forEach((pt, idx) => {
        const s = mmToScreen(pt[0], pt[1], vesselR, rect);
        if (idx === 0) ctx.moveTo(s.x, s.y);
        else ctx.lineTo(s.x, s.y);
      });
      ctx.strokeStyle = verifiedColor;
      ctx.lineWidth = 2.0 * compact;
      ctx.setLineDash([3, 3]);
      ctx.globalAlpha = 0.78;
      ctx.stroke();
      ctx.restore();
    }

    /* 3. Proposed trajectory line to AI target reticle */
    if (!snapshot?.planner_frozen) {
      ctx.save();
      ctx.strokeStyle = intentColor;
      ctx.lineWidth = 1.5 * compact;
      ctx.setLineDash([5, 5]);
      ctx.globalAlpha = 0.72;
      ctx.beginPath();
      ctx.moveTo(tipCoords.tipX, tipCoords.tipY);
      ctx.lineTo(targetCoords.x, targetCoords.y);
      ctx.stroke();
      ctx.restore();
    }

    /* 4. Closest-point witness pair & vessel-clear upper callout (Fresh only) */
    const hasFreshSample = !!snapshot && freshness === "fresh" && Number.isFinite(signedDist);
    let anchorX = tipCoords.tipX;
    let anchorY = tipCoords.tipY;
    let wallPtX = tipCoords.tipX;
    let wallPtY = tipCoords.wallTopY;

    if (hasFreshSample) {
      const wxRaw = snapshot.wall_witness_mm?.[0];
      if (Number.isFinite(wxRaw)) {
        const wxNorm = clamp(0.5 + (wxRaw / STAGE_CALIBRATION.mmXSpan) * 0.56, 0.21, 0.79);
        const wSample = sampleVesselBoundsAtXNorm(wxNorm);
        wallPtX = rect.offsetX + wxNorm * rect.drawW;
        wallPtY =
          rect.offsetY + (wSample.topYNorm * STAGE_CALIBRATION.naturalHeight - pulsePx) * rect.scale;
      }
      if (shaftCloser) {
        const sx = shaftEndX - tipCoords.tipX;
        const sy = shaftEndY - tipCoords.tipY;
        const sLenSq = sx * sx + sy * sy || 1;
        const tProj = clamp(
          ((wallPtX - tipCoords.tipX) * sx + (wallPtY - tipCoords.tipY) * sy) / sLenSq,
          0.12,
          0.92
        );
        anchorX = tipCoords.tipX + tProj * sx;
        anchorY = tipCoords.tipY + tProj * sy;
      }
    }

    const midX = (anchorX + wallPtX) / 2;
    const midY = (anchorY + wallPtY) / 2;
    const placeLeft = anchorX > rect.vw * 0.28;
    let pillX = 0;
    let pillY = 0;
    let pillW = 0;
    const pillH = 22;

    if (hasFreshSample) {
      ctx.save();
      const caliperColor = isInhibited
        ? faultColor
        : cbfActive
          ? amberColor
          : isDark
            ? "#D1D8E3"
            : "#2A3039";
      ctx.strokeStyle = caliperColor;
      ctx.lineWidth = 1.65 * compact;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(anchorX, anchorY);
      ctx.lineTo(wallPtX, wallPtY);
      ctx.stroke();
      ctx.setLineDash([]);

      /* Deduplicate ring at tip when anchor coincides with tipCoords, avoiding coral double-ring pile-up */
      const ringHalo = isDark ? "#090C11" : "#ECECE7";
      const anchorNearTip = Math.hypot(anchorX - tipCoords.tipX, anchorY - tipCoords.tipY) < 12;
      if (!anchorNearTip) {
        const rAnc = 4.2 * compact;
        ctx.strokeStyle = ringHalo;
        ctx.lineWidth = 3.8 * compact;
        ctx.beginPath();
        ctx.arc(anchorX, anchorY, rAnc, 0, Math.PI * 2);
        ctx.stroke();

        ctx.fillStyle = isDark ? "#0D1117" : "#FFFFFF";
        ctx.strokeStyle = caliperColor;
        ctx.lineWidth = 1.8 * compact;
        ctx.beginPath();
        ctx.arc(anchorX, anchorY, rAnc, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      /* Carotid contact witness rendered as rotated diamond with opaque halo */
      const dR = 4.5 * compact;
      const drawDiamond = () => {
        ctx.beginPath();
        ctx.moveTo(wallPtX, wallPtY - dR);
        ctx.lineTo(wallPtX + dR, wallPtY);
        ctx.lineTo(wallPtX, wallPtY + dR);
        ctx.lineTo(wallPtX - dR, wallPtY);
        ctx.closePath();
      };
      ctx.strokeStyle = ringHalo;
      ctx.lineWidth = 3.6 * compact;
      drawDiamond();
      ctx.stroke();

      ctx.fillStyle = cbfActive ? amberColor : isInhibited ? faultColor : verifiedColor;
      drawDiamond();
      ctx.fill();

      const labelText = formatViewportWitnessLabel(signedDist, shaftCloser);
      ctx.font = `600 ${rect.vw < 820 ? 10 : 11}px "Geist Mono", ui-monospace, monospace`;
      const textW = ctx.measureText(labelText).width;
      pillW = textW + 14;
      pillX = clamp(
        placeLeft ? anchorX - 48 * compact - pillW : anchorX + 48 * compact,
        12,
        rect.vw - pillW - 12
      );
      pillY = clamp(
        Math.min(anchorY - 46, tipCoords.wallTopY - shellOffsetPx - 48),
        52,
        rect.vh - 104
      );

      /* Clean 1px leader line anchored well clear of witness midpoint */
      const lxEdge = placeLeft ? pillX + pillW : pillX;
      const lyEdge = pillY + pillH / 2;
      const dxL = lxEdge - midX;
      const dyL = lyEdge - midY;
      const distL = Math.hypot(dxL, dyL) || 1;
      if (distL > 16) {
        ctx.strokeStyle = isDark ? "rgba(226,232,240,0.52)" : "rgba(17,19,24,0.42)";
        ctx.lineWidth = 1.05;
        ctx.beginPath();
        ctx.moveTo(midX + (dxL / distL) * 12, midY + (dyL / distL) * 12);
        ctx.lineTo(lxEdge, lyEdge);
        ctx.stroke();
      }

      ctx.fillStyle = isDark ? "rgba(20, 25, 35, 0.95)" : "rgba(255, 255, 255, 0.96)";
      ctx.strokeStyle = isDark ? "rgba(255,255,255,0.22)" : "rgba(17,19,24,0.20)";
      ctx.beginPath();
      ctx.roundRect(pillX, pillY, pillW, pillH, 5);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = isDark ? "#F3F5F7" : "#111318";
      ctx.textBaseline = "middle";
      ctx.fillText(labelText, pillX + 7, pillY + pillH / 2);
      canvas.dataset.witnessLabel = labelText;
      ctx.restore();
    }

    /* 5. Shared-origin Proposed (open chevron, dashed) vs CBF-Applied (filled triangle, solid) vectors */
    if (cbfActive && snapshot) {
      const raw = snapshot.raw_vel_mm_s;
      const safe = snapshot.safe_vel_mm_s;
      const vecScale = 4.6 * compact;
      const rawLen = Math.hypot(raw[0], raw[1]);
      if (rawLen > 0.08) {
        const k = clamp(rawLen * vecScale, 34 * compact, 84 * compact) / rawLen;
        const safeLen = Math.hypot(safe[0], safe[1]);
        const ks = safeLen > 0.05 ? clamp(safeLen * vecScale, 28 * compact, 78 * compact) / safeLen : 0;

        /* Offset shafts +/- 4.5px perpendicularly whenever collinear so arrowheads stay unoccluded */
        const rux = raw[0] / rawLen;
        const ruy = -raw[1] / rawLen;
        const sux = safeLen > 0.05 ? safe[0] / safeLen : 0;
        const suy = safeLen > 0.05 ? -safe[1] / safeLen : 0;
        const collinear = safeLen > 0.05 && rux * sux + ruy * suy > 0.9;
        const perpX = collinear ? -ruy * 4.5 : 0;
        const perpY = collinear ? rux * 4.5 : 0;

        const rx0 = tipCoords.tipX - perpX + rux * (8 * compact);
        const ry0 = tipCoords.tipY - perpY + ruy * (8 * compact);
        const rx1 = rx0 + raw[0] * k;
        const ry1 = ry0 - raw[1] * k;
        drawArrow(ctx, rx0, ry0, rx1, ry1, faultColor, 2.2 * compact, true, true, 9.0 * compact);

        if (safeLen > 0.05) {
          const sx0 = tipCoords.tipX + perpX + sux * (6 * compact);
          const sy0 = tipCoords.tipY + perpY + suy * (6 * compact);
          const sx1 = sx0 + safe[0] * ks;
          const sy1 = sy0 - safe[1] * ks;
          drawArrow(ctx, sx0, sy0, sx1, sy1, amberColor, 2.6 * compact, false, false, 9.0 * compact);

          if (!collinear) {
            ctx.save();
            ctx.strokeStyle = isDark ? "rgba(255,255,255,0.34)" : "rgba(17,19,24,0.30)";
            ctx.lineWidth = 1;
            ctx.setLineDash([2, 3]);
            ctx.beginPath();
            ctx.moveTo(rx1, ry1);
            ctx.lineTo(sx1, sy1);
            ctx.stroke();
            ctx.restore();
          }
        }
      }
    }

    /* 6. Tip pivot indicator (+ high-contrast interlock hold ring when inhibited) */
    ctx.save();
    ctx.beginPath();
    ctx.arc(tipCoords.tipX, tipCoords.tipY, (tipGhost ? 8.5 : 4.2) * compact, 0, Math.PI * 2);
    if (tipGhost) {
      ctx.strokeStyle = isDark ? "#F87171" : faultColor;
      ctx.lineWidth = 2.2 * compact;
      ctx.stroke();
    } else {
      ctx.fillStyle =
        snapshot &&
        freshness === "fresh" &&
        snapshot.actuator_output_confirmed === true &&
        snapshot.applied_laser_mw > 0
          ? amberColor
          : verifiedColor;
      ctx.fill();
      ctx.strokeStyle = isDark ? "#0B0E14" : "#FFFFFF";
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.restore();

    /* 7. Draggable AI target reticle with vessel-bottom clear callout pill */
    {
      const tx = targetCoords.x;
      const ty = targetCoords.y;
      ctx.save();
      ctx.globalAlpha = snapshot?.planner_frozen ? 0.65 : 1;
      const retR = 6.0 * compact;
      const retSpan = 10.5 * compact;
      const drawReticle = (stroke: string, lw: number) => {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = lw;
        ctx.beginPath();
        ctx.arc(tx, ty, retR, 0, Math.PI * 2);
        ctx.moveTo(tx - retSpan, ty);
        ctx.lineTo(tx - retR * 0.55, ty);
        ctx.moveTo(tx + retR * 0.55, ty);
        ctx.lineTo(tx + retSpan, ty);
        ctx.moveTo(tx, ty - retSpan);
        ctx.lineTo(tx, ty - retR * 0.55);
        ctx.moveTo(tx, ty + retR * 0.55);
        ctx.lineTo(tx, ty + retSpan);
        ctx.stroke();
      };
      drawReticle(isDark ? "rgba(11, 14, 20, 0.72)" : "rgba(255, 255, 255, 0.85)", 3.0 * compact);
      drawReticle(intentColor, 1.6 * compact);

      const tLabel = presentation.viewportTargetLabel;
      ctx.font = `500 ${rect.vw < 820 ? 10 : 11}px "Geist Mono", ui-monospace, monospace`;
      const tw = ctx.measureText(tLabel).width;
      const targetPillW = tw + 14;
      const targetPillH = 22;
      const targetXNorm = clamp((tx - rect.offsetX) / Math.max(1, rect.drawW), 0.1, 0.9);
      const targetBounds = sampleVesselBoundsAtXNorm(targetXNorm);
      const vesselBotY =
        rect.offsetY +
        (targetBounds.botYNorm * STAGE_CALIBRATION.naturalHeight + pulsePx * 0.3) * rect.scale;

      /* Place target pill cleanly BELOW the vessel silhouette with high-contrast haloed tether */
      let lx = clamp(tx - targetPillW / 2, 12, rect.vw - targetPillW - 12);
      let ly = clamp(Math.max(ty + 34, vesselBotY + 8), 56, rect.vh - 64);

      if (hasFreshSample && pillW > 0) {
        const horizOverlap = lx < pillX + pillW + 24 && lx + targetPillW + 24 > pillX;
        const vertOverlap = ly < pillY + pillH + 24 && ly + targetPillH + 24 > pillY;
        if (horizOverlap && vertOverlap) {
          const leftOption = pillX - targetPillW - 24;
          const rightOption = pillX + pillW + 24;
          if (leftOption >= 12) {
            lx = leftOption;
          } else if (rightOption + targetPillW <= rect.vw - 12) {
            lx = rightOption;
          }
        }
      }

      const txEdge = clamp(tx, lx + 8, lx + targetPillW - 8);
      const tyEdge = ly > ty ? ly : ly + targetPillH;
      const tdx = txEdge - tx;
      const tdy = tyEdge - ty;
      const tdist = Math.hypot(tdx, tdy) || 1;
      if (tdist > 14) {
        const leaderHalo = isDark ? "rgba(9, 12, 17, 0.85)" : "rgba(236, 236, 231, 0.88)";
        const sxT = tx + (tdx / tdist) * 11;
        const syT = ty + (tdy / tdist) * 11;
        ctx.strokeStyle = leaderHalo;
        ctx.lineWidth = 3.4;
        ctx.beginPath();
        ctx.moveTo(sxT, syT);
        ctx.lineTo(txEdge, tyEdge);
        ctx.stroke();

        ctx.strokeStyle = isDark ? "rgba(121, 188, 200, 0.90)" : "rgba(14, 110, 134, 0.88)";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(sxT, syT);
        ctx.lineTo(txEdge, tyEdge);
        ctx.stroke();
      }

      ctx.globalAlpha = 1;
      ctx.fillStyle = isDark ? "rgba(20, 25, 35, 0.94)" : "rgba(255, 255, 255, 0.95)";
      ctx.strokeStyle = isDark ? "rgba(121, 188, 200, 0.44)" : "rgba(14, 110, 134, 0.36)";
      ctx.beginPath();
      ctx.roundRect(lx, ly, targetPillW, targetPillH, 5);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = isDark ? "#F3F5F7" : "#111318";
      ctx.textBaseline = "middle";
      ctx.fillText(tLabel, lx + 7, ly + targetPillH / 2);
      ctx.restore();
    }
  }, [
    rect,
    snapshot,
    freshness,
    presentation.viewportTargetLabel,
    trail,
    vesselR,
    signedDist,
    cbfActive,
    isInhibited,
    tipGhost,
    isDark,
    tipCoords,
    targetCoords,
  ]);

  const handlePointer = useCallback(
    (clientX: number, clientY: number) => {
      if (!presentation.canDragTarget) return;
      const el = containerRef.current;
      if (!el) return;
      const box = el.getBoundingClientRect();
      const { xMm, yMm } = screenToMm(clientX, clientY, box, vesselR, rect);
      onSetTarget(xMm, yMm, targetMm[2]);
    },
    [presentation.canDragTarget, vesselR, rect, onSetTarget, targetMm]
  );

  useEffect(() => {
    if (!dragging || !presentation.canDragTarget) {
      if (dragging) setDragging(false);
      return;
    }
    const onMove = (e: PointerEvent) => handlePointer(e.clientX, e.clientY);
    const onUp = () => setDragging(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [dragging, presentation.canDragTarget, handlePointer]);

  /* Tool physical positioning anchored strictly at calibrated micro-tip pixel (7, 410) */
  const toolRenderScale = clamp(rect.scale * 0.80, 0.38, 0.88);
  const toolDrawW = STAGE_CALIBRATION.tool.width * toolRenderScale;
  const toolDrawH = STAGE_CALIBRATION.tool.height * toolRenderScale;
  const tipOffsetInToolX = STAGE_CALIBRATION.tool.tipPxX * toolRenderScale;
  const tipOffsetInToolY = STAGE_CALIBRATION.tool.tipPxY * toolRenderScale;
  const toolLeft = tipCoords.tipX - tipOffsetInToolX;
  const toolTop = tipCoords.tipY - tipOffsetInToolY;

  const scale10MmPx = Math.round(10.0 * STAGE_CALIBRATION.pxPerMm * rect.scale);
  const isCompactHud = rect.vw < 820;

  return (
    <div
      ref={containerRef}
      data-testid="stage-viewport"
      data-frozen={tipGhost ? "true" : "false"}
      tabIndex={0}
      aria-label="Interactive surgical carotid workstation"
      onPointerDown={(e) => {
        if (!presentation.canDragTarget) return;
        setDragging(true);
        handlePointer(e.clientX, e.clientY);
      }}
      onKeyDown={(e) => {
        if (!presentation.canDragTarget) return;
        const step = 1.2;
        if (e.key === "ArrowLeft") onSetTarget(targetMm[0] - step, targetMm[1], targetMm[2]);
        if (e.key === "ArrowRight") onSetTarget(targetMm[0] + step, targetMm[1], targetMm[2]);
        if (e.key === "ArrowUp") onSetTarget(targetMm[0], targetMm[1] + step, targetMm[2]);
        if (e.key === "ArrowDown") onSetTarget(targetMm[0], targetMm[1] - step, targetMm[2]);
      }}
      className={`relative w-full h-full min-w-0 overflow-hidden select-none ${
        presentation.canDragTarget ? "cursor-crosshair" : "cursor-default"
      } focus:outline-none ${
        isDark ? "bg-[#090C11]" : "bg-[#ECECE7]"
      }`}
    >
      {/* Seamless studio backdrop bleed eliminates vertical/horizontal plate seams under any aspect ratio */}
      <img
        src={posterSrc}
        alt=""
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 w-full h-full object-cover scale-110 blur-2xl opacity-80"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background: isDark
            ? "radial-gradient(ellipse at center, transparent 42%, rgba(9, 12, 17, 0.45) 100%)"
            : "radial-gradient(ellipse at center, transparent 42%, rgba(236, 236, 231, 0.35) 100%)",
        }}
      />

      {/* Photorealistic Surgical Microscope Workstation Plate + Looping Cardiac Pulse Video (subtle 2% feather) */}
      <div
        className="pointer-events-none absolute overflow-hidden"
        style={{
          left: rect.offsetX,
          top: rect.offsetY,
          width: rect.drawW,
          height: rect.drawH,
          WebkitMaskImage:
            "linear-gradient(to right, transparent 0%, black 2%, black 98%, transparent 100%), linear-gradient(to bottom, transparent 0%, black 2.5%, black 97.5%, transparent 100%)",
          WebkitMaskComposite: "source-in",
          maskImage:
            "linear-gradient(to right, transparent 0%, black 2%, black 98%, transparent 100%), linear-gradient(to bottom, transparent 0%, black 2.5%, black 97.5%, transparent 100%)",
          maskComposite: "intersect",
        }}
      >
        <img
          src={posterSrc}
          alt="Calibrated surgical silicone carotid artery phantom in stereotactic clamps"
          className="absolute inset-0 w-full h-full object-fill"
        />
        {!videoFailed && (
          <video
            ref={videoRef}
            key={videoSrc}
            src={videoSrc}
            poster={posterSrc}
            autoPlay={!tipGhost}
            loop
            muted
            playsInline
            onError={() => setVideoFailed(true)}
            className="absolute inset-0 w-full h-full object-fill"
          />
        )}
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            boxShadow: isDark
              ? "inset 0 0 22px 8px #090C11"
              : "inset 0 0 22px 8px #ECECE7",
          }}
        />
      </div>

      {/* Real chroma-keyed Brushed Titanium Surgical Micro-Manipulator anchored at micro-tip */}
      <img
        src={STAGE_CALIBRATION.tool.src}
        alt="Brushed titanium surgical micro-manipulator instrument"
        draggable={false}
        className="pointer-events-none absolute max-w-none transition-opacity duration-150"
        style={{
          left: 0,
          top: 0,
          width: toolDrawW,
          height: toolDrawH,
          transform: `translate3d(${toolLeft.toFixed(1)}px, ${toolTop.toFixed(1)}px, 0)`,
          opacity: tipGhost ? 0.45 : 1,
          filter: tipGhost
            ? "grayscale(0.35) brightness(0.88) drop-shadow(0 8px 14px rgba(0,0,0,0.34))"
            : isDark
              ? "drop-shadow(0 14px 18px rgba(0,0,0,0.55))"
              : "drop-shadow(0 12px 18px rgba(17,19,24,0.28))",
        }}
      />

      {/* Synchronized HiDPI CBF Boundary, Caliper, Vector & Target Canvas */}
      <canvas
        ref={canvasRef}
        data-testid="viewport-canvas"
        data-target-label={presentation.viewportTargetLabel}
        className="pointer-events-none absolute inset-0 w-full h-full"
      />

      {/* Top-left calibrated model & stream status */}
      <div
        data-testid="viewport-status-card"
        className="pointer-events-none absolute top-3 left-4 inline-flex items-center gap-2 text-[11px] font-medium text-[var(--text-meta)] bg-[var(--bg-surface)]/92 border border-[var(--border-line)] rounded-md px-2.5 py-1 backdrop-blur-[2px]"
      >
        <span>Telemetry schematic · 2-capsule + 28 mm shaft (illustrative media)</span>
        <span className="h-3 w-px bg-[var(--border-line)]" />
        <span data-testid="viewport-status-text" className="font-semibold text-[var(--text-ink)]">
          {presentation.viewportStatusText === "Live 30 Hz"
            ? "Live · 30 Hz loop"
            : presentation.viewportStatusText}
        </span>
      </div>

      {/* Bottom-left physical scale bar with clear >=10px margin between 10 tick and mm */}
      <div
        data-testid="viewport-scale-card"
        className={`pointer-events-none absolute bottom-3 ${isCompactHud ? "left-3 px-2 py-1 text-[10.5px] gap-2.5" : "left-4 px-2.5 py-1.5 text-[11px] gap-3"} flex items-center numeral-optical text-[var(--text-muted)] bg-[var(--bg-surface)]/92 border border-[var(--border-line)] rounded backdrop-blur-[2px]`}
      >
        <div className="flex items-start gap-4">
          <div className="flex flex-col gap-0.5">
            <div className="relative h-3 text-[10px] leading-none" style={{ width: `${Math.max(48, scale10MmPx)}px` }}>
              <span className="absolute left-0 top-0">0</span>
              <span className="absolute left-1/2 -translate-x-1/2 top-0">5</span>
              <span className="absolute right-0 translate-x-1/3 top-0">10</span>
            </div>
            <div
              className="h-[5px] border-x border-b border-[var(--text-ink)] relative"
              style={{ width: `${Math.max(48, scale10MmPx)}px` }}
            >
              <div className="absolute top-0 bottom-0 left-1/2 w-px bg-[var(--text-ink)]" />
            </div>
          </div>
          <span className="text-[10px] leading-none pt-0">mm</span>
        </div>
        <span className="border-l border-[var(--border-line)] pl-2.5 whitespace-nowrap">
          R(t) {vesselR.toFixed(2)} mm
        </span>
      </div>

      {/* Bottom-right complete vector, target, contact & shell legend (desktop/tablet) */}
      <div
        data-testid="viewport-legend-card"
        className={`pointer-events-none absolute bottom-3 hidden sm:flex ${isCompactHud ? "right-3 px-2 py-1 text-[11px] gap-x-2 gap-y-0.5 flex-wrap justify-end max-w-[360px]" : "right-4 px-2.5 py-1.5 text-[11px] gap-2"} items-center text-[var(--text-muted)] bg-[var(--bg-surface)]/92 border border-[var(--border-line)] rounded backdrop-blur-[2px]`}
      >
        <span className="inline-flex items-center gap-1 whitespace-nowrap">
          <span className="w-3 h-1.5 border-t-2 border-[#0284C7] dark:border-[#38BDF8] bg-[#0284C7]/20 dark:bg-[#38BDF8]/20" />
          2.0 mm shell
        </span>
        <span className="inline-flex items-center gap-1 whitespace-nowrap">
          <span className="inline-flex items-center">
            <span className="w-2.5 h-[2px] border-t-2 border-dashed border-[#A72D26] dark:border-[#EE8A82]" />
            <span className="w-1.5 h-1.5 rotate-45 border-t border-r border-[#A72D26] dark:border-[#EE8A82] -ml-1" />
          </span>
          AI proposed
        </span>
        <span className="inline-flex items-center gap-1 whitespace-nowrap">
          <span className="w-3 h-[2.5px] bg-[#B46B00] dark:bg-[#E0AE58]" />
          CBF filtered
        </span>
        <span className="inline-flex items-center gap-1 whitespace-nowrap">
          <span className="w-3 h-[2px] border-t-2 border-dotted border-[#0F5E54] dark:border-[#67C4B4]" />
          Driver ack trail
        </span>
        <span className="inline-flex items-center gap-1 whitespace-nowrap">
          <span className="w-2.5 h-2.5 rounded-full border border-[#0E6E86] dark:border-[#79BCC8] inline-flex items-center justify-center">
            <span className="w-1 h-px bg-[#0E6E86] dark:bg-[#79BCC8]" />
          </span>
          Target
        </span>
        <span className="inline-flex items-center gap-1 whitespace-nowrap">
          <span
            className={`w-2 h-2 rotate-45 ${
              cbfActive
                ? "bg-[#B46B00] dark:bg-[#E0AE58]"
                : isInhibited
                  ? "bg-[#A72D26] dark:bg-[#EE8A82]"
                  : "bg-[#13675D] dark:bg-[#67C4B4]"
            }`}
          />
          Contact
        </span>
        {isArmedCbfHold && (
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            <span className="w-2.5 h-2.5 rounded-full border-2 border-[#B46B00] dark:border-[#E0AE58]" />
            CBF hold
          </span>
        )}
        {isConfirmedHeld && (
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            <span className="w-2.5 h-2.5 rounded-full border-2 border-[#A72D26] dark:border-[#F87171]" />
            Held
          </span>
        )}
      </div>
    </div>
  );
}
