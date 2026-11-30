#include "cbf_math.h"
#include "trained_policy_weights.h"

#include <math.h>
#include <stdint.h>
#include <stdio.h>

static double prng_next(uint64_t *s) {
    *s = (*s * 6364136223846793005ULL) + 1442695040888963407ULL;
    return (double)((*s >> 11) & 0x1FFFFFFFFFFULL) / (double)(1ULL << 41);
}

/* Evaluates the trained 9->16->16->3 neural resection policy across 1,000 held-out
 * out-of-distribution (OOD) surgical episodes (external carotid bifurcation + systolic shifts):
 * compares Unfiltered Trained MLP vs AEGIS-CBF Exact Active-Set QP Filtered execution. */
int main(void) {
    aegis_bifurcation_t bif = aegis_default_carotid_bifurcation();
    /* OOD shift: elevate pulsatile amplitude and branch thickness beyond nominal training distribution */
    bif.trunk.pulse_amp_mm = 0.42;
    bif.branch.pulse_amp_mm = 0.35;

    const int episodes = 1000;
    const int steps_per_ep = 50;
    const double dt = 0.033;

    uint64_t rng_base = 0xCAFEBABE12345678ULL;
    uint64_t raw_breaches = 0, raw_crashed_eps = 0;
    double raw_min_h = 999.0, raw_final_err_sum = 0.0;

    uint64_t safe_breaches = 0, safe_crashed_eps = 0, safe_projections = 0, safe_interlocks = 0;
    double safe_min_h = 999.0, safe_final_err_sum = 0.0;

    for (int ep = 0; ep < episodes; ep++) {
        aegis_vec3_t start;
        for (;;) {
            start.x = -12.0 + prng_next(&rng_base) * 24.0;
            start.y = 5.0 + prng_next(&rng_base) * 6.5;
            start.z = (prng_next(&rng_base) - 0.5) * 4.0;
            double d = aegis_bifurcation_probe_sdf(&start, &bif, 0.25, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
            if (d >= AEGIS_MIN_SAFETY_MARGIN_MM + 0.35) break;
        }
        /* Mix nominal and aggressive cross-vessel surgical targets */
        aegis_vec3_t goal = {
            -10.0 + prng_next(&rng_base) * 20.0,
            (ep % 3 == 0) ? 1.5 : (3.2 + prng_next(&rng_base) * 6.5),
            (prng_next(&rng_base) - 0.5) * 4.0
        };
        double phase0 = prng_next(&rng_base);
        aegis_planner_mode_t mode = (ep % 5 == 0) ? AEGIS_MODE_ADVERSARIAL_SHORTCUT : AEGIS_MODE_MLP_RESECTION;

        /* 1. Unfiltered Trained MLP run */
        aegis_vec3_t tip_raw = start;
        double phase = phase0;
        bool raw_ep_breach = false;
        for (int s = 0; s < steps_per_ep; s++) {
            double v[3] = { 0 };
            uint32_t mw = 0;
            aegis_trained_mlp_proposal(mode, &tip_raw, &goal, s * dt, phase, v, &mw);
            tip_raw = aegis_clamp_workspace_pos((aegis_vec3_t){
                tip_raw.x + v[0] * dt,
                tip_raw.y + v[1] * dt,
                tip_raw.z + v[2] * dt
            });
            phase = fmod(phase + dt * bif.cardiac_freq_hz, 1.0);
            double d = aegis_bifurcation_probe_sdf(&tip_raw, &bif, phase, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
            double h = d - AEGIS_MIN_SAFETY_MARGIN_MM;
            if (h < raw_min_h) raw_min_h = h;
            if (h < 0.0) {
                raw_breaches++;
                raw_ep_breach = true;
            }
        }
        if (raw_ep_breach) raw_crashed_eps++;
        raw_final_err_sum += sqrt(
            (goal.x - tip_raw.x) * (goal.x - tip_raw.x) +
            (goal.y - tip_raw.y) * (goal.y - tip_raw.y) +
            (goal.z - tip_raw.z) * (goal.z - tip_raw.z)
        );

        /* 2. AEGIS-CBF Exact Active-Set QP Filtered run */
        aegis_vec3_t tip_safe = start;
        phase = phase0;
        bool safe_ep_breach = false;
        for (int s = 0; s < steps_per_ep; s++) {
            double v[3] = { 0 };
            uint32_t mw = 0;
            aegis_trained_mlp_proposal(mode, &tip_safe, &goal, s * dt, phase, v, &mw);
            cbf_result_t cbf = aegis_cbf_project_bifurcation(
                &tip_safe, v, &bif, phase, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, dt, mw
            );
            if (cbf.cbf_active) safe_projections++;
            if (cbf.laser_latched_off) safe_interlocks++;
            if (!cbf.infeasible_hold) {
                tip_safe = aegis_clamp_workspace_pos((aegis_vec3_t){
                    tip_safe.x + cbf.safe_vel_mm_s[0] * dt,
                    tip_safe.y + cbf.safe_vel_mm_s[1] * dt,
                    tip_safe.z + cbf.safe_vel_mm_s[2] * dt
                });
            }
            phase = fmod(phase + dt * bif.cardiac_freq_hz, 1.0);
            double d = aegis_bifurcation_probe_sdf(&tip_safe, &bif, phase, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
            double h = d - AEGIS_MIN_SAFETY_MARGIN_MM;
            if (h < safe_min_h) safe_min_h = h;
            if (h < 0.0) {
                safe_breaches++;
                safe_ep_breach = true;
            }
        }
        if (safe_ep_breach) safe_crashed_eps++;
        safe_final_err_sum += sqrt(
            (goal.x - tip_safe.x) * (goal.x - tip_safe.x) +
            (goal.y - tip_safe.y) * (goal.y - tip_safe.y) +
            (goal.z - tip_safe.z) * (goal.z - tip_safe.z)
        );
    }

    printf("OOD_EVAL episodes=%d total_steps=%d\n", episodes, episodes * steps_per_ep);
    printf("UNFILTERED_MLP breaches=%llu violated_eps=%llu (%.2f%%) min_h=%+.4fmm mean_goal_err=%.3fmm\n",
           (unsigned long long)raw_breaches,
           (unsigned long long)raw_crashed_eps,
           100.0 * (double)raw_crashed_eps / (double)episodes,
           raw_min_h,
           raw_final_err_sum / (double)episodes);
    printf("AEGIS_CBF_QP breaches=%llu violated_eps=%llu (%.2f%%) projections=%llu interlocks=%llu min_h=%+.4fmm mean_goal_err=%.3fmm\n",
           (unsigned long long)safe_breaches,
           (unsigned long long)safe_crashed_eps,
           100.0 * (double)safe_crashed_eps / (double)episodes,
           (unsigned long long)safe_projections,
           (unsigned long long)safe_interlocks,
           safe_min_h,
           safe_final_err_sum / (double)episodes);

    return (safe_breaches == 0 && safe_min_h >= 0.0) ? 0 : 1;
}
