#ifndef AEGIS_CBF_MATH_H
#define AEGIS_CBF_MATH_H

#include "aegis_protocol.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    aegis_vec3_t seg_a_mm;
    aegis_vec3_t seg_b_mm;
    double       base_radius_mm;
    double       pulse_amp_mm;
} aegis_capsule_t;

typedef struct {
    aegis_capsule_t trunk;
    aegis_capsule_t branch;
    double          cardiac_freq_hz;
} aegis_bifurcation_t;

/* Single carotid trunk capsule */
aegis_capsule_t aegis_default_carotid_capsule(void);

/* 2-capsule carotid bifurcation (common trunk + upper external branch) */
aegis_bifurcation_t aegis_default_carotid_bifurcation(void);

/* Rigid surgical laser probe shaft endpoint given tip position */
aegis_vec3_t aegis_probe_shaft_end(const aegis_vec3_t *tip_pos_mm);

/* Clamp tip position to shared physical workspace bounds */
aegis_vec3_t aegis_clamp_workspace_pos(aegis_vec3_t p);

/* Effective vessel radius r(phi) and analytical time derivative r_dot(phi) at cardiac frequency */
double aegis_capsule_radius_at(const aegis_capsule_t *cap, double cardiac_phase);
double aegis_capsule_radius_dot(const aegis_capsule_t *cap, double cardiac_phase, double freq_hz);

/* Signed distance from point tip_pos_mm to single capsule surface (>0 outside, <0 inside) */
double aegis_capsule_sdf(
    const aegis_vec3_t *p_mm,
    const aegis_capsule_t *cap,
    double cardiac_phase,
    aegis_vec3_t *grad_out
);

/* Minimum clearance across tip + full 28 mm laser shaft against carotid bifurcation */
double aegis_bifurcation_probe_sdf(
    const aegis_vec3_t *tip_pos_mm,
    const aegis_bifurcation_t *bif,
    double cardiac_phase,
    aegis_vec3_t *grad_out,
    aegis_vec3_t *probe_pt_out,
    aegis_vec3_t *wall_pt_out,
    double *r_dot_out,
    double *tip_clear_out,
    double *shaft_clear_out,
    int32_t *branch_out
);

/* Smooth Lipschitz Time-Varying CBF filter on full 2-capsule carotid bifurcation + rigid laser shaft */
cbf_result_t aegis_cbf_project_bifurcation(
    const aegis_vec3_t *tip_pos_mm,
    const double raw_vel_mm_s[3],
    const aegis_bifurcation_t *bif,
    double cardiac_phase,
    double d_min_mm,
    double alpha,
    double dt_sec,
    uint32_t laser_req_mw
);

/* Single-capsule wrapper for host harness / unit compatibility */
cbf_result_t aegis_cbf_project(
    const aegis_vec3_t *tip_pos_mm,
    const double raw_vel_mm_s[3],
    const aegis_capsule_t *cap,
    double cardiac_phase,
    double d_min_mm,
    double alpha,
    uint32_t laser_req_mw
);

#ifdef __cplusplus
}
#endif

#endif /* AEGIS_CBF_MATH_H */
