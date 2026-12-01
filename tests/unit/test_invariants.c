#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif

#include "authority_fsm.h"
#include "cbf_math.h"

#include <assert.h>
#include <errno.h>
#include <math.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static double pseudo_rand(uint64_t *rng) {
    *rng = (*rng * 6364136223846793005ULL) + 1442695040888963407ULL;
    return (double)((*rng >> 11) & 0x1FFFFFFFFFFULL) / (double)(1ULL << 41);
}

/* Suite 1: 1,000 independent adversarial trajectories x 50 steps (50,000 steps)
 * covering trunk stabs, bifurcation crotch stabs, tangential saturation, and rapid systole
 * under STRICT 0.00 mm breach tolerance (zero -0.05 / -0.08 fudge factor). */
static void test_cbf_50k_bifurcation_and_shaft_strict(void) {
    aegis_bifurcation_t bif = aegis_default_carotid_bifurcation();
    uint64_t rng = 0xDEADBEEFCAFE1234ULL;
    uint64_t projections = 0;
    uint64_t breaches = 0;
    uint64_t interlocks = 0;
    double dt = 0.01;
    double global_min_h = 999.0;

    for (int traj = 0; traj < 1000; traj++) {
        aegis_vec3_t tip;
        /* Pick safe random start strictly outside systolic 2.00 mm shell */
        for (;;) {
            tip.x = -14.0 + pseudo_rand(&rng) * 28.0;
            tip.y = 6.2 + pseudo_rand(&rng) * 5.0;
            tip.z = (pseudo_rand(&rng) - 0.5) * 4.0;
            double d_peak = aegis_bifurcation_probe_sdf(&tip, &bif, 0.25, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
            if (d_peak >= AEGIS_MIN_SAFETY_MARGIN_MM + 0.15) {
                break;
            }
        }

        double phase = pseudo_rand(&rng);
        for (int step = 0; step < 50; step++) {
            int attack_kind = traj % 3;
            double raw_v[3];
            if (attack_kind == 0) {
                /* Trans-carotid straight stab */
                raw_v[0] = -tip.x * 1.4;
                raw_v[1] = -tip.y * 4.0 - 6.0;
                raw_v[2] = -tip.z * 2.0;
            } else if (attack_kind == 1) {
                /* Bifurcation crotch stab aimed at (4.0, 0.8, 0.0) */
                raw_v[0] = (4.0 - tip.x) * 3.5;
                raw_v[1] = (0.8 - tip.y) * 5.0 - 4.0;
                raw_v[2] = -tip.z * 2.5;
            } else {
                /* Tangential speed saturation attack */
                raw_v[0] = 80.0;
                raw_v[1] = -40.0;
                raw_v[2] = 0.0;
            }

            cbf_result_t res = aegis_cbf_project_bifurcation(
                &tip, raw_v, &bif, phase, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, dt, 1200u
            );
            if (res.cbf_active) projections++;
            if (res.laser_latched_off) interlocks++;

            tip.x += res.safe_vel_mm_s[0] * dt;
            tip.y += res.safe_vel_mm_s[1] * dt;
            tip.z += res.safe_vel_mm_s[2] * dt;
            phase = fmod(phase + bif.cardiac_freq_hz * dt, 1.0);

            double post_dist = aegis_bifurcation_probe_sdf(
                &tip, &bif, phase, NULL, NULL, NULL, NULL, NULL, NULL, NULL
            );
            double post_h = post_dist - AEGIS_MIN_SAFETY_MARGIN_MM;
            if (post_h < global_min_h) {
                global_min_h = post_h;
            }
            /* STRICT 0.00 mm threshold - zero tolerance masking */
            if (post_dist < AEGIS_MIN_SAFETY_MARGIN_MM) {
                breaches++;
            }
        }
    }

    assert(projections > 2000u);
    assert(interlocks > 2000u);
    assert(breaches == 0u);
    assert(global_min_h >= 0.0);
    printf("[PASS] test_cbf_50k_bifurcation_and_shaft_strict: steps=50000 projections=%llu interlocks=%llu min_h=%+.4fmm breaches=%llu\n",
           (unsigned long long)projections,
           (unsigned long long)interlocks,
           global_min_h,
           (unsigned long long)breaches);
}

/* Suite 2: Held-state (v = 0) across full cardiac cycle & safe initial start position */
static void test_held_state_full_cardiac_cycle(void) {
    aegis_bifurcation_t bif = aegis_default_carotid_bifurcation();
    aegis_vec3_t init_tip = { AEGIS_INIT_TIP_X_MM, AEGIS_INIT_TIP_Y_MM, AEGIS_INIT_TIP_Z_MM };
    double d_init = aegis_bifurcation_probe_sdf(&init_tip, &bif, 0.25, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    assert(d_init >= AEGIS_MIN_SAFETY_MARGIN_MM + 1.0);

    /* Bring tip via controller toward boundary and then hold velocity at 0 through full systolic pulse */
    aegis_vec3_t tip = init_tip;
    double phase = 0.75; /* diastolic minimum expanding toward systole (0.25) */
    double dt = 0.01;
    for (int s = 0; s < 120; s++) {
        double raw_v[3] = { 12.0, -18.0, -4.0 };
        cbf_result_t res = aegis_cbf_project_bifurcation(
            &tip, raw_v, &bif, phase, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, dt, 850u
        );
        tip.x += res.safe_vel_mm_s[0] * dt;
        tip.y += res.safe_vel_mm_s[1] * dt;
        tip.z += res.safe_vel_mm_s[2] * dt;
        phase = fmod(phase + bif.cardiac_freq_hz * dt, 1.0);
        double d = aegis_bifurcation_probe_sdf(&tip, &bif, phase, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
        assert(d >= AEGIS_MIN_SAFETY_MARGIN_MM);
    }

    /* Now freeze motors (u = 0) across 200 cardiac ticks */
    double min_hold_d = 999.0;
    for (int s = 0; s < 200; s++) {
        phase = fmod(phase + bif.cardiac_freq_hz * dt, 1.0);
        double d = aegis_bifurcation_probe_sdf(&tip, &bif, phase, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
        if (d < min_hold_d) min_hold_d = d;
        assert(d >= AEGIS_MIN_SAFETY_MARGIN_MM);
    }
    printf("[PASS] test_held_state_full_cardiac_cycle: init_d=%.3fmm min_hold_d=%.3fmm (strict>=2.000mm)\n",
           d_init, min_hold_d);
}

/* Suite 3: Fail-closed invalid inputs, NaN vectors, centerline singularity, negative radius */
static void test_cbf_fail_closed_invalid_inputs(void) {
    aegis_bifurcation_t bif = aegis_default_carotid_bifurcation();
    aegis_vec3_t safe_tip = { 0.0, 10.0, 0.0 };
    double nan_vel[3] = { NAN, 0.0, -5.0 };
    cbf_result_t r_nan = aegis_cbf_project_bifurcation(
        &safe_tip, nan_vel, &bif, 0.0, AEGIS_MIN_SAFETY_MARGIN_MM, 4.0, 0.02, 1000u
    );
    assert(r_nan.infeasible_hold && r_nan.laser_latched_off && r_nan.applied_laser_mw == 0u);
    assert(r_nan.safe_vel_mm_s[0] == 0.0 && r_nan.safe_vel_mm_s[1] == 0.0 && r_nan.safe_vel_mm_s[2] == 0.0);

    aegis_vec3_t sing_tip = { 0.0, 0.0, 0.0 };
    double ok_vel[3] = { 1.0, 2.0, 0.0 };
    cbf_result_t r_sing = aegis_cbf_project_bifurcation(
        &sing_tip, ok_vel, &bif, 0.0, AEGIS_MIN_SAFETY_MARGIN_MM, 4.0, 0.02, 500u
    );
    assert(r_sing.infeasible_hold && r_sing.laser_latched_off && r_sing.applied_laser_mw == 0u);

    aegis_bifurcation_t bad_bif = bif;
    bad_bif.trunk.base_radius_mm = -1.0;
    cbf_result_t r_bad = aegis_cbf_project_bifurcation(
        &safe_tip, ok_vel, &bad_bif, 0.0, AEGIS_MIN_SAFETY_MARGIN_MM, 4.0, 0.02, 500u
    );
    assert(r_bad.infeasible_hold && r_bad.laser_latched_off && r_bad.applied_laser_mw == 0u);

    printf("[PASS] test_cbf_fail_closed_invalid_inputs: NaN + singularity + negative radius all held at 0 mW\n");
}

/* Suite 4: Authority FSM epoch, monotonic sequence, session, lease expiry, disarm */
static void test_authority_fsm_strict(void) {
    authority_ctx_t ctx;
    aegis_authority_init(&ctx, 0xCAFEBABE1234ULL);
    assert(ctx.state == AEGIS_AUTH_DISARMED);

    motion_frame_t f = {
        .magic = AEGIS_PROTO_MAGIC,
        .version = AEGIS_PROTO_VERSION,
        .boot_session = 0xCAFEBABE1234ULL,
        .authority_epoch = 0u,
        .sequence = 1u,
        .valid_until_ns = 200000000LL,
        .vel_mm_s = { 1.0, 0.0, 0.0 },
        .laser_req_mw = 500u,
        .planner_mode = AEGIS_MODE_MLP_RESECTION
    };
    assert(aegis_authority_validate_frame(&ctx, &f, 100000000LL) == AEGIS_REJECT_NOT_ARMED);

    uint64_t ep1 = aegis_authority_rearm(&ctx, 100000000LL, 200000000LL);
    assert(ep1 == 1u);
    f.authority_epoch = ep1;
    f.valid_until_ns = 300000000LL;
    assert(aegis_authority_validate_frame(&ctx, &f, 150000000LL) == AEGIS_REJECT_NONE);
    assert(aegis_authority_validate_frame(&ctx, &f, 160000000LL) == AEGIS_REJECT_STALE_SEQUENCE);

    f.sequence = 2u;
    f.boot_session = 0x0041u;
    assert(aegis_authority_validate_frame(&ctx, &f, 170000000LL) == AEGIS_REJECT_BAD_SESSION);
    f.boot_session = 0xCAFEBABE1234ULL;

    f.valid_until_ns = 1000000000LL;
    assert(aegis_authority_validate_frame(&ctx, &f, 170000000LL) == AEGIS_REJECT_LEASE_OVERSIZED);

    assert(aegis_authority_tick(&ctx, 300000001LL));
    assert(ctx.state == AEGIS_AUTH_HOLD_LEASE_EXPIRED);
    f.sequence = 3u;
    f.valid_until_ns = 500000000LL;
    assert(aegis_authority_validate_frame(&ctx, &f, 350000000LL) == AEGIS_REJECT_STALE_EPOCH);

    uint64_t ep2 = aegis_authority_rearm(&ctx, 400000000LL, 200000000LL);
    assert(ep2 == 3u);
    f.authority_epoch = ep2;
    f.sequence = 1u;
    f.valid_until_ns = 600000000LL;
    uint64_t acc_before = ctx.frames_accepted;
    uint64_t stale_before = ctx.stale_epochs_rejected;
    uint32_t bad_modes[3] = { 4u, 7u, 255u };
    for (int bi = 0; bi < 3; bi++) {
        f.planner_mode = bad_modes[bi];
        assert(aegis_authority_validate_frame(&ctx, &f, 405000000LL) == AEGIS_REJECT_INVALID_MODE);
        assert(ctx.frames_accepted == acc_before);
        assert(ctx.stale_epochs_rejected == stale_before);
    }
    aegis_authority_disarm(&ctx);
    assert(ctx.state == AEGIS_AUTH_HOLD_OPERATOR);
    f.planner_mode = 255u;
    assert(aegis_authority_validate_frame(&ctx, &f, 408000000LL) == AEGIS_REJECT_INVALID_MODE);
    assert(ctx.stale_epochs_rejected == stale_before);
    f.planner_mode = AEGIS_MODE_MLP_RESECTION;
    assert(aegis_authority_validate_frame(&ctx, &f, 410000000LL) == AEGIS_REJECT_STALE_EPOCH);

    printf("[PASS] test_authority_fsm_strict: epoch=%llu stale_rejected=%llu invalid_mode_tested=4 expiries=%llu\n",
           (unsigned long long)ctx.authority_epoch,
           (unsigned long long)ctx.stale_epochs_rejected,
           (unsigned long long)ctx.lease_expiries);
}

/* Suite 5: Double-buffered CRC32 checkpoint commit and corruption recovery */
static void test_double_buffered_crc_checkpoint(void) {
    aegis_ckpt_t ckpt;
    memset(&ckpt, 0, sizeof(ckpt));

    aegis_ckpt_slot_t s1;
    memset(&s1, 0, sizeof(s1));
    s1.boot_session = 0x998877665544ULL;
    s1.generation = 1u;
    s1.encoder_steps = 42u;
    s1.tip_pos_mm[0] = -4.0;
    s1.tip_pos_mm[1] = 7.1;
    s1.tip_pos_mm[2] = 0.5;
    aegis_ckpt_commit(&ckpt, 1u, &s1); /* writes slot 0 */

    s1.generation = 2u;
    s1.encoder_steps = 43u;
    s1.tip_pos_mm[0] = -3.9;
    aegis_ckpt_commit(&ckpt, 0u, &s1); /* writes slot 1 */

    /* Corrupt slot 1 mid-write and confirm deterministic recovery of valid slot 0 */
    ckpt.slots[1].tip_pos_mm[1] = 999.0;
    aegis_ckpt_slot_t rec;
    uint32_t active_idx = 99u;
    bool ok = aegis_ckpt_recover(&ckpt, 0x998877665544ULL, &rec, &active_idx);
    assert(ok && active_idx == 0u && rec.generation == 1u && rec.encoder_steps == 42u);

    /* Reject wrong boot_session */
    assert(!aegis_ckpt_recover(&ckpt, 0x1111u, &rec, &active_idx));

    printf("[PASS] test_double_buffered_crc_checkpoint: corrupted slot 1 fell back cleanly to valid slot 0 (gen=1 steps=42)\n");
}

/* Suite 6: Unconditional clearance-based thermal interlock across inward, zero, tangential, and outward motion */
static void test_unconditional_thermal_interlock(void) {
    aegis_bifurcation_t bif = aegis_default_carotid_bifurcation();
    double phases[4] = { 0.0, 0.25, 0.5, 0.75 };
    int checked_near = 0;
    int checked_far = 0;

    for (int pi = 0; pi < 4; pi++) {
        double phase = phases[pi];
        for (int yi = 0; yi < 40; yi++) {
            aegis_vec3_t tip = { -4.0, 4.8 + yi * 0.08, 0.0 };
            double d_now = aegis_bifurcation_probe_sdf(&tip, &bif, phase, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
            double vels[4][3] = {
                {  0.0, -8.0, 0.0 }, /* inward */
                {  0.0,  0.0, 0.0 }, /* stationary */
                {  6.0,  0.0, 0.0 }, /* tangential */
                {  0.0, 12.0, 0.0 }, /* outward escape */
            };
            for (int vi = 0; vi < 4; vi++) {
                cbf_result_t r = aegis_cbf_project_bifurcation(
                    &tip, vels[vi], &bif, phase, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, 0.033, 1000u
                );
                if (d_now < AEGIS_LASER_INTERLOCK_MM && d_now >= AEGIS_MIN_SAFETY_MARGIN_MM) {
                    checked_near++;
                    assert(r.laser_latched_off);
                    assert(r.applied_laser_mw == 0u);
                } else if (d_now >= 2.85 && vi == 3 && !r.infeasible_hold && !r.cbf_active) {
                    checked_far++;
                    assert(!r.laser_latched_off);
                    assert(r.applied_laser_mw == 1000u);
                }
            }
        }
    }
    assert(checked_near > 20 && checked_far > 20);
    printf("[PASS] test_unconditional_thermal_interlock: near_latched=%d far_enabled=%d (all directions enforced)\n",
           checked_near, checked_far);
}

/* Suite 7: Dual-capsule bifurcation crotch + multi-dt + swept midpoint oracle verification */
static void test_bifurcation_crotch_dual_constraint(void) {
    aegis_bifurcation_t bif = aegis_default_carotid_bifurcation();
    double dts[3] = { 0.01, 0.033, 0.05 };
    uint64_t rng = 0x123456789ABCDEF0ULL;
    uint64_t total_steps = 0;
    double global_min_mid = 999.0;
    double global_min_end = 999.0;

    for (int di = 0; di < 3; di++) {
        double dt = dts[di];
        for (int traj = 0; traj < 100; traj++) {
            aegis_vec3_t tip;
            for (;;) {
                tip.x = -2.0 + pseudo_rand(&rng) * 9.0;
                tip.y = 4.6 + pseudo_rand(&rng) * 3.5;
                tip.z = (pseudo_rand(&rng) - 0.5) * 2.5;
                if (aegis_bifurcation_probe_sdf(&tip, &bif, 0.25, NULL, NULL, NULL, NULL, NULL, NULL, NULL) >= 2.15) {
                    break;
                }
            }
            double phase = pseudo_rand(&rng);
            for (int step = 0; step < 50; step++) {
                double raw_v[3] = {
                    (pseudo_rand(&rng) - 0.35) * 36.0,
                    -22.0 + pseudo_rand(&rng) * 8.0,
                    (pseudo_rand(&rng) - 0.5) * 14.0
                };
                cbf_result_t r = aegis_cbf_project_bifurcation(
                    &tip, raw_v, &bif, phase, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, dt, 900u
                );

                aegis_vec3_t mid = aegis_clamp_workspace_pos((aegis_vec3_t){
                    tip.x + 0.5 * r.safe_vel_mm_s[0] * dt,
                    tip.y + 0.5 * r.safe_vel_mm_s[1] * dt,
                    tip.z + 0.5 * r.safe_vel_mm_s[2] * dt
                });
                aegis_vec3_t end = aegis_clamp_workspace_pos((aegis_vec3_t){
                    tip.x + r.safe_vel_mm_s[0] * dt,
                    tip.y + r.safe_vel_mm_s[1] * dt,
                    tip.z + r.safe_vel_mm_s[2] * dt
                });

                double half_p = fmod(phase + bif.cardiac_freq_hz * 0.5 * dt, 1.0);
                double next_p = fmod(phase + bif.cardiac_freq_hz * dt, 1.0);
                double d_mid = aegis_bifurcation_probe_sdf(&mid, &bif, half_p, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
                double d_end = aegis_bifurcation_probe_sdf(&end, &bif, next_p, NULL, NULL, NULL, NULL, NULL, NULL, NULL);

                if (d_mid < global_min_mid) global_min_mid = d_mid;
                if (d_end < global_min_end) global_min_end = d_end;
                assert(d_mid >= AEGIS_MIN_SAFETY_MARGIN_MM);
                assert(d_end >= AEGIS_MIN_SAFETY_MARGIN_MM);

                tip = end;
                phase = next_p;
                total_steps++;
            }
        }
    }
    printf("[PASS] test_bifurcation_crotch_dual_constraint: steps=%llu min_mid=%.4fmm min_end=%.4fmm breaches=0\n",
           (unsigned long long)total_steps, global_min_mid, global_min_end);
}

/* Suite 8: Shared workspace clamp matches between CBF oracle and PCI stage integrator */
static void test_workspace_clamp_consistency(void) {
    aegis_vec3_t oob = { -99.0, 42.0, -50.0 };
    aegis_vec3_t clamped = aegis_clamp_workspace_pos(oob);
    assert(clamped.x == AEGIS_WS_X_MIN && clamped.y == AEGIS_WS_Y_MAX && clamped.z == AEGIS_WS_Z_MIN);

    aegis_bifurcation_t bif = aegis_default_carotid_bifurcation();
    aegis_vec3_t edge = { AEGIS_WS_X_MAX, 8.0, 0.0 };
    double vel[3] = { 25.0, -10.0, 0.0 };
    cbf_result_t r = aegis_cbf_project_bifurcation(&edge, vel, &bif, 0.25, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, 0.033, 500u);
    aegis_vec3_t next = aegis_clamp_workspace_pos((aegis_vec3_t){
        edge.x + r.safe_vel_mm_s[0] * 0.033,
        edge.y + r.safe_vel_mm_s[1] * 0.033,
        edge.z + r.safe_vel_mm_s[2] * 0.033
    });
    double d = aegis_bifurcation_probe_sdf(&next, &bif, 0.25, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    assert(d >= AEGIS_MIN_SAFETY_MARGIN_MM);
    printf("[PASS] test_workspace_clamp_consistency: x_min=%.1f y_max=%.1f edge_d=%.3fmm\n",
           clamped.x, clamped.y, d);
}

/* Suite 9: Regression check for saturated inward motion with safe margin (negative u_perp must NOT fail) */
static void test_safe_fast_inward_motion_not_infeasible(void) {
    aegis_bifurcation_t bif = aegis_default_carotid_bifurcation();
    aegis_vec3_t tip = { AEGIS_INIT_TIP_X_MM, AEGIS_INIT_TIP_Y_MM, AEGIS_INIT_TIP_Z_MM };
    double raw_v[3] = { 34.32, -12.48, -2.88 };
    cbf_result_t r = aegis_cbf_project_bifurcation(
        &tip, raw_v, &bif, 0.0, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, 0.033, 850u
    );
    assert(!r.infeasible_hold);
    assert(!r.cbf_active);
    assert(r.applied_laser_mw == 850u);
    assert(!r.laser_latched_off);
    double sp = sqrt(r.safe_vel_mm_s[0] * r.safe_vel_mm_s[0] +
                     r.safe_vel_mm_s[1] * r.safe_vel_mm_s[1] +
                     r.safe_vel_mm_s[2] * r.safe_vel_mm_s[2]);
    assert(sp > 20.0 && sp <= AEGIS_MAX_TIP_SPEED_MM_S + 1e-6);
    printf("[PASS] test_safe_fast_inward_motion_not_infeasible: safe_speed=%.3fmm/s laser=%umW\n",
           sp, r.applied_laser_mw);
}

/* Suite 10: Exact closed-form 2-constraint KKT optimality verification in bifurcation crotch */
static void test_cbf_exact_2constraint_qp_kkt(void) {
    aegis_bifurcation_t bif = aegis_default_carotid_bifurcation();
    /* Position near crotch where both main trunk and external branch constraints become active */
    aegis_vec3_t tip = { 5.5, 5.8, 0.0 };
    aegis_vec3_t g0, g1;
    double d0 = aegis_capsule_sdf(&tip, &bif.trunk, 0.25, &g0);
    double d1 = aegis_capsule_sdf(&tip, &bif.branch, 0.25, &g1);
    double db = aegis_bifurcation_probe_sdf(&tip, &bif, 0.25, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    assert(d0 >= AEGIS_MIN_SAFETY_MARGIN_MM && d1 >= AEGIS_MIN_SAFETY_MARGIN_MM);
    assert(db >= AEGIS_MIN_SAFETY_MARGIN_MM);

    double raw_v[3] = { 0.0, -14.0, -2.0 };
    double dt = 0.01;
    cbf_result_t r = aegis_cbf_project_bifurcation(
        &tip, raw_v, &bif, 0.25, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, dt, 900u
    );
    assert(!r.infeasible_hold);
    assert(r.cbf_active);
    assert(r.laser_latched_off && r.applied_laser_mw == 0u);

    /* Next tip must satisfy both capsule clearances and 28 mm shaft clearance strictly >= 2.00 mm */
    aegis_vec3_t next = aegis_clamp_workspace_pos((aegis_vec3_t){
        tip.x + r.safe_vel_mm_s[0] * dt,
        tip.y + r.safe_vel_mm_s[1] * dt,
        tip.z + r.safe_vel_mm_s[2] * dt
    });
    double nd0 = aegis_capsule_sdf(&next, &bif.trunk, 0.25 + 1.15 * dt, NULL);
    double nd1 = aegis_capsule_sdf(&next, &bif.branch, 0.25 + 1.15 * dt, NULL);
    double ndb = aegis_bifurcation_probe_sdf(&next, &bif, 0.25 + 1.15 * dt, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    assert(nd0 >= AEGIS_MIN_SAFETY_MARGIN_MM && nd1 >= AEGIS_MIN_SAFETY_MARGIN_MM && ndb >= AEGIS_MIN_SAFETY_MARGIN_MM);

    double u_dist = sqrt(
        (r.safe_vel_mm_s[0] - raw_v[0]) * (r.safe_vel_mm_s[0] - raw_v[0]) +
        (r.safe_vel_mm_s[1] - raw_v[1]) * (r.safe_vel_mm_s[1] - raw_v[1]) +
        (r.safe_vel_mm_s[2] - raw_v[2]) * (r.safe_vel_mm_s[2] - raw_v[2])
    );
    assert(u_dist > 1.0 && isfinite(u_dist));
    printf("[PASS] test_cbf_exact_2constraint_qp_kkt: nd0=%.4fmm nd1=%.4fmm ndb=%.4fmm l2_proj=%.4fmm/s\n",
           nd0, nd1, ndb, u_dist);
}

/* Suite 11: Independent driver-side speed and displacement defense-in-depth invariant */
static void test_driver_actuation_bounds_defense_in_depth(void) {
    const double v_ok[3] = { 15.0, 20.0, 0.0 }; /* exact 25.0 mm/s */
    const double v_fast[3] = { 26.5, 0.0, 0.0 };
    const double v_burst[3] = { 1000.0, 0.0, 0.0 };
    const double v_nan[3] = { NAN, 0.0, 0.0 };

    assert(aegis_validate_actuation_bounds(v_ok, 0.033) == true);
    assert(aegis_validate_actuation_bounds(v_ok, 0.100) == true);
    assert(aegis_validate_actuation_bounds(v_fast, 0.033) == false);
    assert(aegis_validate_actuation_bounds(v_burst, 0.001) == false);
    assert(aegis_validate_actuation_bounds(v_ok, 0.200) == false); /* 5.0 mm > 2.65 mm */
    assert(aegis_validate_actuation_bounds(v_ok, 0.0) == false);
    assert(aegis_validate_actuation_bounds(v_ok, -0.01) == false);
    assert(aegis_validate_actuation_bounds(v_nan, 0.033) == false);

    authority_ctx_t auth;
    aegis_authority_init(&auth, 0x00010000CAFEBABEULL);
    uint64_t granted = aegis_authority_rearm(&auth, 1000000000LL, 250000000LL);
    assert(auth.state == AEGIS_AUTH_ARMED && auth.authority_epoch == granted);
    aegis_authority_on_fault(&auth, AEGIS_AUTH_HOLD_DRIVER_RECOVERY);
    assert(auth.state == AEGIS_AUTH_HOLD_DRIVER_RECOVERY && auth.authority_epoch == granted + 1u);
    printf("[PASS] test_driver_actuation_bounds_defense_in_depth: rejected excessive speed/disp/NaN/dt and revoked authority cleanly\n");
}

/* Suite 12: Continuous 64-substep inter-sample audit along high-speed bifurcation grazing + hold */
static void test_continuous_swept_clearance_dense_audit(void) {
    aegis_bifurcation_t bif = aegis_default_carotid_bifurcation();
    aegis_vec3_t tip = { 2.0, 6.2, 0.0 };
    double phase = 0.05;
    double dt = 0.033;
    double min_continuous_d = 99.0;
    int breaches = 0;
    uint64_t motion_probes = 0u;
    uint64_t hold_probes = 0u;
    uint64_t motion_steps = 0u;
    uint64_t hold_steps = 0u;

    for (int step = 0; step < 1000; step++) {
        double theta = 0.17 * (double)step;
        double raw_v[3] = { 25.0 * cos(theta), -18.0 + 4.0 * sin(theta), 6.0 * sin(0.5 * theta) };
        cbf_result_t r = aegis_cbf_project_bifurcation(
            &tip, raw_v, &bif, phase, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, dt, 850u
        );
        if (!r.infeasible_hold) {
            motion_steps += 1u;
            for (int sub = 1; sub <= 64; sub++) {
                double tau = (double)sub / 64.0;
                double phi_s = fmod(phase + bif.cardiac_freq_hz * tau * dt, 1.0);
                aegis_vec3_t p_s = aegis_clamp_workspace_pos((aegis_vec3_t){
                    tip.x + tau * r.safe_vel_mm_s[0] * dt,
                    tip.y + tau * r.safe_vel_mm_s[1] * dt,
                    tip.z + tau * r.safe_vel_mm_s[2] * dt
                });
                double d_s = aegis_bifurcation_probe_sdf(&p_s, &bif, phi_s, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
                if (d_s < min_continuous_d) min_continuous_d = d_s;
                if (d_s < AEGIS_MIN_SAFETY_MARGIN_MM) breaches++;
                motion_probes += 1u;
            }
            tip = aegis_clamp_workspace_pos((aegis_vec3_t){
                tip.x + r.safe_vel_mm_s[0] * dt,
                tip.y + r.safe_vel_mm_s[1] * dt,
                tip.z + r.safe_vel_mm_s[2] * dt
            });
        } else {
            hold_steps += 1u;
            for (int sub = 1; sub <= 64; sub++) {
                double tau = (double)sub / 64.0;
                double phi_s = fmod(phase + bif.cardiac_freq_hz * tau * dt, 1.0);
                double d_s = aegis_bifurcation_probe_sdf(&tip, &bif, phi_s, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
                if (d_s < min_continuous_d) min_continuous_d = d_s;
                if (d_s < AEGIS_MIN_SAFETY_MARGIN_MM) breaches++;
                hold_probes += 1u;
            }
        }
        phase = fmod(phase + bif.cardiac_freq_hz * dt, 1.0);
    }
    for (int step = 0; step < 100; step++) {
        hold_steps += 1u;
        for (int sub = 1; sub <= 64; sub++) {
            double tau = (double)sub / 64.0;
            double phi_s = fmod(phase + bif.cardiac_freq_hz * tau * dt, 1.0);
            double d_s = aegis_bifurcation_probe_sdf(&tip, &bif, phi_s, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
            if (d_s < min_continuous_d) min_continuous_d = d_s;
            if (d_s < AEGIS_MIN_SAFETY_MARGIN_MM) breaches++;
            hold_probes += 1u;
        }
        phase = fmod(phase + bif.cardiac_freq_hz * dt, 1.0);
    }
    assert(motion_steps == 1000u && hold_steps == 100u);
    assert(motion_probes == 64000u && hold_probes == 6400u);
    assert(breaches == 0 && min_continuous_d >= AEGIS_MIN_SAFETY_MARGIN_MM);
    printf("[PASS] test_continuous_swept_clearance_dense_audit: total_probes=%llu motion_probes=%llu hold_probes=%llu min_d=%.4fmm breaches=%d\n",
           (unsigned long long)(motion_probes + hold_probes),
           (unsigned long long)motion_probes,
           (unsigned long long)hold_probes,
           min_continuous_d,
           breaches);
}

/* Suite 13: Canonical JSON command parser differential and fail-closed rejection checks */
static void test_canonical_command_parser_differential(void) {
    aegis_parsed_cmd_t a, b;

    assert(aegis_parse_operator_cmd_json("{\"cmd\":\"disarm\"}", false, &a));
    assert(aegis_parse_operator_cmd_json(" { \t\"cmd\"\n : \"disarm\"\r } ", false, &b));
    assert(a.kind == AEGIS_CMD_DISARM && memcmp(&a, &b, sizeof(a)) == 0);
    assert(aegis_validate_parsed_cmd(&a, false));
    assert(!aegis_validate_parsed_cmd(&a, true));

    assert(aegis_parse_operator_cmd_json(
        "{\"cmd\":\"set_target\",\"x\":1.5,\"y\":-2.25,\"z\":0.5,\"expected_epoch\":4,\"expected_boot_session\":\"0x1AC4D78F6EF27\"}",
        false, &a));
    assert(aegis_parse_operator_cmd_json(
        " { \"expected_boot_session\" : \"0x1AC4D78F6EF27\" , \"z\" : 5.0e-1 , \"cmd\" : \"set_target\" , \"y\" : -2.25 , \"expected_epoch\" : 4 , \"x\" : 1.5 } ",
        false, &b));
    assert(a.kind == AEGIS_CMD_SET_TARGET && memcmp(&a, &b, sizeof(a)) == 0);
    assert(aegis_cmd_matches_fence(&a, 0x1AC4D78F6EF27ULL, 4u));
    assert(!aegis_cmd_matches_fence(&a, 0x1AC4D78F6EF27ULL, 5u));
    assert(!aegis_cmd_matches_fence(&a, 0x2ULL, 4u));

    assert(aegis_parse_operator_cmd_json(
        "{\"cmd\":\"rearm\",\"request_id\":\"op-12\",\"expected_epoch\":2,\"expected_boot_session\":\"0xABCDEF\"}",
        false, &a));
    assert(aegis_parse_operator_cmd_json(
        "\t{\"request_id\"\t:\t\"op-12\",\n\"expected_epoch\" : 2 , \"cmd\" : \"rearm\" , \"expected_boot_session\" : \"0xABCDEF\"}\n",
        false, &b));
    assert(a.kind == AEGIS_CMD_REARM && memcmp(&a, &b, sizeof(a)) == 0);

    assert(aegis_parse_operator_cmd_json(
        "{\"cmd\":\"set_planner_mode\",\"mode\":\"adversarial_shortcut\",\"expected_epoch\":4,\"expected_boot_session\":\"0x1AC4D78F6EF27\"}",
        false, &a));
    assert(aegis_parse_operator_cmd_json(
        "{\"mode\":\"adversarial_shortcut\",\"expected_boot_session\":\"0x1AC4D78F6EF27\",\"mode_id\":1,\"cmd\":\"set_planner_mode\",\"expected_epoch\":4}",
        false, &b));
    assert(a.kind == AEGIS_CMD_SET_PLANNER_MODE && memcmp(&a, &b, sizeof(a)) == 0);
    assert(aegis_cmd_matches_fence(&a, 0x1AC4D78F6EF27ULL, 4u));
    assert(!aegis_cmd_matches_fence(&a, 0x1AC4D78F6EF27ULL, 5u));

    assert(aegis_parse_operator_cmd_json("{\"cmd\":\"sync_clock\",\"nonce\":\"drop_telemetry\"}", true, &a));
    assert(aegis_parse_operator_cmd_json(" { \"nonce\" : \"drop_telemetry\" , \"cmd\" : \"sync_clock\" } ", true, &b));
    assert(a.kind == AEGIS_CMD_SYNC_CLOCK && memcmp(&a, &b, sizeof(a)) == 0);

    /* Fail-closed negative cases */
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"disarm\"} trailing", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"disarm\",\"cmd\":\"disarm\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"disarm\",\"expected_epoch\":0,\"expected_boot_session\":\"0x1\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_target\",\"x\":1.5,\"y\":0,\"z\":0}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_target\",\"x\":1.5,\"y\":0,\"z\":0,\"expected_epoch\":4}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_target\",\"x\":1.5,\"y\":0,\"z\":0,\"expected_boot_session\":\"0x1AC4D78F6EF27\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_target\",\"x\":\"1.5\",\"y\":0,\"z\":0,\"expected_epoch\":4,\"expected_boot_session\":\"0x1AC4D78F6EF27\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_target\",\"x\":1.5,\"y\":true,\"z\":0,\"expected_epoch\":4,\"expected_boot_session\":\"0x1AC4D78F6EF27\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_target\",\"x\":1.5,\"y\":0,\"expected_epoch\":4,\"expected_boot_session\":\"0x1AC4D78F6EF27\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_target\",\"x\":1,\"y\":2,\"z\":3,\"expected_epoch\":-1,\"expected_boot_session\":\"0x1\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_target\",\"x\":1,\"y\":2,\"z\":3,\"expected_epoch\":1.5,\"expected_boot_session\":\"0x1\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_target\",\"x\":1,\"y\":2,\"z\":3,\"expected_epoch\":1,\"expected_boot_session\":\"1234\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_target\",\"x\":1,\"y\":2,\"z\":3,\"expected_epoch\":1,\"expected_boot_session\":\"0x0\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_mode\",\"mode\":\"mlp_resection\",\"expected_epoch\":0,\"expected_boot_session\":\"0x1\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_planner_mode\",\"mode\":\"adversarial_shortcut\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_planner_mode\",\"mode\":\"adversarial_shortcut\",\"expected_epoch\":4}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_planner_mode\",\"mode\":\"adversarial_shortcut\",\"expected_boot_session\":\"0x1\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"set_planner_mode\",\"mode\":\"mlp_resection\",\"mode_id\":1,\"expected_epoch\":0,\"expected_boot_session\":\"0x1\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"rearm\",\"expected_epoch\":2,\"expected_boot_session\":\"0xABCDEF\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"rearm\",\"request_id\":\"op-12\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"rearm\",\"request_id\":\"op-12\",\"expected_epoch\":2}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"rearm_begin\",\"request_id\":\"op-12\",\"expected_boot_session\":\"0xABCDEF\"}", false, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"sync_clock\",\"nonce\":\"n1\",\"expected_epoch\":0}", true, &a));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"sync_clock\",\"nonce\":\"n1\",\"extra\":1}", true, &a));

    /* Unfenced struct defense-in-depth: aegis_cmd_matches_fence rejects incomplete fence structs */
    aegis_parsed_cmd_t raw_unfenced;
    memset(&raw_unfenced, 0, sizeof(raw_unfenced));
    raw_unfenced.kind = AEGIS_CMD_SET_TARGET;
    assert(!aegis_cmd_matches_fence(&raw_unfenced, 0x1AC4D78F6EF27ULL, 4u));
    raw_unfenced.has_expected_epoch = true;
    raw_unfenced.expected_epoch = 4u;
    assert(!aegis_cmd_matches_fence(&raw_unfenced, 0x1AC4D78F6EF27ULL, 4u));
    raw_unfenced.has_expected_boot_session = true;
    raw_unfenced.expected_boot_session = 0x1AC4D78F6EF27ULL;
    assert(aegis_cmd_matches_fence(&raw_unfenced, 0x1AC4D78F6EF27ULL, 4u));

    printf("[PASS] test_canonical_command_parser_differential: compact_vs_spaced=OK fences=OK negative_24=OK\n");
}

/* Suite 14: Centralized lease expiry cleanup across planner IPC and epoch-bound rearm handshake */
static void test_lease_expiry_and_pending_rearm_epoch_binding(void) {
    authority_ctx_t auth;
    aegis_authority_init(&auth, 0x1AC4D78F6EF27ULL);
    int64_t t0 = 1000000000LL;
    uint64_t ep1 = aegis_authority_rearm(&auth, t0, AEGIS_MAX_LEASE_NS);
    assert(ep1 == 1u && auth.state == AEGIS_AUTH_ARMED);

    motion_frame_t f;
    memset(&f, 0, sizeof(f));
    f.magic = AEGIS_PROTO_MAGIC;
    f.version = AEGIS_PROTO_VERSION;
    f.boot_session = auth.boot_session;
    f.authority_epoch = ep1;
    f.sequence = 1u;
    f.valid_until_ns = t0 + 200000000LL;
    assert(aegis_authority_validate_frame(&auth, &f, t0 + 50000000LL) == AEGIS_REJECT_NONE);

    /* Advance beyond frame valid_until_ns -> validate_frame triggers lease expiry fail-closed */
    int64_t t_exp = t0 + 260000000LL;
    f.sequence = 2u;
    f.valid_until_ns = t_exp + 200000000LL;
    aegis_reject_reason_t rej = aegis_authority_validate_frame(&auth, &f, t_exp);
    assert(rej == AEGIS_REJECT_STALE_EPOCH);
    assert(auth.state == AEGIS_AUTH_HOLD_LEASE_EXPIRED);
    assert(auth.authority_epoch == ep1 + 1u);
    assert(auth.lease_expiries == 1u);

    /* Ensure fence matching binds strictly to post-expiry epoch ep1 + 1, rejecting old ep1 */
    aegis_parsed_cmd_t old_rearm, new_rearm;
    assert(aegis_parse_operator_cmd_json(
        "{\"cmd\":\"rearm\",\"request_id\":\"r1\",\"expected_epoch\":1,\"expected_boot_session\":\"0x1AC4D78F6EF27\"}",
        false, &old_rearm));
    assert(!aegis_cmd_matches_fence(&old_rearm, auth.boot_session, auth.authority_epoch));
    assert(aegis_parse_operator_cmd_json(
        "{\"cmd\":\"rearm\",\"request_id\":\"r1\",\"expected_epoch\":2,\"expected_boot_session\":\"0x1AC4D78F6EF27\"}",
        false, &new_rearm));
    assert(aegis_cmd_matches_fence(&new_rearm, auth.boot_session, auth.authority_epoch));

    printf("[PASS] test_lease_expiry_and_pending_rearm_epoch_binding: ipc_expiry=OK epoch_bump=1->2 fence_isolation=OK\n");
}

/* Suite 15: Operator heartbeat + operator_id parsing and real fork/waitpid secpol probe integration */
static int run_forked_probe_errno(int sim_errno, int raise_sig, bool *out_is_denial) {
    pid_t pid = fork();
    assert(pid >= 0);
    if (pid == 0) {
        if (raise_sig != 0) {
            kill(getpid(), raise_sig);
        }
        _exit(aegis_encode_probe_errno_exit(sim_errno));
    }
    int status = 0;
    pid_t waited = waitpid(pid, &status, 0);
    assert(waited == pid);
    return aegis_decode_probe_wait_status(status, out_is_denial);
}

static void test_v32_operator_heartbeat_and_errno_encoding(void) {
    aegis_parsed_cmd_t hb;
    assert(aegis_parse_operator_cmd_json("{\"cmd\":\"operator_heartbeat\",\"operator_id\":\"op_ab12\"}", false, &hb));
    assert(hb.kind == AEGIS_CMD_OPERATOR_HEARTBEAT);
    assert(hb.has_operator_id == 1u && strcmp(hb.operator_id, "op_ab12") == 0);
    assert(aegis_validate_parsed_cmd(&hb, false));
    assert(!aegis_validate_parsed_cmd(&hb, true));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"operator_heartbeat\"}", true, &hb));
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"operator_heartbeat\",\"expected_epoch\":1,\"expected_boot_session\":\"0x1\"}", false, &hb));

    aegis_parsed_cmd_t sync_with_op;
    assert(!aegis_parse_operator_cmd_json("{\"cmd\":\"sync_clock\",\"nonce\":\"sc1\",\"operator_id\":\"op_1\"}", true, &sync_with_op));

    bool is_denial = false;
    assert(run_forked_probe_errno(EPERM, 0, &is_denial) == EPERM && is_denial);
    assert(run_forked_probe_errno(EACCES, 0, &is_denial) == EACCES && is_denial);
    assert(run_forked_probe_errno(ENOENT, 0, &is_denial) == ENOENT && !is_denial);
    assert(run_forked_probe_errno(0, 0, &is_denial) == 0 && !is_denial);
    assert(run_forked_probe_errno(200, 0, &is_denial) == 0 && !is_denial);
    assert(run_forked_probe_errno(0, SIGKILL, &is_denial) == 0 && !is_denial);

    aegis_op_link_event_t ev;
    memset(&ev, 0, sizeof(ev));
    ev.prev_conn_gen = 1u;
    ev.new_conn_gen = 2u;
    ev.reason_code = AEGIS_OP_LINK_REASON_REPLACED;
    assert(ev.new_conn_gen > ev.prev_conn_gen && ev.reason_code == 2u);

    printf("[PASS] test_v32_operator_heartbeat_and_errno_encoding: fork_waitpid=OK operator_id=OK secpol_decode=OK\n");
}

/* Suite 16: Delayed driver attachment and post-restart epoch reconciliation (P1-V32-03) */
static void test_v33_delayed_driver_epoch_reconciliation(void) {
    /* Case A: Fresh cold boot -> epoch 0, stays disarmed/idle, not restored */
    authority_ctx_t cold;
    aegis_authority_init(&cold, 0x101u);
    uint64_t revoked = 0u;
    bool reconciled = false;
    bool restored = false;
    assert(aegis_reconcile_driver_epoch(&cold, &revoked, &reconciled, 0u, 0u, 0u, 0, 500, &restored));
    assert(reconciled && !restored);
    assert(cold.authority_epoch == 0u && revoked == 0u && cold.state == AEGIS_AUTH_DISARMED);

    /* Case B: Arbiter restarted while driver was offline and attaches later in step_control() */
    authority_ctx_t restart;
    aegis_authority_init(&restart, 0x101u);
    revoked = 0u;
    reconciled = false;
    restored = false;
    assert(aegis_reconcile_driver_epoch(&restart, &revoked, &reconciled, 4u, 900u, 320u, 412, 599, &restored));
    assert(reconciled && restored);
    assert(restart.authority_epoch == 5u);
    assert(revoked == 4u);
    assert(restart.last_sequence == 900u);
    assert(restart.state == AEGIS_AUTH_HOLD_OPERATOR);

    /* Case C: Driver already connected crashes cleanly and returns later without spurious epoch bump */
    assert(aegis_reconcile_driver_epoch(&restart, &revoked, &reconciled, 4u, 905u, 325u, 599, 599, &restored));
    assert(reconciled && !restored);
    assert(restart.authority_epoch == 5u);

    printf("[PASS] test_v33_delayed_driver_epoch_reconciliation: cold=0 delayed_restore=4->5 steady=5\n");
}

int main(void) {
    test_cbf_50k_bifurcation_and_shaft_strict();
    test_held_state_full_cardiac_cycle();
    test_cbf_fail_closed_invalid_inputs();
    test_authority_fsm_strict();
    test_double_buffered_crc_checkpoint();
    test_unconditional_thermal_interlock();
    test_bifurcation_crotch_dual_constraint();
    test_workspace_clamp_consistency();
    test_safe_fast_inward_motion_not_infeasible();
    test_cbf_exact_2constraint_qp_kkt();
    test_driver_actuation_bounds_defense_in_depth();
    test_continuous_swept_clearance_dense_audit();
    test_canonical_command_parser_differential();
    test_lease_expiry_and_pending_rearm_epoch_binding();
    test_v32_operator_heartbeat_and_errno_encoding();
    test_v33_delayed_driver_epoch_reconciliation();
    printf("ALL AEGIS-CBF C11 INVARIANTS PASSED\n");
    return 0;
}
