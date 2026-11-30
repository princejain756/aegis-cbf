import { useEffect, useMemo, useRef, useState } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Html, Line, OrbitControls } from "@react-three/drei";
import * as THREE from "three";
import type { AegisTelemetrySnapshot, FeedFreshness } from "../types/telemetry";

interface SurgicalStage3DProps {
  snapshot: AegisTelemetrySnapshot | null;
  trail: [number, number, number][];
  freshness: FeedFreshness;
  theme: "light" | "dark";
  drawerOpen: boolean;
  onSetTarget: (x: number, y: number, z: number) => void;
}

function VectorArrowhead({
  origin,
  dir,
  color,
}: {
  origin: [number, number, number];
  dir: [number, number, number];
  color: string;
}) {
  const quat = useMemo(() => {
    const v = new THREE.Vector3(dir[0], dir[1], dir[2]);
    if (v.lengthSq() < 1e-6) return new THREE.Quaternion();
    v.normalize();
    return new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), v);
  }, [dir]);

  const len = Math.hypot(dir[0], dir[1], dir[2]);
  if (len < 0.35) return null;

  return (
    <mesh position={origin} quaternion={quat}>
      <coneGeometry args={[0.26, 0.72, 14]} />
      <meshBasicMaterial color={color} />
    </mesh>
  );
}

function CameraController({
  drawerOpen,
}: {
  drawerOpen: boolean;
}) {
  const { camera } = useThree();
  const controlsRef = useRef<any>(null);
  const targetVec = useMemo(() => new THREE.Vector3(0, 1.0, 0), []);
  const posVec = useMemo(
    () => new THREE.Vector3(0, drawerOpen ? 21.5 : 16.5, drawerOpen ? 54.0 : 39.0),
    [drawerOpen]
  );

  useFrame((_, delta) => {
    const t = Math.min(1, delta * 7.0);
    camera.position.lerp(posVec, t);
    if (controlsRef.current) {
      controlsRef.current.target.lerp(targetVec, t);
      controlsRef.current.update();
    }
  });

  return (
    <OrbitControls
      ref={controlsRef}
      enableDamping
      dampingFactor={0.08}
      minDistance={20}
      maxDistance={68}
      maxPolarAngle={Math.PI * 0.48}
    />
  );
}

