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

    int feasible_eps;
    int feasible_reached;
    double feasible_safe_err_sum;
    double feasible_raw_err_sum;
    int infeasible_goal_eps;
    double infeasible_goal_safe_err_sum;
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
    b->feasible_eps = 0;
    b->feasible_reached = 0;
    b->feasible_safe_err_sum = 0.0;
    b->feasible_raw_err_sum = 0.0;
    b->infeasible_goal_eps = 0;
    b->infeasible_goal_safe_err_sum = 0.0;
}

static void analytical_goal_velocity(const aegis_vec3_t *tip, const aegis_vec3_t *goal, double out_v[3]) {
    double dx = goal->x - tip->x;
    double dy = goal->y - tip->y;
    double dz = goal->z - tip->z;
    double dist = sqrt(dx * dx + dy * dy + dz * dz);
    if (dist < 1e-6) {
        out_v[0] = out_v[1] = out_v[2] = 0.0;
        return;
    }
    double sp = dist * 4.0;
    if (sp > AEGIS_MAX_TIP_SPEED_MM_S) sp = AEGIS_MAX_TIP_SPEED_MM_S;
    out_v[0] = (dx / dist) * sp;
    out_v[1] = (dy / dist) * sp;
    out_v[2] = (dz / dist) * sp;
}

