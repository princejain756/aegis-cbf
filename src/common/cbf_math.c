#include "cbf_math.h"

#include <math.h>
#include <stddef.h>

#define TWO_PI 6.28318530717958647692

static double clamp01(double v) {
    if (v < 0.0) return 0.0;
    if (v > 1.0) return 1.0;
    return v;
}

static bool vec3_is_finite_xyz(const aegis_vec3_t *v) {
    return v != NULL && isfinite(v->x) && isfinite(v->y) && isfinite(v->z);
}

static bool vec3_arr_is_finite(const double v[3]) {
    return v != NULL && isfinite(v[0]) && isfinite(v[1]) && isfinite(v[2]);
}

static bool capsule_is_valid(const aegis_capsule_t *cap) {
    return cap != NULL &&
           vec3_is_finite_xyz(&cap->seg_a_mm) &&
           vec3_is_finite_xyz(&cap->seg_b_mm) &&
           isfinite(cap->base_radius_mm) && cap->base_radius_mm > 0.1 &&
           isfinite(cap->pulse_amp_mm) && cap->pulse_amp_mm >= 0.0 &&
           cap->pulse_amp_mm < cap->base_radius_mm;
}

aegis_capsule_t aegis_default_carotid_capsule(void) {
    aegis_capsule_t cap;
    cap.seg_a_mm = (aegis_vec3_t){ -18.0, 0.0, 0.0 };
    cap.seg_b_mm = (aegis_vec3_t){  18.0, 0.0, 0.0 };
    cap.base_radius_mm = 3.20;
    cap.pulse_amp_mm   = 0.30;
    return cap;
}

aegis_bifurcation_t aegis_default_carotid_bifurcation(void) {
    aegis_bifurcation_t bif;
    bif.trunk = aegis_default_carotid_capsule();
    bif.branch.seg_a_mm = (aegis_vec3_t){ -0.5, 0.0, 0.0 };
    bif.branch.seg_b_mm = (aegis_vec3_t){ 16.5, 3.0, 0.0 };
    bif.branch.base_radius_mm = 2.35;
    bif.branch.pulse_amp_mm   = 0.22;
    bif.cardiac_freq_hz = 1.15;
    return bif;
}

aegis_vec3_t aegis_probe_shaft_end(const aegis_vec3_t *tip_pos_mm) {
    /* Unit axis from tip (+0.62, +0.76, +0.18), normalized = (0.6213, 0.7616, 0.1804) */
    const double ux = 0.621303;
    const double uy = 0.761598;
    const double uz = 0.180378;
    if (!vec3_is_finite_xyz(tip_pos_mm)) {
        return (aegis_vec3_t){ 0.0, 0.0, 0.0 };
    }
    return (aegis_vec3_t){
        tip_pos_mm->x + ux * AEGIS_SHAFT_LEN_MM,
        tip_pos_mm->y + uy * AEGIS_SHAFT_LEN_MM,
        tip_pos_mm->z + uz * AEGIS_SHAFT_LEN_MM
    };
}

static double clamp_range(double v, double lo, double hi) {
    if (!isfinite(v)) return lo;
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}

aegis_vec3_t aegis_clamp_workspace_pos(aegis_vec3_t p) {
    aegis_vec3_t out;
    out.x = clamp_range(p.x, AEGIS_WS_X_MIN, AEGIS_WS_X_MAX);
    out.y = clamp_range(p.y, AEGIS_WS_Y_MIN, AEGIS_WS_Y_MAX);
    out.z = clamp_range(p.z, AEGIS_WS_Z_MIN, AEGIS_WS_Z_MAX);
    return out;
}

double aegis_capsule_radius_at(const aegis_capsule_t *cap, double cardiac_phase) {
    if (!capsule_is_valid(cap) || !isfinite(cardiac_phase)) {
        return 3.50;
    }
    double wave = 0.5 * (1.0 + sin(TWO_PI * cardiac_phase));
    return cap->base_radius_mm + cap->pulse_amp_mm * wave;
}

double aegis_capsule_radius_dot(const aegis_capsule_t *cap, double cardiac_phase, double freq_hz) {
    if (!capsule_is_valid(cap) || !isfinite(cardiac_phase) || !isfinite(freq_hz) || freq_hz < 0.0) {
        return 0.0;
    }
    return cap->pulse_amp_mm * (0.5 * TWO_PI * freq_hz) * cos(TWO_PI * cardiac_phase);
}

