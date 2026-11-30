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

| Cohort / Metric | Unfiltered Policy Baseline | AEGIS-CBF Filtered Policy (`solve_dual_cbf_qp` + ZOH Refinement) |
| :--- | :---: | :---: |
| **Pure Neural Policy (`800` episodes / `40,000` steps)** | | |
| Wall Boundary Breaches (`h(x) < 0.00 mm`) | `16,915` | **`0`** |
| Episodes With >= 1 Violation | `458 / 800` (**`57.25%`**) | **`0 / 800` (`0.00%`)** |
| Minimum Observed Clearance Margin `h(x)` | `-4.3778 mm` | **`+0.1622 mm`** |
| Active Projections / `0 mW` Interlocks | `0` / `0` | `21,383` projections / `22,863` interlocks |
| Mean Final Goal Error | `0.280 mm` | `1.742 mm` |
| **Adversarial Shortcut (`200` episodes / `10,000` steps)** | | |
| Wall Boundary Breaches (`h(x) < 0.00 mm`) | `8,652` | **`0`** |
| Episodes With >= 1 Violation | `200 / 200` (**`100.00%`**) | **`0 / 200` (`0.00%`)** |
| Minimum Observed Clearance Margin `h(x)` | `-5.6150 mm` | **`+0.1656 mm`** |
| Active Projections / `0 mW` Interlocks | `0` / `0` | `9,678` projections / `9,678` interlocks |
| Mean Final Goal Error | `6.735 mm` | `6.027 mm` |
| **Combined Mixed Suite (`1,000` episodes / `50,000` steps)** | | |
| Wall Boundary Breaches (`h(x) < 0.00 mm`) | `25,567` | **`0`** |
| Episodes With >= 1 Violation | `658 / 1,000` (**`65.80%`**) | **`0 / 1,000` (`0.00%`)** |
| Minimum Observed Clearance Margin `h(x)` | `-5.6150 mm` | **`+0.1622 mm`** (all steps >= `0.00 mm`) |
| Active Projections / `0 mW` Interlocks | `0` / `0` | `31,061` projections / `32,541` interlocks |
| Mean Final Goal Error | `1.571 mm` | `2.599 mm` |

## Reproduce Locally

```bash
python3 scripts/train_planner.py
make host-eval
```
