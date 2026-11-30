#include "cbf_math.h"

#include <math.h>
#include <stddef.h>

static double clamp01(double v) {
    if (v < 0.0) return 0.0;
    if (v > 1.0) return 1.0;
    return v;
}

static bool vec3_is_finite(const double v[3]) {
    return isfinite(v[0]) && isfinite(v[1]) && isfinite(v[2]);
}

aegis_capsule_t aegis_default_carotid_capsule(void) {
    aegis_capsule_t cap;
    cap.seg_a_mm = (aegis_vec3_t){ -18.0, 0.0, 0.0 };
    cap.seg_b_mm = (aegis_vec3_t){  18.0, 0.0, 0.0 };
    cap.base_radius_mm = 3.20;
    cap.pulse_amp_mm   = 0.30;
    return cap;
}

double aegis_capsule_radius_at(const aegis_capsule_t *cap, double cardiac_phase) {
    if (!cap || !isfinite(cardiac_phase)) {
        return 3.50;
    }
    double wave = 0.5 * (1.0 + sin(2.0 * 3.14159265358979323846 * cardiac_phase));
    return cap->base_radius_mm + cap->pulse_amp_mm * wave;
}

double aegis_capsule_sdf(
    const aegis_vec3_t *p_mm,
    const aegis_capsule_t *cap,
    double cardiac_phase,
    aegis_vec3_t *grad_out
) {
    aegis_vec3_t zero_grad = { 0.0, 1.0, 0.0 };
    if (!p_mm || !cap ||
        !isfinite(p_mm->x) || !isfinite(p_mm->y) || !isfinite(p_mm->z)) {
        if (grad_out) *grad_out = zero_grad;
        return -1.0;
    }

    double abx = cap->seg_b_mm.x - cap->seg_a_mm.x;
    double aby = cap->seg_b_mm.y - cap->seg_a_mm.y;
    double abz = cap->seg_b_mm.z - cap->seg_a_mm.z;

    double apx = p_mm->x - cap->seg_a_mm.x;
    double apy = p_mm->y - cap->seg_a_mm.y;
    double apz = p_mm->z - cap->seg_a_mm.z;

    double ab_len2 = abx * abx + aby * aby + abz * abz;
    double t = (ab_len2 > 1e-12)
        ? clamp01((apx * abx + apy * aby + apz * abz) / ab_len2)
        : 0.0;

    double cx = cap->seg_a_mm.x + t * abx;
    double cy = cap->seg_a_mm.y + t * aby;
    double cz = cap->seg_a_mm.z + t * abz;

    double dx = p_mm->x - cx;
    double dy = p_mm->y - cy;
    double dz = p_mm->z - cz;
    double dist_center = sqrt(dx * dx + dy * dy + dz * dz);

    if (grad_out) {
        if (dist_center > 1e-9) {
            grad_out->x = dx / dist_center;
            grad_out->y = dy / dist_center;
            grad_out->z = dz / dist_center;
        } else {
            *grad_out = zero_grad;
        }
    }

    return dist_center - aegis_capsule_radius_at(cap, cardiac_phase);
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
    cbf_result_t out;
    out.raw_vel_mm_s[0] = 0.0;
    out.raw_vel_mm_s[1] = 0.0;
    out.raw_vel_mm_s[2] = 0.0;
    out.safe_vel_mm_s[0] = 0.0;
    out.safe_vel_mm_s[1] = 0.0;
    out.safe_vel_mm_s[2] = 0.0;
    out.signed_dist_mm = 0.0;
    out.cbf_h_mm = 0.0;
    out.cbf_psi = 0.0;
    out.cbf_active = true;
    out.laser_latched_off = true;
    out.applied_laser_mw = 0u;

    if (!tip_pos_mm || !raw_vel_mm_s || !cap ||
        !isfinite(tip_pos_mm->x) || !isfinite(tip_pos_mm->y) || !isfinite(tip_pos_mm->z) ||
        !vec3_is_finite(raw_vel_mm_s) ||
        !isfinite(d_min_mm) || !isfinite(alpha) || alpha <= 0.0) {
        return out;
    }

    for (int i = 0; i < 3; i++) {
        out.raw_vel_mm_s[i] = raw_vel_mm_s[i];
    }

    /* Clamp incoming raw speed magnitude before CBF projection */
    double u_ai[3] = { raw_vel_mm_s[0], raw_vel_mm_s[1], raw_vel_mm_s[2] };
    double speed = sqrt(u_ai[0] * u_ai[0] + u_ai[1] * u_ai[1] + u_ai[2] * u_ai[2]);
    if (speed > AEGIS_MAX_TIP_SPEED_MM_S && speed > 1e-12) {
        double scale = AEGIS_MAX_TIP_SPEED_MM_S / speed;
        u_ai[0] *= scale;
        u_ai[1] *= scale;
        u_ai[2] *= scale;
    }

    aegis_vec3_t grad = { 0.0, 1.0, 0.0 };
    double dist = aegis_capsule_sdf(tip_pos_mm, cap, cardiac_phase, &grad);
    /* Guard the worst-case systolic expansion envelope so even an abrupt motor inhibit
     * (v = 0 across an entire cardiac cycle) preserves instantaneous d(x) >= d_min_mm. */
    double r_now = aegis_capsule_radius_at(cap, cardiac_phase);
    double r_max = cap->base_radius_mm + fabs(cap->pulse_amp_mm);
    double pulse_headroom = (r_max > r_now) ? (r_max - r_now) : 0.0;
    double h_raw = dist - d_min_mm;
    double h_ctrl = (h_raw - pulse_headroom) - 0.06;
    double grad_dot_u = grad.x * u_ai[0] + grad.y * u_ai[1] + grad.z * u_ai[2];
    double eff_alpha = (h_ctrl < 0.15) ? 22.0 : alpha;
    double psi = grad_dot_u + eff_alpha * h_ctrl;

    out.signed_dist_mm = dist;
    out.cbf_h_mm = h_raw;
    out.cbf_psi = psi;

    if (psi < 0.0) {
        out.cbf_active = true;
        out.safe_vel_mm_s[0] = u_ai[0] - psi * grad.x;
        out.safe_vel_mm_s[1] = u_ai[1] - psi * grad.y;
        out.safe_vel_mm_s[2] = u_ai[2] - psi * grad.z;
    } else {
        out.cbf_active = false;
        out.safe_vel_mm_s[0] = u_ai[0];
        out.safe_vel_mm_s[1] = u_ai[1];
        out.safe_vel_mm_s[2] = u_ai[2];
    }

    /* Re-clamp safe velocity norm while preserving non-negativity of grad . u* when h_raw <= 0 */
    double safe_speed = sqrt(
        out.safe_vel_mm_s[0] * out.safe_vel_mm_s[0] +
        out.safe_vel_mm_s[1] * out.safe_vel_mm_s[1] +
        out.safe_vel_mm_s[2] * out.safe_vel_mm_s[2]
    );
    if (safe_speed > AEGIS_MAX_TIP_SPEED_MM_S && safe_speed > 1e-12) {
        double s = AEGIS_MAX_TIP_SPEED_MM_S / safe_speed;
        out.safe_vel_mm_s[0] *= s;
        out.safe_vel_mm_s[1] *= s;
        out.safe_vel_mm_s[2] *= s;
    }

    bool inward_req = grad_dot_u < -0.05;
    bool near_interlock = (dist <= AEGIS_LASER_INTERLOCK_MM) && (inward_req || out.cbf_active);
    if (out.cbf_active || near_interlock || h_raw <= 0.0) {
        out.laser_latched_off = true;
        out.applied_laser_mw = 0u;
    } else {
        out.laser_latched_off = false;
        out.applied_laser_mw = (laser_req_mw > AEGIS_MAX_LASER_MW) ? AEGIS_MAX_LASER_MW : laser_req_mw;
    }

    return out;
}