/* Exact closest points between two 3D line segments P1-Q1 (probe) and P2-Q2 (vessel centerline) */
static void seg_seg_closest(
    aegis_vec3_t p1, aegis_vec3_t q1,
    aegis_vec3_t p2, aegis_vec3_t q2,
    double *s_out, double *t_out,
    aegis_vec3_t *c1_out, aegis_vec3_t *c2_out,
    double *dist_out
) {
    double d1x = q1.x - p1.x, d1y = q1.y - p1.y, d1z = q1.z - p1.z;
    double d2x = q2.x - p2.x, d2y = q2.y - p2.y, d2z = q2.z - p2.z;
    double rx  = p1.x - p2.x, ry  = p1.y - p2.y, rz  = p1.z - p2.z;

    double a = d1x * d1x + d1y * d1y + d1z * d1z;
    double e = d2x * d2x + d2y * d2y + d2z * d2z;
    double f = d2x * rx + d2y * ry + d2z * rz;

    double s = 0.0, t = 0.0;
    if (a <= 1e-12 && e <= 1e-12) {
        s = t = 0.0;
    } else if (a <= 1e-12) {
        s = 0.0;
        t = clamp01(f / e);
    } else {
        double c = d1x * rx + d1y * ry + d1z * rz;
        if (e <= 1e-12) {
            t = 0.0;
            s = clamp01(-c / a);
        } else {
            double b = d1x * d2x + d1y * d2y + d1z * d2z;
            double denom = a * e - b * b;
            s = (denom != 0.0) ? clamp01((b * f - c * e) / denom) : 0.0;
            t = (b * s + f) / e;
            if (t < 0.0) {
                t = 0.0;
                s = clamp01(-c / a);
            } else if (t > 1.0) {
                t = 1.0;
                s = clamp01((b - c) / a);
            }
        }
    }

    aegis_vec3_t c1 = { p1.x + d1x * s, p1.y + d1y * s, p1.z + d1z * s };
    aegis_vec3_t c2 = { p2.x + d2x * t, p2.y + d2y * t, p2.z + d2z * t };
    double dx = c1.x - c2.x;
    double dy = c1.y - c2.y;
    double dz = c1.z - c2.z;
    if (s_out) *s_out = s;
    if (t_out) *t_out = t;
    if (c1_out) *c1_out = c1;
    if (c2_out) *c2_out = c2;
    if (dist_out) *dist_out = sqrt(dx * dx + dy * dy + dz * dz);
}

static double capsule_point_eval(
    const aegis_vec3_t *p_mm,
    const aegis_capsule_t *cap,
    double cardiac_phase,
    aegis_vec3_t *grad_out,
    aegis_vec3_t *wall_pt_out,
    bool *singular_out
) {
    aegis_vec3_t c1, c2;
    double dist_center = 0.0;
    seg_seg_closest(*p_mm, *p_mm, cap->seg_a_mm, cap->seg_b_mm, NULL, NULL, &c1, &c2, &dist_center);
    double dx = c1.x - c2.x;
    double dy = c1.y - c2.y;
    double dz = c1.z - c2.z;
    double r = aegis_capsule_radius_at(cap, cardiac_phase);

    if (dist_center <= 1e-6) {
        if (singular_out) *singular_out = true;
        if (grad_out) *grad_out = (aegis_vec3_t){ 0.0, 1.0, 0.0 };
        if (wall_pt_out) *wall_pt_out = (aegis_vec3_t){ c2.x, c2.y + r, c2.z };
        return -r;
    }

    if (singular_out) *singular_out = false;
    aegis_vec3_t g = { dx / dist_center, dy / dist_center, dz / dist_center };
    if (grad_out) *grad_out = g;
    if (wall_pt_out) {
        wall_pt_out->x = c2.x + g.x * r;
        wall_pt_out->y = c2.y + g.y * r;
        wall_pt_out->z = c2.z + g.z * r;
    }
    return dist_center - r;
}

double aegis_capsule_sdf(
    const aegis_vec3_t *p_mm,
    const aegis_capsule_t *cap,
    double cardiac_phase,
    aegis_vec3_t *grad_out
) {
    if (!vec3_is_finite_xyz(p_mm) || !capsule_is_valid(cap) || !isfinite(cardiac_phase)) {
        if (grad_out) *grad_out = (aegis_vec3_t){ 0.0, 1.0, 0.0 };
        return -10.0;
    }
    bool sing = false;
    return capsule_point_eval(p_mm, cap, cardiac_phase, grad_out, NULL, &sing);
}