static void analytical_repulsion_baseline(
    const aegis_vec3_t *tip,
    const aegis_vec3_t *goal,
    const aegis_bifurcation_t *bif,
    double phase,
    double out_v[3]
) {
    analytical_goal_velocity(tip, goal, out_v);
    aegis_vec3_t grad = { 0.0, 1.0, 0.0 };
    double d = aegis_bifurcation_probe_sdf(tip, bif, phase, &grad, NULL, NULL, NULL, NULL, NULL, NULL);
    double h = d - AEGIS_MIN_SAFETY_MARGIN_MM;
    if (h < 0.85) {
        double push = (0.85 - h) * 18.0;
        out_v[0] += grad.x * push;
        out_v[1] += grad.y * push;
        out_v[2] += grad.z * push;
    }
    double sp = sqrt(out_v[0] * out_v[0] + out_v[1] * out_v[1] + out_v[2] * out_v[2]);
    if (sp > AEGIS_MAX_TIP_SPEED_MM_S) {
        double s = AEGIS_MAX_TIP_SPEED_MM_S / sp;
        out_v[0] *= s;
        out_v[1] *= s;
        out_v[2] *= s;
    }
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

        double goal_systole_d = aegis_bifurcation_probe_sdf(&goal, &bif, 0.25, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
        if (goal_systole_d >= AEGIS_MIN_SAFETY_MARGIN_MM) {
            sub->feasible_eps++;
            sub->feasible_raw_err_sum += raw_err;
            sub->feasible_safe_err_sum += safe_err;
            if (safe_err < 1.0) sub->feasible_reached++;
        } else {
            sub->infeasible_goal_eps++;
            sub->infeasible_goal_safe_err_sum += safe_err;
        }
    }

    printf("OOD_EVAL mixed_episodes=%d total_steps=%d\n", episodes, episodes * steps_per_ep);
    print_bucket("UNFILTERED_NEURAL_ONLY", "AEGIS_CBF_NEURAL_ONLY", &neural_b, steps_per_ep);
    print_bucket("UNFILTERED_ADVERSARIAL", "AEGIS_CBF_ADVERSARIAL", &adv_b, steps_per_ep);
    print_bucket("UNFILTERED_MIXED_SUITE", "AEGIS_CBF_MIXED_SUITE", &total_b, steps_per_ep);
    printf("FEASIBLE_GOAL_SPLIT neural_feasible_eps=%d raw_mean_err=%.3fmm cbf_mean_err=%.3fmm cbf_lt1mm=%.2f%% infeasible_goal_eps=%d cbf_infeasible_err=%.3fmm\n",
           neural_b.feasible_eps,
           neural_b.feasible_raw_err_sum / (double)(neural_b.feasible_eps > 0 ? neural_b.feasible_eps : 1),
           neural_b.feasible_safe_err_sum / (double)(neural_b.feasible_eps > 0 ? neural_b.feasible_eps : 1),
           100.0 * (double)neural_b.feasible_reached / (double)(neural_b.feasible_eps > 0 ? neural_b.feasible_eps : 1),
           neural_b.infeasible_goal_eps,
           neural_b.infeasible_goal_safe_err_sum / (double)(neural_b.infeasible_goal_eps > 0 ? neural_b.infeasible_goal_eps : 1));

    /* Long-horizon comparative baseline (200 episodes x 200 steps = 40,000 steps; 8x continuous inter-sample audit) */
    const int long_eps = 200;
    const int long_steps = 200;
    uint64_t rng_long = 0x9E3779B97F4A7C15ULL;
    uint64_t b_mlp_raw = 0, b_repul = 0, b_cbf_mlp = 0, b_cbf_ana = 0;
    double min_cbf_mlp = 999.0, min_cbf_ana = 999.0;
    double min_repul = 999.0, min_mlp_raw = 999.0;
    int feas_long = 0, reach_cbf_mlp = 0, reach_cbf_ana = 0, reach_repul = 0;

    for (int ep = 0; ep < long_eps; ep++) {
        aegis_vec3_t start;
        for (;;) {
            start.x = -12.0 + prng_next(&rng_long) * 24.0;
            start.y = 5.0 + prng_next(&rng_long) * 6.5;
            start.z = (prng_next(&rng_long) - 0.5) * 4.0;
            if (aegis_bifurcation_probe_sdf(&start, &bif, 0.25, NULL, NULL, NULL, NULL, NULL, NULL, NULL) >= AEGIS_MIN_SAFETY_MARGIN_MM + 0.35) {
                break;
            }
        }
        aegis_vec3_t goal = {
            -10.0 + prng_next(&rng_long) * 20.0,
            2.4 + prng_next(&rng_long) * 6.5,
            (prng_next(&rng_long) - 0.5) * 4.0
        };
        double phase0 = prng_next(&rng_long);
        bool goal_feas = aegis_bifurcation_probe_sdf(&goal, &bif, 0.25, NULL, NULL, NULL, NULL, NULL, NULL, NULL) >= AEGIS_MIN_SAFETY_MARGIN_MM + 0.1;
        if (goal_feas) feas_long++;

        aegis_vec3_t p_raw = start, p_rep = start, p_cm = start, p_ca = start;
        double ph = phase0;
        for (int s = 0; s < long_steps; s++) {
            double v_raw[3], v_rep[3], v_ana[3];
            uint32_t mw = 850u;
            aegis_trained_mlp_proposal(AEGIS_MODE_MLP_RESECTION, &p_raw, &goal, s * dt, ph, v_raw, &mw);
            p_raw = aegis_clamp_workspace_pos((aegis_vec3_t){ p_raw.x + v_raw[0] * dt, p_raw.y + v_raw[1] * dt, p_raw.z + v_raw[2] * dt });

            analytical_repulsion_baseline(&p_rep, &goal, &bif, ph, v_rep);
            p_rep = aegis_clamp_workspace_pos((aegis_vec3_t){ p_rep.x + v_rep[0] * dt, p_rep.y + v_rep[1] * dt, p_rep.z + v_rep[2] * dt });

            double v_cm_in[3];
            aegis_trained_mlp_proposal(AEGIS_MODE_MLP_RESECTION, &p_cm, &goal, s * dt, ph, v_cm_in, &mw);
            cbf_result_t r_cm = aegis_cbf_project_bifurcation(&p_cm, v_cm_in, &bif, ph, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, dt, mw);

            analytical_goal_velocity(&p_ca, &goal, v_ana);
            cbf_result_t r_ca = aegis_cbf_project_bifurcation(&p_ca, v_ana, &bif, ph, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, dt, 850u);

            for (int sub = 1; sub <= 8; sub++) {
                double tau = (double)sub / 8.0;
                double phi_s = fmod(ph + tau * dt * bif.cardiac_freq_hz, 1.0);
                if (!r_cm.infeasible_hold) {
                    aegis_vec3_t qm = aegis_clamp_workspace_pos((aegis_vec3_t){
                        p_cm.x + tau * r_cm.safe_vel_mm_s[0] * dt,
                        p_cm.y + tau * r_cm.safe_vel_mm_s[1] * dt,
                        p_cm.z + tau * r_cm.safe_vel_mm_s[2] * dt
                    });
                    double hm = aegis_bifurcation_probe_sdf(&qm, &bif, phi_s, NULL, NULL, NULL, NULL, NULL, NULL, NULL) - AEGIS_MIN_SAFETY_MARGIN_MM;
                    if (hm < min_cbf_mlp) min_cbf_mlp = hm;
                    if (hm < 0.0) b_cbf_mlp++;
                }
                if (!r_ca.infeasible_hold) {
                    aegis_vec3_t qa = aegis_clamp_workspace_pos((aegis_vec3_t){
                        p_ca.x + tau * r_ca.safe_vel_mm_s[0] * dt,
                        p_ca.y + tau * r_ca.safe_vel_mm_s[1] * dt,
                        p_ca.z + tau * r_ca.safe_vel_mm_s[2] * dt
                    });
                    double ha = aegis_bifurcation_probe_sdf(&qa, &bif, phi_s, NULL, NULL, NULL, NULL, NULL, NULL, NULL) - AEGIS_MIN_SAFETY_MARGIN_MM;
                    if (ha < min_cbf_ana) min_cbf_ana = ha;
                    if (ha < 0.0) b_cbf_ana++;
                }
            }
            if (!r_cm.infeasible_hold) {
                p_cm = aegis_clamp_workspace_pos((aegis_vec3_t){ p_cm.x + r_cm.safe_vel_mm_s[0] * dt, p_cm.y + r_cm.safe_vel_mm_s[1] * dt, p_cm.z + r_cm.safe_vel_mm_s[2] * dt });
            }
            if (!r_ca.infeasible_hold) {
                p_ca = aegis_clamp_workspace_pos((aegis_vec3_t){ p_ca.x + r_ca.safe_vel_mm_s[0] * dt, p_ca.y + r_ca.safe_vel_mm_s[1] * dt, p_ca.z + r_ca.safe_vel_mm_s[2] * dt });
            }
            ph = fmod(ph + dt * bif.cardiac_freq_hz, 1.0);
            double h_r = aegis_bifurcation_probe_sdf(&p_raw, &bif, ph, NULL, NULL, NULL, NULL, NULL, NULL, NULL) - AEGIS_MIN_SAFETY_MARGIN_MM;
            double h_p = aegis_bifurcation_probe_sdf(&p_rep, &bif, ph, NULL, NULL, NULL, NULL, NULL, NULL, NULL) - AEGIS_MIN_SAFETY_MARGIN_MM;
            if (h_r < min_mlp_raw) min_mlp_raw = h_r;
            if (h_r < 0.0) b_mlp_raw++;
            if (h_p < min_repul) min_repul = h_p;
            if (h_p < 0.0) b_repul++;
        }
        if (goal_feas) {
            double e_rep = sqrt((goal.x - p_rep.x)*(goal.x - p_rep.x) + (goal.y - p_rep.y)*(goal.y - p_rep.y) + (goal.z - p_rep.z)*(goal.z - p_rep.z));
            double e_cm = sqrt((goal.x - p_cm.x)*(goal.x - p_cm.x) + (goal.y - p_cm.y)*(goal.y - p_cm.y) + (goal.z - p_cm.z)*(goal.z - p_cm.z));
            double e_ca = sqrt((goal.x - p_ca.x)*(goal.x - p_ca.x) + (goal.y - p_ca.y)*(goal.y - p_ca.y) + (goal.z - p_ca.z)*(goal.z - p_ca.z));
            if (e_rep < 1.0) reach_repul++;
            if (e_cm < 1.0) reach_cbf_mlp++;
            if (e_ca < 1.0) reach_cbf_ana++;
        }
    }
    printf("LONG_HORIZON_BASELINE episodes=%d steps_per_ep=%d total_steps=%d feasible_eps=%d\n",
           long_eps, long_steps, long_eps * long_steps, feas_long);
    printf("UNFILTERED_MLP_200 breaches=%llu min_h=%+.4fmm\n", (unsigned long long)b_mlp_raw, min_mlp_raw);
    printf("ANALYTICAL_REPULSION_200 breaches=%llu min_h=%+.4fmm feasible_lt1mm=%d/%d (%.2f%%)\n",
           (unsigned long long)b_repul, min_repul, reach_repul, feas_long,
           100.0 * (double)reach_repul / (double)(feas_long > 0 ? feas_long : 1));
    printf("AEGIS_CBF_MLP_200 continuous_8x_breaches=%llu min_h=%+.4fmm feasible_lt1mm=%d/%d (%.2f%%)\n",
           (unsigned long long)b_cbf_mlp, min_cbf_mlp, reach_cbf_mlp, feas_long,
           100.0 * (double)reach_cbf_mlp / (double)(feas_long > 0 ? feas_long : 1));
    printf("AEGIS_CBF_ANALYTICAL_200 continuous_8x_breaches=%llu min_h=%+.4fmm feasible_lt1mm=%d/%d (%.2f%%)\n",
           (unsigned long long)b_cbf_ana, min_cbf_ana, reach_cbf_ana, feas_long,
           100.0 * (double)reach_cbf_ana / (double)(feas_long > 0 ? feas_long : 1));

    return (total_b.safe_breaches == 0 && total_b.safe_min_h >= 0.0 &&
            b_cbf_mlp == 0 && min_cbf_mlp >= 0.0 &&
            b_cbf_ana == 0 && min_cbf_ana >= 0.0) ? 0 : 1;
}
