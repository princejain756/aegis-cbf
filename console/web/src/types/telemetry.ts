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

export interface AegisSyncAck {
  nonce: string;
  elapsed_ms: number;
}

export type PlannerModeId =
  | "mlp_resection"
  | "adversarial_shortcut"
  | "tangential_saturation"
  | "stale_epoch_replay";

export type ActiveBranchCode = 0 | 1;

export interface BarrierSample {
  elapsed_ms: number;
  rx_ms?: number;
  authority_epoch?: number;
  motion_mode?: AegisTelemetrySnapshot["motion_mode"];
  signed_dist_mm: number;
  cbf_h_mm: number;
  carotid_radius_mm: number;
  tip_clearance_mm: number;
  shaft_clearance_mm: number;
  applied_laser_mw: number;
  actuator_output_confirmed: boolean;
  cbf_active: boolean;
  infeasible_hold: boolean;
}

export interface AegisTelemetrySnapshot {
  schema: number;
  source: string;
  boot_session: string;
  arbiter_incarnation?: string;
  arbiter_restarts_count?: number;
  session_witness_persisted?: boolean;
  disarm_ack?: {
    request_id: string;
    epoch: number;
    elapsed_ms: number;
    operator_id: string;
    boot_session?: string;
    arbiter_incarnation?: string;
  };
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
  planner_mode: number;
  planner_mode_label: string;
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
  tip_clearance_mm: number;
  shaft_clearance_mm: number;
  active_branch: ActiveBranchCode | number;
  cbf_h_mm: number;
  min_clearance_mm: number;
  min_cbf_h_mm: number;
  cbf_psi: number;
  cbf_active: boolean;
  laser_latched_off: boolean;
  actuator_output_confirmed?: boolean;
  infeasible_hold: boolean;
  applied_laser_mw: number;
  cbf_projections_count: number;
  total_control_ticks: number;
  boundary_breaches_count: number;
  secpol_denials_count: number;
  arbiter_role_denials_count?: number;
  rearm_rejections_count?: number;
  last_secpol_errno: number;
  stale_epochs_rejected: number;
  lease_expiries_count: number;
  driver_recoveries_count: number;
  lost_encoder_steps: number;
  last_planner_seq: number;
  last_actuated_seq: number;
  edu_bar0_id: string;
  edu_bar0_liveness: string;
  edu_irq_count: number;
  edu_irq_raised_count: number;
  edu_irq_handled_count: number;
  edu_irq_vector: number;
  edu_irq_attached: boolean;
  ckpt_generation: number;
  ckpt_crc_valid: boolean;
  sync?: AegisSyncAck;
  receipt: AegisReceipt;
  events: AegisEventRow[];
}

export type FeedFreshness = "fresh" | "delayed" | "unavailable";

export type OperatorAuthorityPhase =
  | "HELD_CONFIRMED"
  | "REARM_PENDING"
  | "AUTHORITY_UNCONFIRMED"
  | "ACTIVE_CONFIRMED"
  | "DISARM_PENDING";