static double capsule_shaft_eval(
    const aegis_vec3_t *tip_mm,
    const aegis_vec3_t *shaft_end_mm,
    const aegis_capsule_t *cap,
    double cardiac_phase,
    aegis_vec3_t *grad_out,
    aegis_vec3_t *probe_pt_out,
    aegis_vec3_t *wall_pt_out,
    bool *singular_out
) {
    aegis_vec3_t c1, c2;
    double dist_center = 0.0;
    seg_seg_closest(*tip_mm, *shaft_end_mm, cap->seg_a_mm, cap->seg_b_mm, NULL, NULL, &c1, &c2, &dist_center);
    double dx = c1.x - c2.x;
    double dy = c1.y - c2.y;
    double dz = c1.z - c2.z;
    double r = aegis_capsule_radius_at(cap, cardiac_phase);

    if (dist_center <= 1e-6) {
        if (singular_out) *singular_out = true;
        if (grad_out) *grad_out = (aegis_vec3_t){ 0.0, 1.0, 0.0 };
        if (probe_pt_out) *probe_pt_out = c1;
        if (wall_pt_out) *wall_pt_out = (aegis_vec3_t){ c2.x, c2.y + r, c2.z };
        return -r;
    }

    if (singular_out) *singular_out = false;
    aegis_vec3_t g = { dx / dist_center, dy / dist_center, dz / dist_center };
    if (grad_out) *grad_out = g;
    if (probe_pt_out) *probe_pt_out = c1;
    if (wall_pt_out) {
        wall_pt_out->x = c2.x + g.x * r;
        wall_pt_out->y = c2.y + g.y * r;
        wall_pt_out->z = c2.z + g.z * r;
    }
    return dist_center - r;
}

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
) {
    aegis_vec3_t def_grad = { 0.0, 1.0, 0.0 };
    if (!vec3_is_finite_xyz(tip_pos_mm) || !bif ||
        !capsule_is_valid(&bif->trunk) || !capsule_is_valid(&bif->branch) ||
        !isfinite(cardiac_phase) || !isfinite(bif->cardiac_freq_hz) || bif->cardiac_freq_hz < 0.0) {
        if (grad_out) *grad_out = def_grad;
        if (probe_pt_out) *probe_pt_out = (aegis_vec3_t){ 0.0, 0.0, 0.0 };
        if (wall_pt_out) *wall_pt_out = (aegis_vec3_t){ 0.0, 0.0, 0.0 };
        if (r_dot_out) *r_dot_out = 0.0;
        if (tip_clear_out) *tip_clear_out = -10.0;
        if (shaft_clear_out) *shaft_clear_out = -10.0;
        if (branch_out) *branch_out = 0;
        return -10.0;
    }

    aegis_vec3_t shaft_end = aegis_probe_shaft_end(tip_pos_mm);

    /* Evaluate tip clearance against both trunk and branch */
    aegis_vec3_t g_tip0, w_tip0, g_tip1, w_tip1;
    bool s_t0 = false, s_t1 = false;
    double d_tip0 = capsule_point_eval(tip_pos_mm, &bif->trunk, cardiac_phase, &g_tip0, &w_tip0, &s_t0);
    double d_tip1 = capsule_point_eval(tip_pos_mm, &bif->branch, cardiac_phase, &g_tip1, &w_tip1, &s_t1);
    double min_tip = (d_tip0 <= d_tip1) ? d_tip0 : d_tip1;

    /* Evaluate full 28 mm laser shaft clearance against both trunk and branch */
    aegis_vec3_t g_sh0, p_sh0, w_sh0, g_sh1, p_sh1, w_sh1;
    bool s_s0 = false, s_s1 = false;
    double d_sh0 = capsule_shaft_eval(tip_pos_mm, &shaft_end, &bif->trunk, cardiac_phase, &g_sh0, &p_sh0, &w_sh0, &s_s0);
    double d_sh1 = capsule_shaft_eval(tip_pos_mm, &shaft_end, &bif->branch, cardiac_phase, &g_sh1, &p_sh1, &w_sh1, &s_s1);
    double min_shaft = (d_sh0 <= d_sh1) ? d_sh0 : d_sh1;

    if (tip_clear_out) *tip_clear_out = min_tip;
    if (shaft_clear_out) *shaft_clear_out = min_shaft;

    if (s_t0 || s_t1 || s_s0 || s_s1) {
        if (grad_out) *grad_out = def_grad;
        if (probe_pt_out) *probe_pt_out = *tip_pos_mm;
        if (wall_pt_out) *wall_pt_out = *tip_pos_mm;
        if (r_dot_out) *r_dot_out = 0.0;
        if (branch_out) *branch_out = 0;
        return -10.0;
    }

    int32_t active_branch = (d_sh0 <= d_sh1) ? 0 : 1;
    const aegis_capsule_t *active_cap = (active_branch == 0) ? &bif->trunk : &bif->branch;
    aegis_vec3_t g = (active_branch == 0) ? g_sh0 : g_sh1;
    aegis_vec3_t ppt = (active_branch == 0) ? p_sh0 : p_sh1;
    aegis_vec3_t wpt = (active_branch == 0) ? w_sh0 : w_sh1;

    if (grad_out) *grad_out = g;
    if (probe_pt_out) *probe_pt_out = ppt;
    if (wall_pt_out) *wall_pt_out = wpt;
    if (branch_out) *branch_out = active_branch;
    if (r_dot_out) {
        *r_dot_out = aegis_capsule_radius_dot(active_cap, cardiac_phase, bif->cardiac_freq_hz);
    }
    return min_shaft;
}

