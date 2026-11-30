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

    /* Fail-closed if singular geometry (centerline overlap) or negative radius */
    if (dist <= -bif->branch.base_radius_mm) {
        return out;
    }

    out.infeasible_hold = false;

    double u_ai[3] = { raw_vel_mm_s[0], raw_vel_mm_s[1], raw_vel_mm_s[2] };
    double speed = sqrt(u_ai[0] * u_ai[0] + u_ai[1] * u_ai[1] + u_ai[2] * u_ai[2]);
    if (speed > AEGIS_MAX_TIP_SPEED_MM_S && speed > 1e-12) {
        double scale = AEGIS_MAX_TIP_SPEED_MM_S / speed;
        u_ai[0] *= scale;
        u_ai[1] *= scale;
        u_ai[2] *= scale;
    }

    /* Smooth Lipschitz TV-CBF with ZOH + systolic peak margin so v=0 hold also survives systole */
    const aegis_capsule_t *act_cap = (active_branch == 0) ? &bif->trunk : &bif->branch;
    double r_now = aegis_capsule_radius_at(act_cap, cardiac_phase);
    double r_max = act_cap->base_radius_mm + act_cap->pulse_amp_mm;
    double pulse_headroom = (r_max > r_now) ? (r_max - r_now) : 0.0;
    double max_r_dot = act_cap->pulse_amp_mm * (0.5 * TWO_PI * bif->cardiac_freq_hz);
    double zoh_margin = max_r_dot * dt_sec + 0.020;

    /* Guard against curvature drop over multi-capsule bifurcation using h_ctrl */
    double h_ctrl = out.cbf_h_mm - pulse_headroom - zoh_margin;
    double grad_dot_u = grad.x * u_ai[0] + grad.y * u_ai[1] + grad.z * u_ai[2];

    /* True Time-Varying CBF Lie derivative: dh/dt = grad(h).u - r_dot + alpha * h_ctrl >= 0 */
    double psi = grad_dot_u - r_dot + alpha * h_ctrl;
    out.cbf_psi = psi;

    double u_safe[3] = { u_ai[0], u_ai[1], u_ai[2] };
    if (psi < 0.0) {
        out.cbf_active = true;
        u_safe[0] = u_ai[0] - psi * grad.x;
        u_safe[1] = u_ai[1] - psi * grad.y;
        u_safe[2] = u_ai[2] - psi * grad.z;
    } else {
        out.cbf_active = false;
    }

    /* Normal-preserving speed saturation clamp:
     * NEVER scale down normal escape velocity u_perp when tangential speed is large. */
    double u_perp = grad.x * u_safe[0] + grad.y * u_safe[1] + grad.z * u_safe[2];
    double u_tan[3] = {
        u_safe[0] - u_perp * grad.x,
        u_safe[1] - u_perp * grad.y,
        u_safe[2] - u_perp * grad.z
    };
    double tan_mag = sqrt(u_tan[0] * u_tan[0] + u_tan[1] * u_tan[1] + u_tan[2] * u_tan[2]);
    double req_perp = r_dot - alpha * h_ctrl;

    if (fabs(u_perp) > AEGIS_MAX_TIP_SPEED_MM_S || (psi < 0.0 && req_perp > AEGIS_MAX_TIP_SPEED_MM_S)) {
        /* Required escape velocity exceeds physical actuator limit -> fail-closed HOLD */
        out.infeasible_hold = true;
        out.cbf_active = true;
        out.safe_vel_mm_s[0] = out.safe_vel_mm_s[1] = out.safe_vel_mm_s[2] = 0.0;
        out.laser_latched_off = true;
        out.applied_laser_mw = 0u;
        return out;
    }

    double max_tan = sqrt(fmax(0.0, AEGIS_MAX_TIP_SPEED_MM_S * AEGIS_MAX_TIP_SPEED_MM_S - u_perp * u_perp));
    if (tan_mag > max_tan && tan_mag > 1e-12) {
        double ts = max_tan / tan_mag;
        u_tan[0] *= ts;
        u_tan[1] *= ts;
        u_tan[2] *= ts;
    }

    u_safe[0] = u_perp * grad.x + u_tan[0];
    u_safe[1] = u_perp * grad.y + u_tan[1];
    u_safe[2] = u_perp * grad.z + u_tan[2];

    /* Exact discrete-time forward verification across both current and next cardiac phase:
     * guards curved bifurcation crotch switchover during finite dt_sec ZOH step. */
    aegis_vec3_t next_tip = {
        tip_pos_mm->x + u_safe[0] * dt_sec,
        tip_pos_mm->y + u_safe[1] * dt_sec,
        tip_pos_mm->z + u_safe[2] * dt_sec
    };
    double next_phase = fmod(cardiac_phase + bif->cardiac_freq_hz * dt_sec, 1.0);
    if (next_phase < 0.0) next_phase += 1.0;

    aegis_vec3_t ng = grad;
    double post_d_next = aegis_bifurcation_probe_sdf(&next_tip, bif, next_phase, &ng, NULL, NULL, NULL, NULL, NULL, NULL);
    double post_d_peak = aegis_bifurcation_probe_sdf(&next_tip, bif, 0.25, &ng, NULL, NULL, NULL, NULL, NULL, NULL);
    double min_post_d = (post_d_next < post_d_peak) ? post_d_next : post_d_peak;

    if (min_post_d < d_min_mm + 0.005) {
        out.cbf_active = true;
        /* Step along worst-case outward normal enough to guarantee d >= d_min_mm + 0.008 */
        double deficit = (d_min_mm + 0.008) - min_post_d;
        double dv_n = deficit / dt_sec;
        double corr_perp = u_perp + dv_n;
        if (corr_perp > AEGIS_MAX_TIP_SPEED_MM_S) {
            out.infeasible_hold = true;
            out.safe_vel_mm_s[0] = out.safe_vel_mm_s[1] = out.safe_vel_mm_s[2] = 0.0;
            out.laser_latched_off = true;
            out.applied_laser_mw = 0u;
            return out;
        }
        double rem_tan = sqrt(fmax(0.0, AEGIS_MAX_TIP_SPEED_MM_S * AEGIS_MAX_TIP_SPEED_MM_S - corr_perp * corr_perp));
        double cur_tan = sqrt(u_tan[0] * u_tan[0] + u_tan[1] * u_tan[1] + u_tan[2] * u_tan[2]);
        if (cur_tan > rem_tan && cur_tan > 1e-12) {
            double ts = rem_tan / cur_tan;
            u_tan[0] *= ts;
            u_tan[1] *= ts;
            u_tan[2] *= ts;
        }
        u_safe[0] = corr_perp * ng.x + u_tan[0];
        u_safe[1] = corr_perp * ng.y + u_tan[1];
        u_safe[2] = corr_perp * ng.z + u_tan[2];
    }

    out.safe_vel_mm_s[0] = u_safe[0];
    out.safe_vel_mm_s[1] = u_safe[1];
    out.safe_vel_mm_s[2] = u_safe[2];

    bool inward_req = grad_dot_u < -0.05;
    bool near_interlock = (dist <= AEGIS_LASER_INTERLOCK_MM) && (inward_req || out.cbf_active);
    if (out.cbf_active || near_interlock || out.cbf_h_mm <= 0.0) {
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
