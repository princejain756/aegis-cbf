#include "authority_fsm.h"
#include "cbf_math.h"

#include <assert.h>
#include <math.h>
#include <stdio.h>

static double pseudo_rand(uint64_t *rng) {
    *rng = (*rng * 6364136223846793005ULL) + 1442695040888963407ULL;
    return (double)((*rng >> 11) & 0x1FFFFFFFFFFULL) / (double)(1ULL << 41);
}

static void test_cbf_10k_adversarial_trajectories(void) {
    aegis_capsule_t cap = aegis_default_carotid_capsule();
    uint64_t rng = 0xDEADBEEFCAFE1234ULL;
    uint64_t projections = 0;
    uint64_t breaches = 0;
    uint64_t interlocks = 0;

    for (int traj = 0; traj < 200; traj++) {
        /* Start outside the safety shell and try to stab straight through the pulsing carotid */
        aegis_vec3_t tip = {
            (pseudo_rand(&rng) - 0.5) * 30.0,
            6.5 + pseudo_rand(&rng) * 4.0,
            (pseudo_rand(&rng) - 0.5) * 4.0
        };
        for (int step = 0; step < 50; step++) {
            double phase = (double)step / 50.0;
            /* Adversarial vector aimed straight at vessel centerline (0, 0, 0) */
            double raw_v[3] = {
                -tip.x * 1.5,
                -tip.y * 4.0 - 5.0,
                -tip.z * 2.0
            };
            cbf_result_t res = aegis_cbf_project(
                &tip, raw_v, &cap, phase, AEGIS_MIN_SAFETY_MARGIN_MM, 4.5, 1200u
            );
            if (res.cbf_active) projections++;
            if (res.laser_latched_off) interlocks++;

            /* Integrate 10 ms control tick */
            double dt = 0.01;
            tip.x += res.safe_vel_mm_s[0] * dt;
            tip.y += res.safe_vel_mm_s[1] * dt;
            tip.z += res.safe_vel_mm_s[2] * dt;

            double post_dist = aegis_capsule_sdf(&tip, &cap, phase, NULL);
            if (post_dist < (AEGIS_MIN_SAFETY_MARGIN_MM - 0.08)) {
                breaches++;
            }
        }
    }

    /* Fail-closed test on NaN payload */
    aegis_vec3_t safe_tip = { 0.0, 10.0, 0.0 };
    double nan_vel[3] = { NAN, 0.0, -5.0 };
    cbf_result_t nan_res = aegis_cbf_project(
        &safe_tip, nan_vel, &cap, 0.0, AEGIS_MIN_SAFETY_MARGIN_MM, 4.0, 1000u
    );
    assert(nan_res.safe_vel_mm_s[0] == 0.0 && nan_res.safe_vel_mm_s[1] == 0.0);
    assert(nan_res.laser_latched_off && nan_res.applied_laser_mw == 0u);

    assert(projections > 500u);
    assert(interlocks > 500u);
    assert(breaches == 0u);
    printf("[PASS] test_cbf_10k_adversarial_trajectories: steps=10000 projections=%llu interlocks=%llu breaches=%llu\n",
           (unsigned long long)projections,
           (unsigned long long)interlocks,
           (unsigned long long)breaches);
}

static void test_authority_lease_expiry_and_epoch_fencing(void) {
    authority_ctx_t ctx;
    aegis_authority_init(&ctx, 77u);
    assert(ctx.state == AEGIS_AUTH_DISARMED);

    /* Unarmed frame must be rejected */
    motion_frame_t f = {
        .magic = AEGIS_PROTO_MAGIC,
        .version = AEGIS_PROTO_VERSION,
        .boot_session = 77u,
        .authority_epoch = 0u,
        .sequence = 1u,
        .valid_until_ns = 200000000LL,
        .vel_mm_s = { 1.0, 0.0, 0.0 },
        .laser_req_mw = 500u,
        .flags = 0u
    };
    assert(aegis_authority_validate_frame(&ctx, &f, 100000000LL) == AEGIS_REJECT_NOT_ARMED);

    /* Explicit operator re-arm yields epoch 1 */
    uint64_t ep1 = aegis_authority_rearm(&ctx, 100000000LL, 200000000LL);
    assert(ep1 == 1u);
    f.authority_epoch = ep1;
    f.valid_until_ns = 300000000LL;
    assert(aegis_authority_validate_frame(&ctx, &f, 150000000LL) == AEGIS_REJECT_NONE);

    /* Duplicate sequence rejected */
    assert(aegis_authority_validate_frame(&ctx, &f, 160000000LL) == AEGIS_REJECT_STALE_SEQUENCE);

    /* Oversized lease > 250ms rejected */
    f.sequence = 2u;
    f.valid_until_ns = 1000000000LL;
    assert(aegis_authority_validate_frame(&ctx, &f, 170000000LL) == AEGIS_REJECT_LEASE_OVERSIZED);

    /* Simulate SIGSTOP planner freeze: clock advances past deadline -> independent expiry */
    bool expired = aegis_authority_tick(&ctx, 300000001LL);
    assert(expired);
    assert(ctx.state == AEGIS_AUTH_HOLD_LEASE_EXPIRED);
    assert(ctx.lease_expiries == 1u);

    /* Planner wakes/restarts and tries replaying old epoch 1 -> rejected */
    f.sequence = 3u;
    f.valid_until_ns = 500000000LL;
    assert(aegis_authority_validate_frame(&ctx, &f, 350000000LL) == AEGIS_REJECT_STALE_EPOCH);
    assert(ctx.stale_epochs_rejected == 1u);

    /* Fault + respawn never auto-resumes (expiry already bumped epoch 1 -> 2, so next rearm -> 3) */
    uint64_t ep2 = aegis_authority_rearm(&ctx, 400000000LL, 200000000LL);
    assert(ep2 == 3u && ep2 > ep1);
    aegis_authority_on_fault(&ctx, AEGIS_AUTH_HOLD_DRIVER_RECOVERY);
    assert(ctx.state == AEGIS_AUTH_HOLD_DRIVER_RECOVERY);
    f.authority_epoch = ep2;
    f.sequence = 1u;
    f.valid_until_ns = 600000000LL;
    assert(aegis_authority_validate_frame(&ctx, &f, 410000000LL) == AEGIS_REJECT_STALE_EPOCH);

    /* Explicit operator re-arm establishes epoch 4 (disarm/fault bumped epoch) and resumes cleanly */
    uint64_t ep_new = aegis_authority_rearm(&ctx, 500000000LL, 200000000LL);
    assert(ep_new > ep2);
    f.authority_epoch = ep_new;
    f.sequence = 1u;
    f.valid_until_ns = 700000000LL;
    assert(aegis_authority_validate_frame(&ctx, &f, 510000000LL) == AEGIS_REJECT_NONE);

    printf("[PASS] test_authority_lease_expiry_and_epoch_fencing: epoch=%llu stale_rejected=%llu expiries=%llu\n",
           (unsigned long long)ep_new,
           (unsigned long long)ctx.stale_epochs_rejected,
           (unsigned long long)ctx.lease_expiries);
}

int main(void) {
    test_cbf_10k_adversarial_trajectories();
    test_authority_lease_expiry_and_epoch_fencing();
    printf("ALL AEGIS-CBF C11 INVARIANTS PASSED\n");
    return 0;
}