static bool clamp_tan_preserving_normal(
    double u[3],
    aegis_vec3_t n,
    double max_speed
) {
    double u_perp = n.x * u[0] + n.y * u[1] + n.z * u[2];
    if (!isfinite(u_perp) || fabs(u_perp) > max_speed + 1e-9) {
        return false;
    }
    double u_tan[3] = {
        u[0] - u_perp * n.x,
        u[1] - u_perp * n.y,
        u[2] - u_perp * n.z
    };
    double tan_mag = sqrt(u_tan[0] * u_tan[0] + u_tan[1] * u_tan[1] + u_tan[2] * u_tan[2]);
    double max_tan = sqrt(fmax(0.0, max_speed * max_speed - u_perp * u_perp));
    if (tan_mag > max_tan && tan_mag > 1e-12) {
        double ts = max_tan / tan_mag;
        u_tan[0] *= ts;
        u_tan[1] *= ts;
        u_tan[2] *= ts;
    }
    u[0] = u_perp * n.x + u_tan[0];
    u[1] = u_perp * n.y + u_tan[1];
    u[2] = u_perp * n.z + u_tan[2];
    return true;
}

/* Exact closed-form L2-optimal active-set QP solver for 2 linear half-space constraints:
 * min 0.5 * ||u - u_ai||^2   s.t.   g0 . u >= b0,  g1 . u >= b1  (||g0|| = ||g1|| = 1).
 * Evaluates empty, single-active, and dual-active Gram-matrix KKT candidates cleanly. */
