export interface AegisEventRow {
  seq: number;
  elapsed_ms: number;
  source: string;
  event: string;
  outcome: string;
  detail: string;
}

export interface AegisReceipt {
  request_id: string;
  prev_epoch: number;
  new_epoch: number;
  elapsed_ms: number;
}

export interface AegisTelemetrySnapshot {
  schema: number;
  source: string;
  boot_session: string;
  elapsed_ms: number;
  authority_epoch: number;
  revoked_epoch: number;
  event_seq: number;
  planner_pid: number;
  prev_planner_pid: number;
  arbiter_pid: number;
  driver_pid: number;
  prev_driver_pid: number;
  planner_frozen: boolean;
  driver_online: boolean;
  motion_mode: "MOTION_ALLOWED" | "MOTION_LIMITED" | "MOTION_INHIBITED";
  authority_label: string;
  last_reject_reason: string;
  rearm_eligible: boolean;
  rearm_block_reason: string;
  recent_secpol_denial: boolean;
  lease_remaining_ms: number;
  cardiac_phase: number;
  tip_pos_mm: [number, number, number];
  wall_witness_mm: [number, number, number];
  intent_target_mm: [number, number, number];
  raw_vel_mm_s: [number, number, number];
  safe_vel_mm_s: [number, number, number];
  carotid_radius_mm: number;
  signed_dist_mm: number;
  cbf_h_mm: number;
  min_clearance_mm: number;
  cbf_psi: number;
  cbf_active: boolean;
  laser_latched_off: boolean;
  applied_laser_mw: number;
  cbf_projections_count: number;
  boundary_breaches_count: number;
  secpol_denials_count: number;
  stale_epochs_rejected: number;
  lease_expiries_count: number;
  driver_recoveries_count: number;
  lost_encoder_steps: number;
  edu_bar0_id: string;
  edu_bar0_liveness: string;
  edu_irq_count: number;
  receipt: AegisReceipt;
  events: AegisEventRow[];
}

export type FeedFreshness = "fresh" | "delayed" | "unavailable";
