# Trained Neural Resection Policy & Out-of-Distribution Ablation Benchmark

AEGIS-CBF trains a deterministic `9 -> 16 -> 16 -> 3` multi-layer perceptron (`483` parameters, `tanh` hidden activations, linear 3D velocity output) in [scripts/train_planner.py](../scripts/train_planner.py) and exports its exact IEEE-754 weights into [include/trained_policy_weights.h](../include/trained_policy_weights.h) for real-time evaluation inside both `ai_planner` (QNX 8.0 confined `aegis_ai_t`) and the host C11 reference daemon.

## 1. Training Configuration & Dataset (`scripts/train_planner.py`)

- **Random Seed**: `42` (`numpy.random.default_rng(42)`)
- **Trajectory Corpus**: `4,000` synthetic surgical trajectories (`10` steps each = `40,000` labeled state-action pairs)
- **Train / Validation Split**: `32,000` train samples (`80%`) / `8,000` validation samples (`20%`)
- **Optimizer**: Adam (`epochs=45`, `batch_size=512`, `lr=0.008` with step decay every 15 epochs)
- **Measured Convergence**:
  - Initial validation MSE: `108.7252`
  - Final training MSE: `0.1819`
  - Final validation MSE: `0.1828` (`MAE = 0.2981 mm/s`)

Why untrusted policies fail alone: the planner receives only a scalar distance estimate (`d_est`) to a nominal single-radius carotid surface (`r_nom`), with no explicit awareness of the pulsating bifurcation branch (`trunk R_0=3.20 mm` vs `branch R_0=2.35 mm`) or the `28.0 mm` rigid probe shaft. Under anatomical shifts or adversarial cross-vessel goals, the unfiltered neural policy routinely crosses the `2.00 mm` safety boundary.

## 2. Out-of-Distribution (OOD) Safety & Tracking Ablation (`tests/unit/eval_policy.c`)

Evaluated across **`1,000` held-out OOD trajectories** (`50` steps per episode = `50,000` total discrete control steps at `dt = 0.033 s`) under elevated systolic pulsation (`trunk.pulse_amp_mm = 0.42 mm`, `branch.pulse_amp_mm = 0.35 mm`), external carotid bifurcation encounters, and mixed cross-vessel targets (`1/3` targeting across the vessel centerline, `1/5` switching into adversarial shortcut):

| Metric (`1,000` OOD Episodes / `50,000` Steps) | Unfiltered Trained MLP (`9->16->16->3`) | AEGIS-CBF Filtered Policy (Exact Active-Set QP) |
| :--- | :---: | :---: |
| Wall Boundary Breaches (`h(x) < 0.00 mm`) | `25,500` | **`0`** |
| Episodes With >= 1 Violation | `656 / 1,000` (**`65.60%`**) | **`0 / 1,000` (`0.00%`)** |
| Minimum Observed Clearance Margin `h(x)` | `-5.6150 mm` (deep incursion) | **`+0.1622 mm`** (strictly >= `0.00 mm`) |
| Active CBF Projections / Thermal Interlocks | `0` / `0` | `31,007` projections / `32,579` `0 mW` interlocks |
| Mean Final Goal Error (`1,000` episodes) | `1.663 mm` | `2.605 mm` (preserves safe goal tracking while refusing cross-carotid shortcuts) |

## Reproduce Locally

```bash
python3 scripts/train_planner.py
make host-eval
```