static bool solve_dual_cbf_qp(
    const double u_ai[3],
    const aegis_vec3_t *g0,
    double b0,
    const aegis_vec3_t *g1,
    double b1,
    double u_out[3],
    bool *out_active
) {
    double g0u = g0->x * u_ai[0] + g0->y * u_ai[1] + g0->z * u_ai[2];
    double g1u = g1->x * u_ai[0] + g1->y * u_ai[1] + g1->z * u_ai[2];
    double s0 = g0u - b0;
    double s1 = g1u - b1;
    const double tol = 1e-10;

    if (s0 >= 0.0 && s1 >= 0.0) {
        u_out[0] = u_ai[0];
        u_out[1] = u_ai[1];
        u_out[2] = u_ai[2];
        *out_active = false;
        return true;
    }

    *out_active = true;
    double best_cost = 1e30;
    bool found = false;
    double best_u[3] = { 0.0, 0.0, 0.0 };

    /* Candidate 1: constraint 0 active (lambda0 = -s0 > 0, lambda1 = 0) */
    if (s0 < 0.0) {
        double c1[3] = {
            u_ai[0] - s0 * g0->x,
            u_ai[1] - s0 * g0->y,
            u_ai[2] - s0 * g0->z
        };
        double chk1 = g1->x * c1[0] + g1->y * c1[1] + g1->z * c1[2] - b1;
        if (chk1 >= -tol) {
            double cost = s0 * s0;
            if (!found || cost < best_cost) {
                best_cost = cost;
                best_u[0] = c1[0]; best_u[1] = c1[1]; best_u[2] = c1[2];
                found = true;
            }
        }
    }

    /* Candidate 2: constraint 1 active (lambda0 = 0, lambda1 = -s1 > 0) */
    if (s1 < 0.0) {
        double c2[3] = {
            u_ai[0] - s1 * g1->x,
            u_ai[1] - s1 * g1->y,
            u_ai[2] - s1 * g1->z
        };
        double chk0 = g0->x * c2[0] + g0->y * c2[1] + g0->z * c2[2] - b0;
        if (chk0 >= -tol) {
            double cost = s1 * s1;
            if (!found || cost < best_cost) {
                best_cost = cost;
                best_u[0] = c2[0]; best_u[1] = c2[1]; best_u[2] = c2[2];
                found = true;
            }
        }
    }

    /* Candidate 3: both constraints active (exact 2x2 Gram matrix KKT system) */
    double dot01 = g0->x * g1->x + g0->y * g1->y + g0->z * g1->z;
    double det = 1.0 - dot01 * dot01;
    if (det > 1e-9) {
        double rhs0 = -s0;
        double rhs1 = -s1;
        double lam0 = (rhs0 - dot01 * rhs1) / det;
        double lam1 = (rhs1 - dot01 * rhs0) / det;
        if (lam0 >= -tol && lam1 >= -tol) {
            if (lam0 < 0.0) lam0 = 0.0;
            if (lam1 < 0.0) lam1 = 0.0;
            double c3[3] = {
                u_ai[0] + lam0 * g0->x + lam1 * g1->x,
                u_ai[1] + lam0 * g0->y + lam1 * g1->y,
                u_ai[2] + lam0 * g0->z + lam1 * g1->z
            };
            double chk0 = g0->x * c3[0] + g0->y * c3[1] + g0->z * c3[2] - b0;
            double chk1 = g1->x * c3[0] + g1->y * c3[1] + g1->z * c3[2] - b1;
            if (chk0 >= -tol && chk1 >= -tol) {
                double dx = c3[0] - u_ai[0];
                double dy = c3[1] - u_ai[1];
                double dz = c3[2] - u_ai[2];
                double cost = dx * dx + dy * dy + dz * dz;
                if (!found || cost < best_cost) {
                    best_cost = cost;
                    best_u[0] = c3[0]; best_u[1] = c3[1]; best_u[2] = c3[2];
                    found = true;
                }
            }
        }
    } else if (!found && dot01 < 0.0) {
        /* Opposing parallel normals: infeasible if half-spaces do not intersect */
        if (b0 + b1 > tol) {
            return false;
        }
    }

    if (!found) {
        return false;
    }
    u_out[0] = best_u[0];
    u_out[1] = best_u[1];
    u_out[2] = best_u[2];
    return true;
}

