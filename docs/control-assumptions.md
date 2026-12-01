# Mathematical Control Model and Safety Assumptions (AEGIS-CBF)

Every kinematic constant, geometric definition, and discrete-time CBF inequality below matches `include/aegis_protocol.h`, `include/cbf_math.h`, and `src/common/cbf_math.c`.

## 1. Anatomy and Probe Geometry Model

### Carotid Bifurcation (`aegis_bifurcation_t`)

Two pulsing 3D capsules represent the common carotid trunk and the upper external carotid branch:

- **Common trunk capsule**:
  - Segment endpoints: `A_trunk = (-18.0, 0.0, 0.0) mm`, `B_trunk = (18.0, 0.0, 0.0) mm`
  - Mean radius `R_0,trunk = 3.20 mm`, pulsatile amplitude `A_trunk = 0.30 mm` (`R_max,trunk = 3.50 mm`)
- **External carotid branch capsule**:
  - Segment endpoints: `A_branch = (-0.5, 0.0, 0.0) mm`, `B_branch = (16.5, 3.0, 0.0) mm`
  - Mean radius `R_0,branch = 2.35 mm`, pulsatile amplitude `A_branch = 0.22 mm` (`R_max,branch = 2.57 mm`)
- **Pulsatile radius and analytical rate**:
  - `R_i(phi) = R_0,i + 0.5 * A_i * (1 + sin(2 * pi * phi))`
  - `r_dot_i(phi) = A_i * pi * f * cos(2 * pi * phi)`, with `f = 1.15 Hz` (`phi = wrap(f * t)`).

### Rigid 28 mm Laser Probe Shaft (`aegis_probe_shaft_end`)

Rather than treating the surgical effector as an idealized 0D point, `aegis_bifurcation_probe_sdf()` models the probe as a rigid `28.0 mm` 3D line segment from `x_tip` to `x_end`:

```text
u_axis = (0.621303, 0.761598, 0.180378)   (unit direction from tip toward wrist)
x_end  = x_tip + 28.0 * u_axis
```

Exact 3D segment-to-segment distance (`seg_seg_closest`) evaluates clearance between `[x_tip, x_end]` and each capsule centerline `[A_i, B_i]`, yielding:

- `d_i(x, t) = ||p*_probe,i - q*_vessel,i||_2 - R_i(phi)`
- `d(x, t) = min(d_trunk, d_branch)` (`active_branch` = `0` for trunk, `1` for branch)
- Independent diagnostics `tip_clearance_mm` (pure tip distance) and `shaft_clearance_mm` (full `28.0 mm` segment distance).

## 2. Lipschitz-Continuous Nonsmooth Multi-Capsule TV-CBF

### Safe Set Definition

- Required keep-out shell: `d_min = 2.00 mm` (`AEGIS_MIN_SAFETY_MARGIN_MM`).
- Unconditional simulated actuator power interlock: `2.50 mm` (`AEGIS_LASER_INTERLOCK_MM`), forcing `applied_laser_mw = 0` unconditionally whenever current or swept `d(x, t) < 2.50 mm`, CBF projection is active, `h <= 0`, `infeasible_hold` triggers, or motion is inhibited (regardless of command velocity direction).
- Signed barrier value: `h(x, t) = d(x, t) - d_min`.
- Safe initial condition: boot park position `(-9.5, 8.2, 1.2) mm` guarantees `d(x_0, 0) > 4.5 mm` and `h(x_0, 0) >= +2.0 mm` even at peak systole.

### Closed-Form 2-Constraint Active-Set KKT QP Subroutine & Continuous-Time Lipschitz Swept Certificate

Because controller ticks run at `30 Hz` (`dt = 1/30 s`) over a moving systolic bifurcated vessel geometry (`min(d_trunk, d_branch)` is 1-Lipschitz spatially and piecewise nonsmooth along the bifurcation crotch), `aegis_cbf_project_bifurcation()` evaluates both capsules (`trunk` and `branch`) simultaneously:

```text
pulse_headroom_i = max(0, R_max,i - R_i(phi))
zoh_margin_i     = max_r_dot_i * dt + 0.020
h_ctrl,i         = (d_i(x, t) - d_min) - pulse_headroom_i - zoh_margin_i
psi_i(x, t, u)   = grad_i(d) . u - r_dot_i(t) + alpha * h_ctrl,i >= 0
```

With linear CBF class-K gain `alpha = 4.5 s^-1`:

1. **Closed-form 2-constraint active-set KKT QP subroutine (`solve_dual_cbf_qp`)**: Computes the minimum-L2-norm projection `argmin_u 0.5 ||u - u_des||^2` subject to `n_0 . u >= b_0` and `n_1 . u >= b_1` by checking the 0-active, single-active (2 candidate sets), and 2-active Gram-matrix KKT solution (`det = 1 - (n_0 . n_1)^2`) and picking the feasible KKT candidate minimizing `||u - u_des||^2`. Subsequent velocity clamping and swept refinement operate outside the convex QP step, so the combined controller is a safeguarded projection filter rather than a joint global constrained optimum across non-convex ZOH steps.
2. **Continuous-time 16-substep Lipschitz swept-clearance refinement & verification (`AEGIS_SWEEP_SUBSTEPS = 16`)**: Because the SDF `d(p, phi)` is 1-Lipschitz in position `p`, workspace box clamping `aegis_clamp_workspace_pos()` is 1-Lipschitz, and vessel radius velocity is bounded by `max_r_dot = max_amp * pi * f_cardiac <= 1.52 mm/s`, dividing each `dt` interval into `N = 16` equal sub-intervals `tau_k = (k + 0.5) / 16` bounds inter-sample variation strictly by `final_slack = (||u_safe|| + max_r_dot) * dt / (2 * 16)`. Conservatively rounding up under `||u_safe|| <= 25.001 mm/s` and `max_r_dot <= 1.52 mm/s`, this bound is `<= 0.0274 mm` at the nominal control interval `dt = 0.033 s` (`0.027350 mm` exact formula value) and scales up to `<= 0.0871 mm` at the maximum accepted actuation interval `dt = 0.105 s` (`0.087022 mm` exact formula value). Every candidate must pass `d(p_k, phi_k) - final_slack >= d_min_mm` across all 16 sub-intervals plus endpoint checks at `next_phase` and peak systole (`phase = 0.25`); any shortfall triggers outward normal refinement or fail-closed `infeasible_hold = true`, `u_safe = 0`, `applied_laser_mw = 0`.
3. **Independent Driver Actuation Bounds & Monotonic Plant Clock**: `drv_pci_stage` validates `aegis_validate_actuation_bounds(vel, dt)` independently at the final `DCMD_AEGIS_HW_ACTUATE` boundary using exact checks in `src/common/authority_fsm.c`: `||v|| <= 25.001 mm/s` (`AEGIS_MAX_TIP_SPEED_MM_S + 1e-3` floating-point guard), `0 < dt <= 0.105 s` (`AEGIS_MAX_ACTUATE_DT_S`), and `||v|| * dt <= 2.650001 mm` (`AEGIS_MAX_STEP_DISP_MM + 1e-6`), rejecting excessive finite vectors with `EINVAL` and holding `0 mW`. Both `safety_arbiter` and `aegis_target_host` derive `cardiac_phase` from a single monotonic `CLOCK_MONOTONIC` plant origin and revoke authority (`DEADLINE_MISS`, `dt = 0.0`) on overruns `> 100 ms` without slowing modeled vessel timing. Under `tests/unit/test_invariants.c`, 64-substep dense trajectory audits track motion and stationary-hold probes separately across 1,000 active steps (`64,000` motion probes) plus 100 stationary hold steps (`6,400` hold probes across > 3 cardiac cycles; `total_probes=70400`, `min_d = 2.0323 mm`, `breaches = 0`).

## 3. Normal-Preserving Saturation and Fail-Closed Infeasibility

