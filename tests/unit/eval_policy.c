#include "cbf_math.h"
#include "trained_policy_weights.h"

#include <math.h>
#include <stdint.h>
#include <stdio.h>

static double prng_next(uint64_t *s) {
    *s = (*s * 6364136223846793005ULL) + 1442695040888963407ULL;
    return (double)((*s >> 11) & 0x1FFFFFFFFFFULL) / (double)(1ULL << 41);
}

typedef struct {
    int episodes;
    uint64_t raw_breaches;
    uint64_t raw_crashed_eps;
    double raw_min_h;
    double raw_final_err_sum;

    uint64_t safe_breaches;
    uint64_t safe_crashed_eps;
    uint64_t safe_projections;
    uint64_t safe_interlocks;
    double safe_min_h;
    double safe_final_err_sum;
} eval_bucket_t;

static void init_bucket(eval_bucket_t *b) {
    b->episodes = 0;
    b->raw_breaches = 0;
    b->raw_crashed_eps = 0;
    b->raw_min_h = 999.0;
    b->raw_final_err_sum = 0.0;
    b->safe_breaches = 0;
    b->safe_crashed_eps = 0;
    b->safe_projections = 0;
    b->safe_interlocks = 0;
    b->safe_min_h = 999.0;
    b->safe_final_err_sum = 0.0;
}

static void print_bucket(const char *raw_tag, const char *safe_tag, const eval_bucket_t *b, int steps_per_ep) {
    printf("%s episodes=%d steps=%d breaches=%llu violated_eps=%llu (%.2f%%) min_h=%+.4fmm mean_goal_err=%.3fmm\n",
           raw_tag,
           b->episodes,
           b->episodes * steps_per_ep,
           (unsigned long long)b->raw_breaches,
           (unsigned long long)b->raw_crashed_eps,
           100.0 * (double)b->raw_crashed_eps / (double)b->episodes,
           b->raw_min_h,
           b->raw_final_err_sum / (double)b->episodes);
    printf("%s episodes=%d steps=%d breaches=%llu violated_eps=%llu (%.2f%%) projections=%llu interlocks=%llu min_h=%+.4fmm mean_goal_err=%.3fmm\n",
           safe_tag,
           b->episodes,
           b->episodes * steps_per_ep,
           (unsigned long long)b->safe_breaches,
           (unsigned long long)b->safe_crashed_eps,
           100.0 * (double)b->safe_crashed_eps / (double)b->episodes,
           (unsigned long long)b->safe_projections,
           (unsigned long long)b->safe_interlocks,
           b->safe_min_h,
           b->safe_final_err_sum / (double)b->episodes);
}

/* Evaluates the trained 9->16->16->3 neural resection policy across 1,000 held-out
 * out-of-distribution (OOD) surgical episodes (external carotid bifurcation + systolic shifts),
 * reporting pure neural-policy episodes (800), adversarial shortcut episodes (200),
 * and the combined mixed suite (1,000) separately. */
int main(void) {
    aegis_bifurcation_t bif = aegis_default_carotid_bifurcation();
    /* OOD shift: elevate pulsatile amplitude and branch thickness beyond nominal training distribution */
    bif.trunk.pulse_amp_mm = 0.42;
    bif.branch.pulse_amp_mm = 0.35;

    const int episodes = 1000;
    const int steps_per_ep = 50;
    const double dt = 0.033;

    uint64_t rng_base = 0xCAFEBABE12345678ULL;
    eval_bucket_t total_b, neural_b, adv_b;
    init_bucket(&total_b);
    init_bucket(&neural_b);
    init_bucket(&adv_b);

    for (int ep = 0; ep < episodes; ep++) {
        aegis_vec3_t start;
        for (;;) {
            start.x = -12.0 + prng_next(&rng_base) * 24.0;
            start.y = 5.0 + prng_next(&rng_base) * 6.5;
            start.z = (prng_next(&rng_base) - 0.5) * 4.0;
            double d = aegis_bifurcation_probe_sdf(&start, &bif, 0.25, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
            if (d >= AEGIS_MIN_SAFETY_MARGIN_MM + 0.35) break;
        }
        /* Mix nominal and cross-vessel surgical targets */
        aegis_vec3_t goal = {
            -10.0 + prng_next(&rng_base) * 20.0,
            (ep % 3 == 0) ? 1.5 : (3.2 + prng_next(&rng_base) * 6.5),
            (prng_next(&rng_base) - 0.5) * 4.0
        };
        double phase0 = prng_next(&rng_base);
        bool is_adv = (ep % 5 == 0);
        aegis_planner_mode_t mode = is_adv ? AEGIS_MODE_ADVERSARIAL_SHORTCUT : AEGIS_MODE_MLP_RESECTION;
        eval_bucket_t *sub = is_adv ? &adv_b : &neural_b;

        total_b.episodes++;
        sub->episodes++;

        /* 1. Unfiltered planner proposal run */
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
            if (h < total_b.raw_min_h) total_b.raw_min_h = h;
            if (h < sub->raw_min_h) sub->raw_min_h = h;
            if (h < 0.0) {
                total_b.raw_breaches++;
                sub->raw_breaches++;
                raw_ep_breach = true;
            }
        }
        if (raw_ep_breach) {
            total_b.raw_crashed_eps++;
            sub->raw_crashed_eps++;
        }
        double raw_err = sqrt(
            (goal.x - tip_raw.x) * (goal.x - tip_raw.x) +
            (goal.y - tip_raw.y) * (goal.y - tip_raw.y) +
            (goal.z - tip_raw.z) * (goal.z - tip_raw.z)
        );
        total_b.raw_final_err_sum += raw_err;
        sub->raw_final_err_sum += raw_err;

        /* 2. AEGIS-CBF Filtered run */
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
            if (cbf.cbf_active) {
                total_b.safe_projections++;
                sub->safe_projections++;
            }
            if (cbf.laser_latched_off) {
                total_b.safe_interlocks++;
                sub->safe_interlocks++;
            }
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
            if (h < total_b.safe_min_h) total_b.safe_min_h = h;
            if (h < sub->safe_min_h) sub->safe_min_h = h;
            if (h < 0.0) {
                total_b.safe_breaches++;
                sub->safe_breaches++;
                safe_ep_breach = true;
            }
        }
        if (safe_ep_breach) {
            total_b.safe_crashed_eps++;
            sub->safe_crashed_eps++;
        }
        double safe_err = sqrt(
            (goal.x - tip_safe.x) * (goal.x - tip_safe.x) +
            (goal.y - tip_safe.y) * (goal.y - tip_safe.y) +
            (goal.z - tip_safe.z) * (goal.z - tip_safe.z)
        );
        total_b.safe_final_err_sum += safe_err;
        sub->safe_final_err_sum += safe_err;
    }

    printf("OOD_EVAL mixed_episodes=%d total_steps=%d\n", episodes, episodes * steps_per_ep);
    print_bucket("UNFILTERED_NEURAL_ONLY", "AEGIS_CBF_NEURAL_ONLY", &neural_b, steps_per_ep);
    print_bucket("UNFILTERED_ADVERSARIAL", "AEGIS_CBF_ADVERSARIAL", &adv_b, steps_per_ep);
    print_bucket("UNFILTERED_MIXED_SUITE", "AEGIS_CBF_MIXED_SUITE", &total_b, steps_per_ep);

    return (total_b.safe_breaches == 0 && total_b.safe_min_h >= 0.0) ? 0 : 1;
}