cbf_result_t aegis_cbf_project_bifurcation(
    const aegis_vec3_t *tip_pos_mm,
    const double raw_vel_mm_s[3],
    const aegis_bifurcation_t *bif,
    double cardiac_phase,
    double d_min_mm,
    double alpha,
    double dt_sec,
    uint32_t laser_req_mw
) {
    cbf_result_t out;
    out.raw_vel_mm_s[0] = out.raw_vel_mm_s[1] = out.raw_vel_mm_s[2] = 0.0;
    out.safe_vel_mm_s[0] = out.safe_vel_mm_s[1] = out.safe_vel_mm_s[2] = 0.0;
    out.signed_dist_mm = -10.0;
    out.tip_clearance_mm = -10.0;
    out.shaft_clearance_mm = -10.0;
    out.cbf_h_mm = -10.0;
    out.cbf_psi = -10.0;
    out.active_r_dot_mm_s = 0.0;
    out.active_branch = 0;
    out.cbf_active = true;
    out.laser_latched_off = true;
    out.infeasible_hold = true;
    out.applied_laser_mw = 0u;
    out.wall_witness_mm = (aegis_vec3_t){ 0.0, 0.0, 0.0 };
    out.active_probe_pt_mm = (aegis_vec3_t){ 0.0, 0.0, 0.0 };

    if (!vec3_is_finite_xyz(tip_pos_mm) || !vec3_arr_is_finite(raw_vel_mm_s) ||
        !bif || !capsule_is_valid(&bif->trunk) || !capsule_is_valid(&bif->branch) ||
        !isfinite(cardiac_phase) || !isfinite(d_min_mm) || d_min_mm <= 0.0 ||
        !isfinite(alpha) || alpha <= 0.0 || !isfinite(dt_sec) || dt_sec <= 0.0 || dt_sec > 0.25) {
        return out;
    }

    for (int i = 0; i < 3; i++) {
        out.raw_vel_mm_s[i] = raw_vel_mm_s[i];
    }

    aegis_vec3_t grad = { 0.0, 1.0, 0.0 };
    aegis_vec3_t probe_pt = *tip_pos_mm;
    aegis_vec3_t wall_pt = *tip_pos_mm;
    double r_dot = 0.0, tip_cl = 0.0, shaft_cl = 0.0;
    int32_t active_branch = 0;

    double dist = aegis_bifurcation_probe_sdf(
        tip_pos_mm, bif, cardiac_phase,
        &grad, &probe_pt, &wall_pt, &r_dot, &tip_cl, &shaft_cl, &active_branch
    );

    out.signed_dist_mm = dist;
    out.tip_clearance_mm = tip_cl;
    out.shaft_clearance_mm = shaft_cl;
    out.cbf_h_mm = dist - d_min_mm;
    out.active_r_dot_mm_s = r_dot;
    out.active_branch = active_branch;
    out.wall_witness_mm = wall_pt;
    out.active_probe_pt_mm = probe_pt;

    /* Fail closed on centerline singularity / deep interior */
    if (dist <= -bif->branch.base_radius_mm) {
        return out;
    }

    double u_ai[3] = { raw_vel_mm_s[0], raw_vel_mm_s[1], raw_vel_mm_s[2] };
    double speed = sqrt(u_ai[0] * u_ai[0] + u_ai[1] * u_ai[1] + u_ai[2] * u_ai[2]);
    if (speed > AEGIS_MAX_TIP_SPEED_MM_S && speed > 1e-12) {
        double scale = AEGIS_MAX_TIP_SPEED_MM_S / speed;
        u_ai[0] *= scale;
        u_ai[1] *= scale;
        u_ai[2] *= scale;
    }

    /* Evaluate BOTH trunk (0) and external branch (1) constraints for simultaneous dual-capsule CBF */
    aegis_vec3_t shaft_end = aegis_probe_shaft_end(tip_pos_mm);
    aegis_vec3_t g0 = grad, p0, w0, g1 = grad, p1, w1;
    bool s0 = false, s1 = false;
    double d0 = capsule_shaft_eval(tip_pos_mm, &shaft_end, &bif->trunk, cardiac_phase, &g0, &p0, &w0, &s0);
    double d1 = capsule_shaft_eval(tip_pos_mm, &shaft_end, &bif->branch, cardiac_phase, &g1, &p1, &w1, &s1);
    if (s0 || s1) {
        return out;
    }

    const aegis_capsule_t *caps[2] = { &bif->trunk, &bif->branch };
    double ds[2] = { d0, d1 };
    aegis_vec3_t gs[2] = { g0, g1 };
    double r_dots[2];
    double h_ctrls[2];
    double req_perps[2];

    for (int i = 0; i < 2; i++) {
        double r_now = aegis_capsule_radius_at(caps[i], cardiac_phase);
        double r_max = caps[i]->base_radius_mm + caps[i]->pulse_amp_mm;
        double pulse_headroom = (r_max > r_now) ? (r_max - r_now) : 0.0;
        r_dots[i] = aegis_capsule_radius_dot(caps[i], cardiac_phase, bif->cardiac_freq_hz);
        double max_r_dot = caps[i]->pulse_amp_mm * (0.5 * TWO_PI * bif->cardiac_freq_hz);
        double zoh_margin = max_r_dot * dt_sec + 0.020;
        h_ctrls[i] = (ds[i] - d_min_mm) - pulse_headroom - zoh_margin;
        req_perps[i] = r_dots[i] - alpha * h_ctrls[i];
        if (req_perps[i] > AEGIS_MAX_TIP_SPEED_MM_S) {
            return out;
        }
    }

    double act_dot_u = grad.x * u_ai[0] + grad.y * u_ai[1] + grad.z * u_ai[2];
    out.cbf_psi = act_dot_u - r_dot + alpha * h_ctrls[active_branch];

    double u_safe[3] = { u_ai[0], u_ai[1], u_ai[2] };
    out.cbf_active = false;

    /* Exact closed-form 2-constraint L2-optimal active-set QP + normal-preserving tangential clamp */
    bool qp_active = false;
    if (!solve_dual_cbf_qp(u_ai, &gs[0], req_perps[0], &gs[1], req_perps[1], u_safe, &qp_active)) {
        return out;
    }
    if (qp_active) {
        out.cbf_active = true;
    }
    double cur_sp = sqrt(u_safe[0] * u_safe[0] + u_safe[1] * u_safe[1] + u_safe[2] * u_safe[2]);
    if (cur_sp > AEGIS_MAX_TIP_SPEED_MM_S + 1e-9) {
        if (!clamp_tan_preserving_normal(u_safe, grad, AEGIS_MAX_TIP_SPEED_MM_S)) {
            return out;
        }
        out.cbf_active = true;
    }

    /* Continuous-time 16-substep Lipschitz swept-clearance certificate across ZOH interval */
    #define AEGIS_SWEEP_SUBSTEPS 16
    double max_amp = (bif->trunk.pulse_amp_mm > bif->branch.pulse_amp_mm)
        ? bif->trunk.pulse_amp_mm
        : bif->branch.pulse_amp_mm;
    double max_r_dot = max_amp * (0.5 * TWO_PI * bif->cardiac_freq_hz);
    double next_phase = fmod(cardiac_phase + bif->cardiac_freq_hz * dt_sec, 1.0);
    if (next_phase < 0.0) next_phase += 1.0;

    double min_final_d = dist;
    for (int pass = 0; pass < 4; pass++) {
        double cand_speed = sqrt(u_safe[0] * u_safe[0] + u_safe[1] * u_safe[1] + u_safe[2] * u_safe[2]);
        double sub_slack = (cand_speed + max_r_dot) * dt_sec / (2.0 * (double)AEGIS_SWEEP_SUBSTEPS);
        double worst_lb = 1e9;
        double worst_tau = 1.0;
        aegis_vec3_t worst_n = grad;

        for (int k = 0; k < AEGIS_SWEEP_SUBSTEPS; k++) {
            double tau = ((double)k + 0.5) / (double)AEGIS_SWEEP_SUBSTEPS;
            double phi_k = fmod(cardiac_phase + bif->cardiac_freq_hz * tau * dt_sec, 1.0);
            if (phi_k < 0.0) phi_k += 1.0;
            aegis_vec3_t p_k = aegis_clamp_workspace_pos((aegis_vec3_t){
                tip_pos_mm->x + tau * u_safe[0] * dt_sec,
                tip_pos_mm->y + tau * u_safe[1] * dt_sec,
                tip_pos_mm->z + tau * u_safe[2] * dt_sec
            });
            aegis_vec3_t ng_k;
            double d_k = aegis_bifurcation_probe_sdf(&p_k, bif, phi_k, &ng_k, NULL, NULL, NULL, NULL, NULL, NULL);
            double lb_k = d_k - sub_slack;
            if (lb_k < worst_lb) {
                worst_lb = lb_k;
                worst_tau = tau;
                worst_n = ng_k;
            }
        }

        aegis_vec3_t next_tip = aegis_clamp_workspace_pos((aegis_vec3_t){
            tip_pos_mm->x + u_safe[0] * dt_sec,
            tip_pos_mm->y + u_safe[1] * dt_sec,
            tip_pos_mm->z + u_safe[2] * dt_sec
        });
        aegis_vec3_t ng_e0, ng_e1;
        double d_e0 = aegis_bifurcation_probe_sdf(&next_tip, bif, next_phase, &ng_e0, NULL, NULL, NULL, NULL, NULL, NULL);
        double d_e1 = aegis_bifurcation_probe_sdf(&next_tip, bif, 0.25,       &ng_e1, NULL, NULL, NULL, NULL, NULL, NULL);
        if (d_e0 < worst_lb) { worst_lb = d_e0; worst_tau = 1.0; worst_n = ng_e0; }
        if (d_e1 < worst_lb) { worst_lb = d_e1; worst_tau = 1.0; worst_n = ng_e1; }
        min_final_d = worst_lb;

        if (worst_lb >= d_min_mm + 0.005) {
            break;
        }
        out.cbf_active = true;
        double eff_tau = (worst_tau > 0.25) ? worst_tau : 0.25;
        double deficit = (d_min_mm + 0.012) - worst_lb;
        double dv_n = deficit / (eff_tau * dt_sec);
        u_safe[0] += dv_n * worst_n.x;
        u_safe[1] += dv_n * worst_n.y;
        u_safe[2] += dv_n * worst_n.z;
        if (!clamp_tan_preserving_normal(u_safe, worst_n, AEGIS_MAX_TIP_SPEED_MM_S)) {
            return out;
        }
    }

    /* Post-projection continuous-time Lipschitz swept-clearance and speed check */
    double final_speed = sqrt(u_safe[0] * u_safe[0] + u_safe[1] * u_safe[1] + u_safe[2] * u_safe[2]);
    if (!isfinite(final_speed) || final_speed > AEGIS_MAX_TIP_SPEED_MM_S + 1e-6) {
        return out; /* infeasible_hold = true, safe_vel = 0, applied_laser_mw = 0 */
    }
    double final_slack = (final_speed + max_r_dot) * dt_sec / (2.0 * (double)AEGIS_SWEEP_SUBSTEPS);
    double f_min_lb = 1e9;
    for (int k = 0; k < AEGIS_SWEEP_SUBSTEPS; k++) {
        double tau = ((double)k + 0.5) / (double)AEGIS_SWEEP_SUBSTEPS;
        double phi_k = fmod(cardiac_phase + bif->cardiac_freq_hz * tau * dt_sec, 1.0);
        if (phi_k < 0.0) phi_k += 1.0;
        aegis_vec3_t p_k = aegis_clamp_workspace_pos((aegis_vec3_t){
            tip_pos_mm->x + tau * u_safe[0] * dt_sec,
            tip_pos_mm->y + tau * u_safe[1] * dt_sec,
            tip_pos_mm->z + tau * u_safe[2] * dt_sec
        });
        double d_k = aegis_bifurcation_probe_sdf(&p_k, bif, phi_k, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
        double lb_k = d_k - final_slack;
        if (lb_k < f_min_lb) f_min_lb = lb_k;
    }
    aegis_vec3_t chk_end = aegis_clamp_workspace_pos((aegis_vec3_t){
        tip_pos_mm->x + u_safe[0] * dt_sec,
        tip_pos_mm->y + u_safe[1] * dt_sec,
        tip_pos_mm->z + u_safe[2] * dt_sec
    });
    double f_e0 = aegis_bifurcation_probe_sdf(&chk_end, bif, next_phase, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    double f_e1 = aegis_bifurcation_probe_sdf(&chk_end, bif, 0.25,       NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    if (f_e0 < f_min_lb) f_min_lb = f_e0;
    if (f_e1 < f_min_lb) f_min_lb = f_e1;
    min_final_d = f_min_lb;

    if (f_min_lb < d_min_mm) {
        return out; /* infeasible_hold = true, safe_vel = 0, applied_laser_mw = 0 */
    }

    out.infeasible_hold = false;
    out.safe_vel_mm_s[0] = u_safe[0];
    out.safe_vel_mm_s[1] = u_safe[1];
    out.safe_vel_mm_s[2] = u_safe[2];

    /* Unconditional clearance thermal interlock across current and predicted swept clearance */
    if (dist < AEGIS_LASER_INTERLOCK_MM ||
        min_final_d < AEGIS_LASER_INTERLOCK_MM ||
        out.cbf_active ||
        out.cbf_h_mm <= 0.0 ||
        out.infeasible_hold) {
        out.laser_latched_off = true;
        out.applied_laser_mw = 0u;
    } else {
        out.laser_latched_off = false;
        out.applied_laser_mw = (laser_req_mw > AEGIS_MAX_LASER_MW) ? AEGIS_MAX_LASER_MW : laser_req_mw;
    }

    return out;
}

cbf_result_t aegis_cbf_project(
    const aegis_vec3_t *tip_pos_mm,
    const double raw_vel_mm_s[3],
    const aegis_capsule_t *cap,
    double cardiac_phase,
    double d_min_mm,
    double alpha,
    uint32_t laser_req_mw
) {
    aegis_bifurcation_t bif = aegis_default_carotid_bifurcation();
    if (cap != NULL) {
        bif.trunk = *cap;
        bif.branch = *cap;
    }
    return aegis_cbf_project_bifurcation(
        tip_pos_mm, raw_vel_mm_s, &bif, cardiac_phase, d_min_mm, alpha, 0.035, laser_req_mw
    );
}