Under `|u| <= v_max` (`v_max = 25.00 mm/s`, `AEGIS_MAX_TIP_SPEED_MM_S`), uniformly scaling `u_safe` by `v_max / ||u_safe||` would shrink the outward normal escape component `u_perp` whenever tangential speed is high. `cbf_math.c` avoids that flaw:

1. Decompose `u_safe` into wall-normal `u_perp = grad(h) . u_safe` and tangential `u_tan = u_safe - u_perp * grad(h)`.
2. Verify feasibility: if `|u_perp| > v_max` or `(psi < 0 && r_dot - alpha * h_ctrl > v_max)`, enter fail-closed hold (`infeasible_hold = true`, `u_safe = 0`, `applied_laser_mw = 0`).
3. Otherwise preserve `u_perp` verbatim and clamp only `u_tan` to `sqrt(v_max^2 - u_perp^2)`.

Non-finite inputs (`NaN`/`Inf`), non-positive step times (`dt <= 0` or `dt > 0.25 s`), or centerline overlap singularities (`d <= -base_radius`) fail closed immediately with `u_safe = 0`, `infeasible_hold = true`, and `applied_laser_mw = 0`.

## 4. Plant Modeling Assumptions and Breach Accounting

- **Strict `0.00 mm` Breach Threshold**: Both `safety_arbiter` and `tests/unit/test_invariants.c` increment `boundary_breaches_count` whenever `h(x, t) < 0.0` (`d(x, t) < 2.00 mm`), with zero hidden tolerance offsets and across all states (including held/inhibited ticks during systole).
- **Kinematic, Geometric & Hold-Safe Boundaries**: Tip evolution follows 1st-order Euler integration `x_{k+1} = x_k + u_safe * dt`. The instrument shaft is modeled as a fixed-orientation 28.0 mm zero-radius line segment (arbitrary 6-DOF rotation and finite shaft thickness are outside this model). Under stationary fault hold (`u = 0`), safety relies on sufficient pre-fault diastolic/systolic headroom so radial vessel expansion during `R_max - R_min` stays outside `d_min = 2.00 mm`. Second-order motor dynamics, viscoelastic tissue deflection, and physical dead-man switch hardware (emulated here via the server-side `rearm_begin -> rearm` 750 ms `CLOCK_MONOTONIC` command handshake) are documented simulation boundaries.

## 5. C11 Invariant Suite Evidence (`make host-test`)

Verified under `-std=c11 -O2 -Wall -Wextra -Werror -pedantic` (all 12 suites):

```text
[PASS] test_cbf_50k_bifurcation_and_shaft_strict: steps=50000 projections=47148 interlocks=47281 min_h=+0.1636mm breaches=0
[PASS] test_held_state_full_cardiac_cycle: init_d=4.787mm min_hold_d=2.199mm (strict>=2.000mm)
[PASS] test_cbf_fail_closed_invalid_inputs: NaN + singularity + negative radius all held at 0 mW
[PASS] test_authority_fsm_strict: epoch=4 stale_rejected=3 expiries=1
[PASS] test_double_buffered_crc_checkpoint: corrupted slot 1 fell back cleanly to valid slot 0 (gen=1 steps=42)
[PASS] test_unconditional_thermal_interlock: near_latched=108 far_enabled=88 (all directions enforced)
[PASS] test_bifurcation_crotch_dual_constraint: steps=15000 min_mid=2.1292mm min_end=2.0532mm breaches=0
[PASS] test_workspace_clamp_consistency: x_min=-18.0 y_max=15.0 edge_d=2.357mm
[PASS] test_safe_fast_inward_motion_not_infeasible: safe_speed=25.000mm/s laser=850mW
[PASS] test_cbf_exact_2constraint_qp_kkt: nd0=2.2930mm nd1=2.0962mm ndb=2.0962mm l2_proj=13.4671mm/s
[PASS] test_driver_actuation_bounds_defense_in_depth: rejected excessive speed/disp/NaN/dt
[PASS] test_continuous_swept_clearance_dense_audit: total_probes=70400 motion_probes=64000 hold_probes=6400 min_d=2.0323mm breaches=0
ALL AEGIS-CBF C11 INVARIANTS PASSED
```