function SceneContents({
  snapshot,
  trail,
  freshness,
  theme,
  drawerOpen,
  onSetTarget,
}: SurgicalStage3DProps) {
  const isDark = theme === "dark";
  const tip = snapshot?.tip_pos_mm ?? [-9.5, 7.6, 1.8];
  const witness = snapshot?.wall_witness_mm ?? [-9.5, 3.2, 0.0];
  const target = snapshot?.intent_target_mm ?? [9.5, 6.2, 0.6];
  const vesselR = snapshot?.carotid_radius_mm ?? 3.2;
  const shellR = vesselR + 2.0;

  const [dragging, setDragging] = useState(false);
  const { camera, gl } = useThree();
  const dragPlane = useMemo(() => new THREE.Plane(new THREE.Vector3(0, 0, 1), -target[2]), [target]);
  const raycaster = useMemo(() => new THREE.Raycaster(), []);

  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: PointerEvent) => {
      const rect = gl.domElement.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1
      );
      raycaster.setFromCamera(ndc, camera);
      const hit = new THREE.Vector3();
      if (raycaster.ray.intersectPlane(dragPlane, hit)) {
        onSetTarget(
          Number(Math.max(-13, Math.min(13, hit.x)).toFixed(2)),
          Number(Math.max(-3, Math.min(10, hit.y)).toFixed(2)),
          Number(target[2].toFixed(2))
        );
      }
    };
    const onUp = () => setDragging(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [dragging, camera, gl, dragPlane, raycaster, onSetTarget, target]);

  const tipGhost = !snapshot || !snapshot.driver_online || freshness === "unavailable";
  const cbfActive = !!snapshot?.cbf_active && snapshot?.motion_mode !== "MOTION_INHIBITED";
  const rawVel = snapshot?.raw_vel_mm_s ?? [0, 0, 0];
  const safeVel = snapshot?.safe_vel_mm_s ?? [0, 0, 0];

  const intentColor = isDark ? "#79BCC8" : "#0E6E86";
  const amberColor = isDark ? "#E0AE58" : "#9A6300";
  const verifiedColor = isDark ? "#67C4B4" : "#13675D";
  const faultColor = isDark ? "#EE8A82" : "#A72D26";

  const scaleVelArrow = (vel: [number, number, number]): [number, number, number] => {
    const len = Math.hypot(vel[0], vel[1], vel[2]);
    if (len < 0.05) return [0, 0, 0];
    const visLen = Math.max(1.5, Math.min(4.4, len * 0.38));
    const k = visLen / len;
    return [vel[0] * k, vel[1] * k, vel[2] * k];
  };

  const rawArrowDir = scaleVelArrow(rawVel);
  const safeArrowDir = scaleVelArrow(safeVel);

  const rawVecEnd: [number, number, number] = [
    tip[0] + rawArrowDir[0],
    tip[1] + rawArrowDir[1],
    tip[2] + rawArrowDir[2],
  ];
  const safeVecEnd: [number, number, number] = [
    tip[0] + safeArrowDir[0],
    tip[1] + safeArrowDir[1],
    tip[2] + safeArrowDir[2],
  ];

  const trailPoints = useMemo(() => {
    if (trail.length >= 2) return trail;
    return [tip, [tip[0] + 0.01, tip[1], tip[2]]] as [number, number, number][];
  }, [trail, tip]);

  const witnessMid: [number, number, number] = [
    (tip[0] + witness[0]) / 2,
    (tip[1] + witness[1]) / 2,
    (tip[2] + witness[2]) / 2,
  ];

  return (
    <>
      <color attach="background" args={[isDark ? "#0B0E14" : "#F7F7F5"]} />
      <CameraController drawerOpen={drawerOpen} />

      <hemisphereLight
        args={[isDark ? "#D2DCE8" : "#FFFFFF", isDark ? "#1B2230" : "#DCDCD6", isDark ? 1.0 : 1.35]}
      />
      <directionalLight position={[-10, 20, 14]} intensity={isDark ? 1.15 : 1.25} />
      <directionalLight position={[12, 8, -10]} intensity={0.35} color="#A6C8D8" />

      {/* Matte surgical bed + muted coordinate grid */}
      <mesh position={[0, -5.4, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[52, 34]} />
        <meshStandardMaterial
          color={isDark ? "#111620" : "#ECECE7"}
          roughness={0.96}
          metalness={0.0}
        />
      </mesh>
      <gridHelper
        args={[44, 22, isDark ? "#1E2636" : "#DCDCD5", isDark ? "#171D2A" : "#E5E5DF"]}
        position={[0, -5.38, 0]}
      />

      {/* Labeled XYZ Reference Triad & 5 mm scale bar inside visible phantom bed */}
      <group position={[-11.0, -5.2, 6.2]}>
        <Line points={[[0, 0, 0], [2.6, 0, 0]]} color={faultColor} lineWidth={2} />
        <Line points={[[0, 0, 0], [0, 2.6, 0]]} color={verifiedColor} lineWidth={2} />
        <Line points={[[0, 0, 0], [0, 0, 2.6]]} color={intentColor} lineWidth={2} />
        <Html position={[3.0, 0, 0]} center style={{ pointerEvents: "none" }}>
          <span className="numeral text-[10px] font-semibold text-[var(--text-meta)]">+X</span>
        </Html>
        <Html position={[0, 3.0, 0]} center style={{ pointerEvents: "none" }}>
          <span className="numeral text-[10px] font-semibold text-[var(--text-meta)]">+Y</span>
        </Html>
        <Html position={[0, 0, 3.0]} center style={{ pointerEvents: "none" }}>
          <span className="numeral text-[10px] font-semibold text-[var(--text-meta)]">+Z</span>
        </Html>
      </group>
      <group position={[-11.0, -5.2, 7.6]}>
        <Line points={[[0, 0, 0], [5, 0, 0]]} color={isDark ? "#9EA8B6" : "#4B4E55"} lineWidth={2} />
        <Line points={[[0, 0, -0.3], [0, 0, 0.3]]} color={isDark ? "#9EA8B6" : "#4B4E55"} lineWidth={2} />
        <Line points={[[5, 0, -0.3], [5, 0, 0.3]]} color={isDark ? "#9EA8B6" : "#4B4E55"} lineWidth={2} />
        <Html position={[2.5, 0.15, 0.7]} center style={{ pointerEvents: "none" }}>
          <span className="numeral text-[10px] font-semibold text-[var(--text-muted)] whitespace-nowrap">
            5 mm
          </span>
        </Html>
      </group>

      {/* Matte Carotid Artery Capsule + Clean 2.00 mm End Shell Rings (zero tip occlusion) */}
      <group rotation={[0, 0, Math.PI / 2]}>
        <mesh>
          <capsuleGeometry args={[vesselR, 18, 20, 36]} />
          <meshStandardMaterial
            color="#98323D"
            roughness={0.86}
            metalness={0.0}
          />
        </mesh>

        <mesh>
          <capsuleGeometry args={[shellR, 18, 20, 36]} />
          <meshStandardMaterial
            color={cbfActive ? amberColor : intentColor}
            transparent
            opacity={cbfActive ? 0.16 : 0.10}
            roughness={0.5}
            depthWrite={false}
          />
        </mesh>

        {[-10, 10].map((yOff) => (
          <mesh key={yOff} position={[0, yOff, 0]} rotation={[Math.PI / 2, 0, 0]}>
            <torusGeometry args={[shellR, 0.055, 8, 56]} />
            <meshBasicMaterial
              color={intentColor}
              transparent
              opacity={0.45}
            />
          </mesh>
        ))}
      </group>

      {/* Nearest-point distance measurement witness segment d(x) with clean lateral offset label */}
      <Line
        points={[tip, witness]}
        color={cbfActive ? faultColor : isDark ? "#AAB2BF" : "#4B4E55"}
        lineWidth={2.0}
        dashed
        dashSize={0.32}
        gapSize={0.22}
      />
      <mesh position={witness}>
        <sphereGeometry args={[0.26, 16, 16]} />
        <meshBasicMaterial color={cbfActive ? faultColor : "#98323D"} />
      </mesh>
      <Line
        points={[witnessMid, [witnessMid[0] - 2.3, witnessMid[1] + 0.1, witnessMid[2] + 0.6]]}
        color={isDark ? "#9EA8B6" : "#686B72"}
        lineWidth={1}
      />
      <Html
        position={[witnessMid[0] - 3.6, witnessMid[1] + 0.2, witnessMid[2] + 0.6]}
        center
        style={{ pointerEvents: "none" }}
      >
        <div className="numeral text-[11px] font-semibold px-1.5 py-0.5 rounded bg-[var(--bg-surface)] text-[var(--text-ink)] border border-[var(--border-strong)] whitespace-nowrap">
          d(x) = {(snapshot?.signed_dist_mm ?? 0).toFixed(2)} mm
        </div>
      </Html>

      {/* Muted observed hardware trail */}
      <Line points={trailPoints} color={verifiedColor} lineWidth={1.8} />

      {/* Raw untrusted AI intent path to target */}
      {!snapshot?.planner_frozen && (
        <Line
          points={[tip, target]}
          color={intentColor}
          lineWidth={1.8}
          dashed
          dashSize={0.45}
          gapSize={0.35}
        />
      )}

      {/* Shared-origin Proposed vs CBF-Projected Applied velocity arrows */}
      {cbfActive && (
        <>
          <Line points={[tip, rawVecEnd]} color={faultColor} lineWidth={2.2} dashed dashSize={0.3} gapSize={0.2} />
          <VectorArrowhead origin={rawVecEnd} dir={rawArrowDir} color={faultColor} />
          <Line points={[tip, safeVecEnd]} color={amberColor} lineWidth={3.2} />
          <VectorArrowhead origin={safeVecEnd} dir={safeArrowDir} color={amberColor} />
        </>
      )}

      {/* Brushed Titanium Surgical Micro-Tip */}
      <group position={tip}>
        <group rotation={[0, 0, -Math.PI * 0.22]}>
          <mesh position={[0, 3.2, 0]}>
            <cylinderGeometry args={[0.22, 0.34, 6.4, 24]} />
            <meshStandardMaterial
              color={tipGhost ? "#7A828F" : "#BAC3CF"}
              metalness={0.62}
              roughness={0.38}
              transparent={tipGhost}
              opacity={tipGhost ? 0.35 : 1}
              wireframe={tipGhost}
            />
          </mesh>
        </group>
        <mesh>
          <sphereGeometry args={[0.42, 24, 24]} />
          <meshStandardMaterial
            color={tipGhost ? amberColor : verifiedColor}
            emissive={tipGhost ? amberColor : verifiedColor}
            emissiveIntensity={0.18}
            metalness={0.22}
            roughness={0.38}
          />
        </mesh>
        <Line points={[[0, 0, 0], [-2.1, 2.1, 0]]} color={isDark ? "#9EA8B6" : "#686B72"} lineWidth={1} />
        <Html position={[-2.4, 2.4, 0]} center style={{ pointerEvents: "none" }}>
          <div className="numeral text-[11px] font-semibold px-1.5 py-0.5 rounded bg-[var(--bg-surface)] text-[var(--text-ink)] border border-[var(--border-strong)] whitespace-nowrap">
            {tipGhost ? "Last confirmed pose" : "Tip (PCI BAR0)"}
          </div>
        </Html>
      </group>

      {/* Interactive 3D AI Target Handle */}
      <group
        position={target}
        onPointerDown={(e) => {
          e.stopPropagation();
          setDragging(true);
        }}
      >
        <mesh>
          <octahedronGeometry args={[0.62, 0]} />
          <meshStandardMaterial
            color={intentColor}
            emissive={intentColor}
            emissiveIntensity={dragging ? 0.55 : 0.2}
            wireframe={!dragging}
          />
        </mesh>
        <Line points={[[0, 0, 0], [2.4, -0.7, 0]]} color={intentColor} lineWidth={1} />
        <Html position={[2.8, -0.8, 0]} center style={{ pointerEvents: "none" }}>
          <div className="numeral text-[11px] font-medium px-1.5 py-0.5 rounded bg-[var(--bg-surface)] text-[var(--text-ink)] border border-[var(--border-line)] whitespace-nowrap">
            AI target (drag)
          </div>
        </Html>
      </group>
    </>
  );
}

