import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AegisTelemetrySnapshot, FeedFreshness } from "../types/telemetry";
import { STAGE_CALIBRATION, sampleVesselBoundsAtXNorm } from "../lib/stageCalibration";
import { formatActiveBranch, formatViewportStatus } from "../lib/truthContract";

interface SurgicalViewportProps {
  snapshot: AegisTelemetrySnapshot | null;
  trail: [number, number, number][];
  freshness: FeedFreshness;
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
  dashed: boolean
) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 3) return;
  const ux = dx / len;
  const uy = dy / len;
  const headLen = 9;

  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.setLineDash(dashed ? [6, 5] : []);
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1 - ux * (headLen * 0.65), y1 - uy * (headLen * 0.65));
  ctx.stroke();

  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x1 - ux * headLen + uy * 4.2, y1 - uy * headLen - ux * 4.2);
  ctx.lineTo(x1 - ux * headLen - uy * 4.2, y1 - uy * headLen + ux * 4.2);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

export function SurgicalViewport({
  snapshot,
  trail,
  freshness,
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

  /* Preserve >=75% anatomy height cleanly when diagnostics drawer narrows center column */
  const rect: StageRect = useMemo(() => {
    const cropFactor = drawerOpen ? 0.68 : 0.82;
    const scale = Math.min(
      size.vw / (STAGE_CALIBRATION.naturalWidth * cropFactor),
      size.vh / STAGE_CALIBRATION.naturalHeight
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

  const vesselR = snapshot?.carotid_radius_mm ?? 3.2;
  const tipMm = snapshot?.tip_pos_mm ?? [-9.5, 8.2, 1.2];
  const targetMm = snapshot?.intent_target_mm ?? [9.5, 6.2, 0.6];
  const signedDist = snapshot ? snapshot.signed_dist_mm : Number.NaN;
  const isInhibited = snapshot?.motion_mode === "MOTION_INHIBITED";
  const cbfActive = !!snapshot?.cbf_active && !isInhibited;
  const tipGhost =
    !snapshot ||
    !snapshot.driver_online ||
    freshness !== "fresh" ||
    isInhibited ||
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

  /* Map live tip strictly via sampled vessel wall + exact snapshot signed_dist_mm so caliper === left rail */
  const tipCoords = useMemo(() => {
    const xNorm = clamp(0.5 + (tipMm[0] / STAGE_CALIBRATION.mmXSpan) * 0.56, 0.21, 0.79);
    const { topYNorm } = sampleVesselBoundsAtXNorm(xNorm);
    const pulsePx = (vesselR - 3.2) * STAGE_CALIBRATION.pxPerMm;
    const wallTopY =
      rect.offsetY + (topYNorm * STAGE_CALIBRATION.naturalHeight - pulsePx) * rect.scale;
    const tipX = rect.offsetX + xNorm * rect.drawW;
    const distPx = Math.max(-2.0, signedDist) * STAGE_CALIBRATION.pxPerMm * rect.scale;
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

    const intentColor = isDark ? "#79BCC8" : "#0E6E86";
    const amberColor = isDark ? "#E0AE58" : "#B46B00";
    const verifiedColor = isDark ? "#67C4B4" : "#13675D";
    const faultColor = isDark ? "#EE8A82" : "#A72D26";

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
            ? "rgba(224, 174, 88, 0.18)"
            : "rgba(180, 107, 0, 0.12)"
          : isDark
            ? "rgba(121, 188, 200, 0.08)"
            : "rgba(14, 110, 134, 0.07)";
      ctx.fill();

      /* Outer 2.00 mm safety boundary line */
      ctx.beginPath();
      ctx.moveTo(profilePts[0].x, profilePts[0].shellY);
      for (let i = 1; i < profilePts.length; i++) {
        ctx.lineTo(profilePts[i].x, profilePts[i].shellY);
      }
      ctx.strokeStyle = isInhibited ? faultColor : cbfActive ? amberColor : intentColor;
      ctx.lineWidth = cbfActive ? 2.2 : 1.5;
      ctx.setLineDash(isInhibited ? [7, 5] : []);
      ctx.stroke();
      ctx.restore();
    }

    /* 1b. 28 mm laser shaft safety envelope along instrument axis (45 deg upper-right) */
    const shaftLenPx = Math.min(rect.drawW * 0.24, 28 * STAGE_CALIBRATION.pxPerMm * rect.scale * 0.55);
    const shaftEndX = tipCoords.tipX + shaftLenPx * 0.707;
    const shaftEndY = tipCoords.tipY - shaftLenPx * 0.707;
    const shaftCloser =
      !!snapshot &&
      Number.isFinite(snapshot.shaft_clearance_mm) &&
      Number.isFinite(snapshot.tip_clearance_mm) &&
      snapshot.shaft_clearance_mm + 0.005 < snapshot.tip_clearance_mm;
    ctx.save();
    ctx.strokeStyle = shaftCloser
      ? amberColor
      : isDark
        ? "rgba(148, 163, 184, 0.26)"
        : "rgba(71, 85, 105, 0.22)";
    ctx.lineWidth = shaftCloser ? 8 : 5;
    ctx.lineCap = "round";
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(tipCoords.tipX, tipCoords.tipY);
    ctx.lineTo(shaftEndX, shaftEndY);
    ctx.stroke();
    ctx.restore();

    /* 2. Observed hardware trail */
    if (trail.length >= 2) {
      ctx.save();
      ctx.beginPath();
      trail.forEach((pt, idx) => {
        const s = mmToScreen(pt[0], pt[1], vesselR, rect);
        if (idx === 0) ctx.moveTo(s.x, s.y);
        else ctx.lineTo(s.x, s.y);
      });
      ctx.strokeStyle = verifiedColor;
      ctx.lineWidth = 2;
      ctx.globalAlpha = 0.78;
      ctx.stroke();
      ctx.restore();
    }

    /* 3. Proposed trajectory line to AI target reticle */
    if (!snapshot?.planner_frozen) {
      ctx.save();
      ctx.strokeStyle = intentColor;
      ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 5]);
      ctx.globalAlpha = 0.75;
      ctx.beginPath();
      ctx.moveTo(tipCoords.tipX, tipCoords.tipY);
      ctx.lineTo(targetCoords.x, targetCoords.y);
      ctx.stroke();
      ctx.restore();
    }

    /* 4. Architectural vertical caliper measurement from tip to carotid surface d(x) */
    ctx.save();
    if (snapshot && freshness === "fresh") {
      ctx.strokeStyle = cbfActive ? amberColor : isInhibited ? faultColor : isDark ? "#C4CCD8" : "#373B42";
      ctx.lineWidth = 1.6;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(tipCoords.tipX, tipCoords.tipY);
      ctx.lineTo(tipCoords.tipX, tipCoords.wallTopY);
      ctx.stroke();
      ctx.setLineDash([]);

      /* Wall witness contact marker on vessel upper wall */
      ctx.fillStyle = cbfActive ? amberColor : faultColor;
      ctx.beginPath();
      ctx.arc(tipCoords.tipX, tipCoords.wallTopY, 3.8, 0, Math.PI * 2);
      ctx.fill();
    }

    /* Crisp measurement pill connected laterally so it never collides with tip or shaft */
    const midY = (tipCoords.tipY + tipCoords.wallTopY) / 2;
    const branchSuffix = formatActiveBranch(snapshot).badge;
    const labelText =
      !snapshot || !Number.isFinite(signedDist)
        ? "d(x): Not sampled"
        : freshness !== "fresh"
          ? `d(x) ≈ ${signedDist.toFixed(2)} mm (stale)`
          : `d(x) = ${signedDist.toFixed(2)} mm${branchSuffix}`;
    ctx.font = '600 11px "Geist Mono", ui-monospace, monospace';
    const textW = ctx.measureText(labelText).width;
    const pillW = textW + 14;
    const pillH = 22;
    const placeLeft = tipCoords.tipX > rect.vw * 0.56;
    const pillX = clamp(
      placeLeft ? tipCoords.tipX - 24 - pillW : tipCoords.tipX + 24,
      10,
      rect.vw - pillW - 10
    );
    const pillY = clamp(midY - pillH / 2, 46, rect.vh - 54);

    if (snapshot && freshness === "fresh") {
      ctx.strokeStyle = isDark ? "rgba(255,255,255,0.45)" : "rgba(17,19,24,0.38)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(tipCoords.tipX, midY);
      ctx.lineTo(placeLeft ? pillX + pillW : pillX, pillY + pillH / 2);
      ctx.stroke();
    }

    ctx.fillStyle = isDark ? "rgba(20, 25, 35, 0.94)" : "rgba(255, 255, 255, 0.95)";
    ctx.strokeStyle = isDark ? "rgba(255,255,255,0.22)" : "rgba(17,19,24,0.20)";
    ctx.beginPath();
    ctx.roundRect(pillX, pillY, pillW, pillH, 4);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = isDark ? "#F3F5F7" : "#111318";
    ctx.textBaseline = "middle";
    ctx.fillText(labelText, pillX + 7, pillY + pillH / 2);
    ctx.restore();

    /* 5. Shared-origin Proposed vs CBF-Applied vector arrows right at tip */
    if (cbfActive && snapshot) {
      const raw = snapshot.raw_vel_mm_s;
      const safe = snapshot.safe_vel_mm_s;
      const vecScale = 4.6;
      const rawLen = Math.hypot(raw[0], raw[1]);
      if (rawLen > 0.08) {
        const k = clamp(rawLen * vecScale, 26, 76) / rawLen;
        const rx1 = tipCoords.tipX + raw[0] * k;
        const ry1 = tipCoords.tipY - raw[1] * k;
        drawArrow(ctx, tipCoords.tipX, tipCoords.tipY, rx1, ry1, faultColor, 2.2, true);

        const safeLen = Math.hypot(safe[0], safe[1]);
        if (safeLen > 0.05) {
          const ks = clamp(safeLen * vecScale, 22, 72) / safeLen;
          const sx1 = tipCoords.tipX + safe[0] * ks;
          const sy1 = tipCoords.tipY - safe[1] * ks;
          drawArrow(ctx, tipCoords.tipX, tipCoords.tipY, sx1, sy1, amberColor, 2.8, false);

          ctx.save();
          ctx.strokeStyle = isDark ? "rgba(255,255,255,0.28)" : "rgba(17,19,24,0.25)";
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

    /* 6. Tip pivot indicator (+ crimson interlock hold ring when inhibited) */
    ctx.save();
    ctx.beginPath();
    ctx.arc(tipCoords.tipX, tipCoords.tipY, tipGhost ? 10 : 4.5, 0, Math.PI * 2);
    if (tipGhost) {
      ctx.strokeStyle = faultColor;
      ctx.lineWidth = 2;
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

    /* 7. Draggable AI target reticle with pill-overlap avoidance */
    if (!snapshot?.planner_frozen) {
      const tx = targetCoords.x;
      const ty = targetCoords.y;
      ctx.save();
      ctx.strokeStyle = intentColor;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(tx, ty, 8, 0, Math.PI * 2);
      ctx.moveTo(tx - 13, ty);
      ctx.lineTo(tx - 5, ty);
      ctx.moveTo(tx + 5, ty);
      ctx.lineTo(tx + 13, ty);
      ctx.moveTo(tx, ty - 13);
      ctx.lineTo(tx, ty - 5);
      ctx.moveTo(tx, ty + 5);
      ctx.lineTo(tx, ty + 13);
      ctx.stroke();

      const tLabel = "AI target (drag)";
      ctx.font = '500 11px "Geist Mono", ui-monospace, monospace';
      const tw = ctx.measureText(tLabel).width;
      const targetPillW = tw + 12;
      let lx = clamp(tx + 14, 12, rect.vw - targetPillW - 12);
      let ly = clamp(ty + 10, 48, rect.vh - 52);

      const overlapsHoriz = lx < pillX + pillW + 8 && lx + targetPillW + 8 > pillX;
      const overlapsVert = Math.abs(ly - (pillY + pillH / 2)) < 26;
      if (overlapsHoriz && overlapsVert) {
        const shiftedUp = pillY - 18;
        const shiftedDown = pillY + pillH + 18;
        ly = shiftedUp >= 52 ? shiftedUp : clamp(shiftedDown, 52, rect.vh - 52);
      }

      ctx.fillStyle = isDark ? "rgba(20, 25, 35, 0.90)" : "rgba(255, 255, 255, 0.92)";
      ctx.strokeStyle = isDark ? "rgba(121, 188, 200, 0.40)" : "rgba(14, 110, 134, 0.35)";
      ctx.beginPath();
      ctx.roundRect(lx, ly - 10, targetPillW, 20, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = isDark ? "#F3F5F7" : "#111318";
      ctx.textBaseline = "middle";
      ctx.fillText(tLabel, lx + 6, ly);
      ctx.restore();
    }
  }, [rect, snapshot, trail, vesselR, signedDist, cbfActive, isInhibited, tipGhost, isDark, tipCoords, targetCoords]);

  const handlePointer = useCallback(
    (clientX: number, clientY: number) => {
      const el = containerRef.current;
      if (!el) return;
      const box = el.getBoundingClientRect();
      const { xMm, yMm } = screenToMm(clientX, clientY, box, vesselR, rect);
      onSetTarget(xMm, yMm, targetMm[2]);
    },
    [vesselR, rect, onSetTarget, targetMm]
  );

  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: PointerEvent) => handlePointer(e.clientX, e.clientY);
    const onUp = () => setDragging(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [dragging, handlePointer]);

  /* Tool physical positioning anchored strictly at calibrated micro-tip pixel (3, 413) */
  const toolRenderScale = clamp(rect.scale * 0.88, 0.42, 0.95);
  const toolDrawW = STAGE_CALIBRATION.tool.width * toolRenderScale;
  const toolDrawH = STAGE_CALIBRATION.tool.height * toolRenderScale;
  const tipOffsetInToolX = STAGE_CALIBRATION.tool.tipPxX * toolRenderScale;
  const tipOffsetInToolY = STAGE_CALIBRATION.tool.tipPxY * toolRenderScale;
  const toolLeft = tipCoords.tipX - tipOffsetInToolX;
  const toolTop = tipCoords.tipY - tipOffsetInToolY;

  const scale10MmPx = Math.round(10.0 * STAGE_CALIBRATION.pxPerMm * rect.scale);

  return (
    <div
      ref={containerRef}
      data-testid="stage-viewport"
      data-frozen={tipGhost ? "true" : "false"}
      tabIndex={0}
      aria-label="Interactive surgical carotid workstation"
      onPointerDown={(e) => {
        setDragging(true);
        handlePointer(e.clientX, e.clientY);
      }}
      onKeyDown={(e) => {
        const step = 1.2;
        if (e.key === "ArrowLeft") onSetTarget(targetMm[0] - step, targetMm[1], targetMm[2]);
        if (e.key === "ArrowRight") onSetTarget(targetMm[0] + step, targetMm[1], targetMm[2]);
        if (e.key === "ArrowUp") onSetTarget(targetMm[0], targetMm[1] + step, targetMm[2]);
        if (e.key === "ArrowDown") onSetTarget(targetMm[0], targetMm[1] - step, targetMm[2]);
      }}
      className={`relative w-full h-full min-w-0 overflow-hidden select-none cursor-crosshair focus:outline-none ${
        isDark ? "bg-[#0B0E14]" : "bg-[#F3F3EF]"
      }`}
    >
      {/* Photorealistic Surgical Microscope Workstation Plate + Looping Cardiac Pulse Video */}
      <div
        className="pointer-events-none absolute overflow-hidden"
        style={{
          left: rect.offsetX,
          top: rect.offsetY,
          width: rect.drawW,
          height: rect.drawH,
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
              ? "inset 0 0 36px 14px #0B0E14"
              : "inset 0 0 28px 10px #F3F3EF",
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
            ? "grayscale(0.95) drop-shadow(0 8px 14px rgba(0,0,0,0.28))"
            : isDark
              ? "drop-shadow(0 14px 18px rgba(0,0,0,0.55))"
              : "drop-shadow(0 12px 18px rgba(17,19,24,0.28))",
        }}
      />

      {/* Synchronized HiDPI CBF Boundary, Caliper, Vector & Target Canvas */}
      <canvas
        ref={canvasRef}
        className="pointer-events-none absolute inset-0 w-full h-full"
      />

      {/* Top-left microscope provenance readout */}
      <div className="pointer-events-none absolute top-3 left-4 text-[12px] font-medium text-[var(--text-meta)] bg-[var(--bg-surface)]/85 border border-[var(--border-line)] rounded px-2.5 py-1 backdrop-blur-[2px]">
        2-capsule bifurcation + 28 mm shaft CBF · {formatViewportStatus(snapshot, freshness)}
      </div>

      {/* Bottom-left dynamic physical scale bar */}
      <div className="pointer-events-none absolute bottom-3 left-4 flex items-center gap-3 text-[11px] numeral text-[var(--text-muted)] bg-[var(--bg-surface)]/92 border border-[var(--border-line)] rounded px-2.5 py-1.5">
        <div className="flex flex-col gap-0.5">
          <div className="flex justify-between text-[10px]">
            <span>0</span>
            <span>5</span>
            <span>10 mm</span>
          </div>
          <div
            className="h-[5px] border-x border-b border-[var(--text-ink)] relative"
            style={{ width: `${Math.max(60, scale10MmPx)}px` }}
          >
            <div className="absolute top-0 bottom-0 left-1/2 w-px bg-[var(--text-ink)]" />
          </div>
        </div>
        <span className="border-l border-[var(--border-line)] pl-2.5">
          R_vessel {vesselR.toFixed(2)} mm
        </span>
      </div>

      {/* Bottom-right vector legend */}
      <div className="pointer-events-none absolute bottom-3 right-4 flex items-center gap-3.5 text-[12px] text-[var(--text-muted)] bg-[var(--bg-surface)]/92 border border-[var(--border-line)] rounded px-2.5 py-1.5">
        <span className="inline-flex items-center gap-1.5">
          <span className="w-3.5 h-[2px] border-t-2 border-dashed border-[#A72D26] dark:border-[#EE8A82]" />
          AI proposed
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-3.5 h-[2.5px] bg-[#B46B00] dark:bg-[#E0AE58]" />
          CBF applied
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-3.5 h-[2px] bg-[#13675D] dark:bg-[#67C4B4]" />
          Trail
        </span>
      </div>
    </div>
  );
}
