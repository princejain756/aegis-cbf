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

/* Default anatomical carotid keep-out capsule in surgical workcell coordinates (mm) */
aegis_capsule_t aegis_default_carotid_capsule(void);

/* Effective vessel radius at normalized cardiac phase [0, 1) */
double aegis_capsule_radius_at(const aegis_capsule_t *cap, double cardiac_phase);

/* Signed distance from tip p_mm to capsule surface (>0 outside, <0 inside) and outward unit gradient */
double aegis_capsule_sdf(
    const aegis_vec3_t *p_mm,
    const aegis_capsule_t *cap,
    double cardiac_phase,
    aegis_vec3_t *grad_out
);

/* Closed-form 3D Control Barrier Function filter + deterministic laser energy interlock */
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
