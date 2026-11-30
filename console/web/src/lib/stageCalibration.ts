export interface VesselProfilePoint {
  xNorm: number;
  topYNorm: number;
  botYNorm: number;
}

export const STAGE_CALIBRATION = {
  naturalWidth: 1600,
  naturalHeight: 900,
  pxPerMm: 21.5,
  centerXNorm: 0.5,
  mmXSpan: 36.0,
  tool: {
    src: "/media/tool_effector.png",
    width: 420,
    height: 418,
    tipPxX: 7,
    tipPxY: 410,
  },
  vesselProfile: [
    { xNorm: 0.2, topYNorm: 0.5456, botYNorm: 0.7244 },
    { xNorm: 0.225, topYNorm: 0.5367, botYNorm: 0.7033 },
    { xNorm: 0.25, topYNorm: 0.5467, botYNorm: 0.7 },
    { xNorm: 0.275, topYNorm: 0.5456, botYNorm: 0.7011 },
    { xNorm: 0.3, topYNorm: 0.5533, botYNorm: 0.7011 },
    { xNorm: 0.325, topYNorm: 0.5489, botYNorm: 0.7 },
    { xNorm: 0.35, topYNorm: 0.5433, botYNorm: 0.6967 },
    { xNorm: 0.375, topYNorm: 0.5422, botYNorm: 0.69 },
    { xNorm: 0.4, topYNorm: 0.5389, botYNorm: 0.6822 },
    { xNorm: 0.425, topYNorm: 0.5433, botYNorm: 0.6744 },
    { xNorm: 0.45, topYNorm: 0.55, botYNorm: 0.6689 },
    { xNorm: 0.475, topYNorm: 0.5478, botYNorm: 0.68 },
    { xNorm: 0.5, topYNorm: 0.5089, botYNorm: 0.6889 },
    { xNorm: 0.525, topYNorm: 0.5, botYNorm: 0.6933 },
    { xNorm: 0.55, topYNorm: 0.48, botYNorm: 0.6933 },
    { xNorm: 0.575, topYNorm: 0.4689, botYNorm: 0.6978 },
    { xNorm: 0.6, topYNorm: 0.4689, botYNorm: 0.7022 },
    { xNorm: 0.625, topYNorm: 0.4756, botYNorm: 0.7067 },
    { xNorm: 0.65, topYNorm: 0.4867, botYNorm: 0.7144 },
    { xNorm: 0.675, topYNorm: 0.49, botYNorm: 0.7189 },
    { xNorm: 0.7, topYNorm: 0.4867, botYNorm: 0.7133 },
    { xNorm: 0.725, topYNorm: 0.4856, botYNorm: 0.6989 },
    { xNorm: 0.75, topYNorm: 0.4878, botYNorm: 0.7033 },
    { xNorm: 0.775, topYNorm: 0.4922, botYNorm: 0.7044 },
    { xNorm: 0.8, topYNorm: 0.5167, botYNorm: 0.7244 },
  ] as VesselProfilePoint[],
};

export function sampleVesselBoundsAtXNorm(xNorm: number): { topYNorm: number; botYNorm: number } {
  const pts = STAGE_CALIBRATION.vesselProfile;
  if (xNorm <= pts[0].xNorm) return { topYNorm: pts[0].topYNorm, botYNorm: pts[0].botYNorm };
  const last = pts[pts.length - 1];
  if (xNorm >= last.xNorm) return { topYNorm: last.topYNorm, botYNorm: last.botYNorm };

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (xNorm >= a.xNorm && xNorm <= b.xNorm) {
      const t = (xNorm - a.xNorm) / (b.xNorm - a.xNorm);
      return {
        topYNorm: a.topYNorm + (b.topYNorm - a.topYNorm) * t,
        botYNorm: a.botYNorm + (b.botYNorm - a.botYNorm) * t,
      };
    }
  }
  return { topYNorm: pts[0].topYNorm, botYNorm: pts[0].botYNorm };
}
