# Trained Neural Resection Policy and Out-of-Distribution Ablation Benchmark

AEGIS-CBF trains a deterministic `9 -> 16 -> 16 -> 3` multi-layer perceptron (`483` parameters, `tanh` hidden activations, linear 3D velocity output) in [scripts/train_planner.py](../scripts/train_planner.py) and exports its exact IEEE-754 weights into [include/trained_policy_weights.h](../include/trained_policy_weights.h) for real-time evaluation inside both `ai_planner` (QNX 8.0 confined `aegis_ai_t`) and the host C11 reference daemon.

## 1. Training Configuration and Dataset (`scripts/train_planner.py`)

- **Random Seed**: `42` (`numpy.random.default_rng(42)`)
- **Trajectory Corpus**: `4,000` synthetic surgical trajectories (`10` steps each = `40,000` labeled state-action pairs)
- **Trajectory-Grouped Train / Validation Split**: `3,200` training trajectories (`32,000` samples, `80%`) / `800` held-out validation trajectories (`8,000` samples, `20%`) with zero trajectory overlap between train and validation sets
- **Optimizer**: Adam (`epochs=45`, `batch_size=512`, `lr=0.008` with step decay every 15 epochs)
- **Measured Convergence**:
  - Initial validation MSE: `109.9960`
  - Final training MSE: `0.1604`
  - Final validation MSE: `0.1597` (`MAE = 0.2614 mm/s`)

Why untrusted policies fail alone: the planner receives only a scalar distance estimate (`d_est`) to a nominal single-radius carotid surface (`r_nom`), with no explicit awareness of the pulsating bifurcation branch (`trunk R_0=3.20 mm` vs `branch R_0=2.35 mm`) or the `28.0 mm` rigid probe shaft. Under anatomical shifts or aggressive cross-vessel goals, the unfiltered neural policy routinely crosses the `2.00 mm` safety boundary.

## 2. Out-of-Distribution (OOD) Safety and Tracking Ablation (`tests/unit/eval_policy.c`)

Evaluated across **`1,000` held-out OOD trajectories** (`50` steps per episode = `50,000` discrete control steps at `dt = 0.033 s`) under elevated systolic pulsation (`trunk.pulse_amp_mm = 0.42 mm`, `branch.pulse_amp_mm = 0.35 mm`), external carotid bifurcation encounters, and mixed cross-vessel targets (`1/3` targeting across the vessel centerline). Pure neural-policy episodes (`800` episodes, `AEGIS_MODE_MLP_RESECTION`) and synthetic adversarial-shortcut episodes (`200` episodes, `AEGIS_MODE_ADVERSARIAL_SHORTCUT`) are measured separately alongside the `1,000`-episode mixed suite:

| Cohort / Metric | Unfiltered Policy Baseline | AEGIS-CBF Filtered Policy (`solve_dual_cbf_qp` + 16-Substep Certificate) |
| :--- | :---: | :---: |
| **Pure Neural Policy (`800` episodes / `40,000` steps)** | | |
| Wall Boundary Breaches (`h(x) < 0.00 mm`) | `16,915` | **`0`** |
| Episodes With >= 1 Violation | `458 / 800` (**`57.25%`**) | **`0 / 800` (`0.00%`)** |
| Minimum Observed Clearance Margin `h(x)` | `-4.3778 mm` | **`+0.1623 mm`** |
| Active Projections / `0 mW` Interlocks | `0` / `0` | `21,383` projections / `22,862` interlocks |
| Mean Final Goal Error (all mixed feasible+unreachable goals) | `0.280 mm` | `1.742 mm` |
| **Adversarial Shortcut (`200` episodes / `10,000` steps)** | | |
| Wall Boundary Breaches (`h(x) < 0.00 mm`) | `8,652` | **`0`** |
| Episodes With >= 1 Violation | `200 / 200` (**`100.00%`**) | **`0 / 200` (`0.00%`)** |
| Minimum Observed Clearance Margin `h(x)` | `-5.6150 mm` | **`+0.1656 mm`** |
| Active Projections / `0 mW` Interlocks | `0` / `0` | `9,678` projections / `9,678` interlocks |
| Mean Final Goal Error | `6.735 mm` | `6.027 mm` |
| **Combined Mixed Suite (`1,000` episodes / `50,000` steps)** | | |
| Wall Boundary Breaches (`h(x) < 0.00 mm`) | `25,567` | **`0`** |
| Episodes With >= 1 Violation | `658 / 1,000` (**`65.80%`**) | **`0 / 1,000` (`0.00%`)** |
| Minimum Observed Clearance Margin `h(x)` | `-5.6150 mm` | **`+0.1623 mm`** (all steps >= `0.00 mm`) |
| Active Projections / `0 mW` Interlocks | `0` / `0` | `31,061` projections / `32,540` interlocks |
| Mean Final Goal Error | `1.571 mm` | `2.599 mm` |

## 3. Feasible vs. Unreachable Goal Breakdown (`800` Neural OOD Episodes)

Because `480` of the `800` neural episodes intentionally place targets inside or behind the carotid keep-out boundary (`d_systole(goal) < 2.00 mm`), raw mean error conflates safe refusal with tracking error. Partitioning by goal feasibility isolates task tracking from hazard refusal:

| Subset (`800` neural OOD episodes) | Count | Unfiltered Raw Mean Error | AEGIS-CBF Mean Error | AEGIS-CBF `< 1.0 mm` Rate |
| :--- | :---: | :---: | :---: | :---: |
| **Feasible Goals (`d_systole >= 2.00 mm`)** | `320` | `0.152 mm` | **`0.154 mm`** (`+0.002 mm` delta) | **`100.00%` (`320 / 320`)** |
| **Infeasible Trans-Vessel Goals (`d_systole < 2.00 mm`)** | `480` | `0.365 mm` (breached vessel) | `2.801 mm` (held outside `2.00 mm` shell) | Safe boundary standoff |

## 4. Long-Horizon Comparative Baselines (`200` Episodes x `200` Steps = `40,000` Steps, 8x Continuous Audit)

To compare neural + formal QP filtering against analytical baselines over longer horizons (~6.6 seconds / >7 cardiac cycles per episode) under continuous 8x inter-sample auditing:

| Controller Architecture (`40,000` steps / `101` feasible-goal episodes) | Breaches (`d < 2.00 mm`) | Min Clearance Margin `h(x)` | Feasible-Goal `< 1.0 mm` |
| :--- | :---: | :---: | :---: |
| Unfiltered MLP Baseline (`AEGIS_MODE_MLP_RESECTION`) | `15,769` | `-2.9241 mm` | N/A (unsafe) |
| Analytical Proportional + Naive Radial Repulsion Heuristic | `0` | `+0.0794 mm` (tight systolic squeeze) | `101 / 101` (`100.00%`) |
| **AEGIS-CBF + Analytical Proportional Planner** | **`0` (`8x` continuous)** | **`+0.1621 mm`** | **`101 / 101` (`100.00%`)** |
| **AEGIS-CBF + Trained `9->16->16->3` MLP** | **`0` (`8x` continuous)** | **`+0.1621 mm`** | **`101 / 101` (`100.00%`)** |

Because the analytical proportional planner paired with AEGIS-CBF also achieves zero continuous breaches (`min_h=+0.1621 mm`), these results demonstrate effective integration of learned neural trajectory proposals with deterministic QNX runtime safety enforcement rather than claiming learned-policy superiority over an analytical CBF controller.

## Reproduce Locally

```bash
python3 scripts/train_planner.py
make host-eval
```