export function SurgicalStage3D(props: SurgicalStage3DProps) {
  return (
    <div
      data-testid="stage-viewport"
      className="relative w-full h-full min-w-0"
    >
      <Canvas
        dpr={[1, 2]}
        camera={{ position: [0, 16.5, 39.0], fov: 35, near: 0.5, far: 180 }}
        onKeyDown={(e) => {
          const curr = props.snapshot?.intent_target_mm ?? [9.5, 6.2, 0.6];
          const step = 1.2;
          if (e.key === "ArrowLeft") props.onSetTarget(curr[0] - step, curr[1], curr[2]);
          if (e.key === "ArrowRight") props.onSetTarget(curr[0] + step, curr[1], curr[2]);
          if (e.key === "ArrowUp") props.onSetTarget(curr[0], curr[1] + step, curr[2]);
          if (e.key === "ArrowDown") props.onSetTarget(curr[0], curr[1] - step, curr[2]);
        }}
      >
        <SceneContents {...props} />
      </Canvas>

      {/* Top-left stage provenance & grid spec tag */}
      <div className="pointer-events-none absolute top-3 left-4 flex items-center gap-2 text-[12px] font-medium text-[var(--text-meta)]">
        <span>Synthetic carotid phantom · 2.00 mm CBF shell · 2 mm grid</span>
      </div>

      {/* Bottom-left static millimeter scale note anchored inside stage bounds */}
      <div className="pointer-events-none absolute bottom-3 left-4 text-[11px] numeral text-[var(--text-muted)] bg-[var(--bg-surface)]/92 border border-[var(--border-line)] rounded px-2.5 py-1">
        Workcell origin (0,0,0) · R_vessel {(props.snapshot?.carotid_radius_mm ?? 3.2).toFixed(2)} mm
      </div>

      {/* Bottom-right vector legend inside the stage (12px minimum) */}
      <div className="pointer-events-none absolute bottom-3 right-4 flex items-center gap-3.5 text-[12px] text-[var(--text-muted)] bg-[var(--bg-surface)]/92 border border-[var(--border-line)] rounded px-2.5 py-1">
        <span className="inline-flex items-center gap-1.5">
          <span className="w-3.5 h-[2px] border-t-2 border-dashed border-[#0E6E86] dark:border-[#79BCC8]" />
          Proposed
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-3.5 h-[2.5px] bg-[#9A6300] dark:bg-[#E0AE58]" />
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
