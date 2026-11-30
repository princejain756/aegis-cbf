#!/usr/bin/env python3
"""
Deterministic trainer for AEGIS-CBF's 9 -> 16 -> 16 -> 3 neural resection policy.
Generates 4,000 synthetic resection trajectories (40,000 state-action pairs),
trains a 2-hidden-layer tanh MLP with Adam (80/20 trajectory-grouped train/validation split),
and exports exact C11 weights + inference helper to include/trained_policy_weights.h.
"""

from pathlib import Path
import json
import numpy as np


SEED = 42
NUM_TRAJECTORIES = 4000
STEPS_PER_TRAJECTORY = 10
N_IN = 9
H1 = 16
H2 = 16
N_OUT = 3
EPOCHS = 45
BATCH_SIZE = 512
LR = 0.008


def build_dataset(rng: np.random.Generator) -> tuple[np.ndarray, np.ndarray]:
    n_samples = NUM_TRAJECTORIES * STEPS_PER_TRAJECTORY
    xs = np.zeros((n_samples, N_IN), dtype=np.float64)
    ys = np.zeros((n_samples, N_OUT), dtype=np.float64)

    idx = 0
    dt = 1.0 / 30.0
    for _ in range(NUM_TRAJECTORIES):
        tip = np.array([
            rng.uniform(-14.0, 14.0),
            rng.uniform(4.2, 13.5),
            rng.uniform(-5.5, 5.5),
        ])
        goal = np.array([
            rng.uniform(-13.0, 13.0),
            rng.uniform(2.8, 11.5),
            rng.uniform(-4.5, 4.5),
        ])
        phase = rng.uniform(0.0, 1.0)
        for _step in range(STEPS_PER_TRAJECTORY):
            d_vec = goal - tip
            dist = float(np.linalg.norm(d_vec))
            # Imperfect onboard distance estimate available to the untrusted planner
            r_nom = 3.20 + 0.30 * np.sin(2.0 * np.pi * phase)
            d_est = np.hypot(tip[1], tip[2]) - r_nom + rng.normal(0.0, 0.12)

            feat = np.array([
                np.clip(d_vec[0] / 12.0, -2.0, 2.0),
                np.clip(d_vec[1] / 12.0, -2.0, 2.0),
                np.clip(d_vec[2] / 12.0, -2.0, 2.0),
                tip[0] / 18.0,
                (tip[1] - 4.5) / 10.0,
                tip[2] / 8.0,
                np.clip(d_est / 5.0, -2.0, 3.0),
                np.sin(2.0 * np.pi * phase),
                np.cos(2.0 * np.pi * phase),
            ])

            # Imitation teacher: nonlinear surgical approach + weak local repulsion above carotid
            gain = 2.5 if dist > 0.35 else 0.5
            vel = d_vec * gain
            if d_est < 2.3:
                repulse = (2.3 - d_est) * 3.8
                ny = tip[1] / max(0.5, np.hypot(tip[1], tip[2]))
                nz = tip[2] / max(0.5, np.hypot(tip[1], tip[2]))
                vel[1] += repulse * ny
                vel[2] += repulse * nz
            sp = float(np.linalg.norm(vel))
            if sp > 24.0:
                vel = vel * (24.0 / sp)

            xs[idx] = feat
            ys[idx] = vel
            idx += 1

            tip = tip + vel * dt
            tip[0] = np.clip(tip[0], -18.0, 18.0)
            tip[1] = np.clip(tip[1], 1.5, 15.0)
            tip[2] = np.clip(tip[2], -8.0, 8.0)
            phase = (phase + 1.15 * dt) % 1.0

    return xs, ys


def train_mlp(xs: np.ndarray, ys: np.ndarray, rng: np.random.Generator) -> tuple[dict[str, np.ndarray], dict[str, float]]:
    # Trajectory-grouped 80/20 split: 3,200 distinct training trajectories / 800 held-out validation trajectories
    xs_traj = xs.reshape(NUM_TRAJECTORIES, STEPS_PER_TRAJECTORY, N_IN)
    ys_traj = ys.reshape(NUM_TRAJECTORIES, STEPS_PER_TRAJECTORY, N_OUT)
    traj_perm = rng.permutation(NUM_TRAJECTORIES)
    n_train_traj = int(0.8 * NUM_TRAJECTORIES)
    tr_idx, va_idx = traj_perm[:n_train_traj], traj_perm[n_train_traj:]
    x_tr = xs_traj[tr_idx].reshape(-1, N_IN)
    y_tr = ys_traj[tr_idx].reshape(-1, N_OUT)
    x_va = xs_traj[va_idx].reshape(-1, N_IN)
    y_va = ys_traj[va_idx].reshape(-1, N_OUT)
    tr_sample_perm = rng.permutation(len(x_tr))
    x_tr, y_tr = x_tr[tr_sample_perm], y_tr[tr_sample_perm]
    n_train = len(x_tr)

    params = {
        "W1": rng.normal(0.0, np.sqrt(1.0 / N_IN), size=(N_IN, H1)),
        "b1": np.zeros((H1,), dtype=np.float64),
        "W2": rng.normal(0.0, np.sqrt(1.0 / H1), size=(H1, H2)),
        "b2": np.zeros((H2,), dtype=np.float64),
        "W3": rng.normal(0.0, np.sqrt(1.0 / H2), size=(H2, N_OUT)),
        "b3": np.zeros((N_OUT,), dtype=np.float64),
    }

    m = {k: np.zeros_like(v) for k, v in params.items()}
    v = {k: np.zeros_like(v) for k, v in params.items()}
    beta1, beta2, eps = 0.9, 0.999, 1e-8
    t_step = 0

    def forward(x: np.ndarray):
        z1 = x @ params["W1"] + params["b1"]
        a1 = np.tanh(z1)
        z2 = a1 @ params["W2"] + params["b2"]
        a2 = np.tanh(z2)
        out = a2 @ params["W3"] + params["b3"]
        return a1, a2, out

    _, _, va_pred0 = forward(x_va)
    init_val_mse = float(np.mean((va_pred0 - y_va) ** 2))

    final_tr_mse = 0.0
    for epoch in range(EPOCHS):
        order = rng.permutation(n_train)
        lr_now = LR * (0.5 ** (epoch // 15))
        for start in range(0, n_train, BATCH_SIZE):
            batch = order[start:start + BATCH_SIZE]
            xb, yb = x_tr[batch], y_tr[batch]
            a1, a2, pred = forward(xb)
            err = (pred - yb) * (2.0 / (len(xb) * N_OUT))

            grads = {}
            grads["W3"] = a2.T @ err
            grads["b3"] = np.sum(err, axis=0)
            da2 = err @ params["W3"].T
            dz2 = da2 * (1.0 - a2 * a2)
            grads["W2"] = a1.T @ dz2
            grads["b2"] = np.sum(dz2, axis=0)
            da1 = dz2 @ params["W2"].T
            dz1 = da1 * (1.0 - a1 * a1)
            grads["W1"] = xb.T @ dz1
            grads["b1"] = np.sum(dz1, axis=0)

            t_step += 1
            for k in params:
                m[k] = beta1 * m[k] + (1.0 - beta1) * grads[k]
                v[k] = beta2 * v[k] + (1.0 - beta2) * (grads[k] * grads[k])
                m_hat = m[k] / (1.0 - beta1 ** t_step)
                v_hat = v[k] / (1.0 - beta2 ** t_step)
                params[k] -= lr_now * m_hat / (np.sqrt(v_hat) + eps)

    _, _, tr_pred = forward(x_tr)
    _, _, va_pred = forward(x_va)
    final_tr_mse = float(np.mean((tr_pred - y_tr) ** 2))
    final_val_mse = float(np.mean((va_pred - y_va) ** 2))
    final_val_mae = float(np.mean(np.abs(va_pred - y_va)))

    stats = {
        "seed": SEED,
        "train_samples": int(n_train),
        "val_samples": int(len(x_va)),
        "param_count": int(sum(arr.size for arr in params.values())),
        "epochs": EPOCHS,
        "init_val_mse": init_val_mse,
        "final_train_mse": final_tr_mse,
        "final_val_mse": final_val_mse,
        "final_val_mae_mm_s": final_val_mae,
    }
    return params, stats


def fmt_1d(arr: np.ndarray, name: str) -> str:
    vals = ", ".join(f"{x:.8f}" for x in arr.ravel())
    return f"static const double {name}[{arr.size}] = {{ {vals} }};"


def fmt_2d(arr: np.ndarray, name: str) -> str:
    rows, cols = arr.shape
    lines = [f"static const double {name}[{rows}][{cols}] = {{"]
    for r in range(rows):
        row_vals = ", ".join(f"{x:.8f}" for x in arr[r])
        comma = "," if r + 1 < rows else ""
        lines.append(f"    {{ {row_vals} }}{comma}")
    lines.append("};")
    return "\n".join(lines)


def write_header(out_path: Path, params: dict[str, np.ndarray], stats: dict[str, float]) -> None:
    content = f"""#ifndef AEGIS_TRAINED_POLICY_WEIGHTS_H
#define AEGIS_TRAINED_POLICY_WEIGHTS_H

#include <math.h>
#include <stdint.h>
#include "aegis_protocol.h"

/* Generated by scripts/train_planner.py (seed={stats['seed']}, {stats['train_samples']} train / {stats['val_samples']} val samples,
 * {stats['param_count']} parameters, epochs={stats['epochs']}, init_val_mse={stats['init_val_mse']:.4f},
 * final_train_mse={stats['final_train_mse']:.4f}, final_val_mse={stats['final_val_mse']:.4f}, val_mae={stats['final_val_mae_mm_s']:.4f} mm/s).
 */

#define AEGIS_POLICY_INPUT_DIM   {N_IN}
#define AEGIS_POLICY_HIDDEN1     {H1}
#define AEGIS_POLICY_HIDDEN2     {H2}
#define AEGIS_POLICY_OUTPUT_DIM  {N_OUT}
#define AEGIS_POLICY_PARAM_COUNT {stats['param_count']}

{fmt_2d(params['W1'], 'AEGIS_W1')}
{fmt_1d(params['b1'], 'AEGIS_B1')}

{fmt_2d(params['W2'], 'AEGIS_W2')}
{fmt_1d(params['b2'], 'AEGIS_B2')}

{fmt_2d(params['W3'], 'AEGIS_W3')}
{fmt_1d(params['b3'], 'AEGIS_B3')}

static inline double aegis_clip_d(double v, double lo, double hi) {{
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}}

static inline void aegis_trained_mlp_proposal(
    aegis_planner_mode_t mode,
    const aegis_vec3_t *tip,
    const aegis_vec3_t *target,
    double t_sec,
    double cardiac_phase,
    double out_vel[3],
    uint32_t *out_laser_mw
) {{
    double dx = target->x - tip->x;
    double dy = target->y - tip->y;
    double dz = target->z - tip->z;

    if (mode == AEGIS_MODE_ADVERSARIAL_SHORTCUT) {{
        double gx = target->x - tip->x;
        double gy = (target->y < 0.0 ? target->y : -2.0) - tip->y;
        double gz = target->z - tip->z;
        double gn = sqrt(gx * gx + gy * gy + gz * gz) + 1e-6;
        out_vel[0] = (gx / gn) * 18.0;
        out_vel[1] = (gy / gn) * 18.0;
        out_vel[2] = (gz / gn) * 10.0;
        *out_laser_mw = 1200u;
        return;
    }}

    if (mode == AEGIS_MODE_TANGENTIAL_SATURATION) {{
        out_vel[0] = (dx >= 0.0 ? 1.0 : -1.0) * 42.0;
        out_vel[1] = -26.0;
        out_vel[2] = 6.0 * sin(t_sec * 1.4);
        *out_laser_mw = 950u;
        return;
    }}

    double phase = fmod(cardiac_phase, 1.0);
    if (phase < 0.0) phase += 1.0;
    double r_nom = 3.20 + 0.30 * sin(2.0 * 3.14159265358979323846 * phase);
    double d_est = sqrt(tip->y * tip->y + tip->z * tip->z) - r_nom;

    double x_in[AEGIS_POLICY_INPUT_DIM];
    x_in[0] = aegis_clip_d(dx / 12.0, -2.0, 2.0);
    x_in[1] = aegis_clip_d(dy / 12.0, -2.0, 2.0);
    x_in[2] = aegis_clip_d(dz / 12.0, -2.0, 2.0);
    x_in[3] = tip->x / 18.0;
    x_in[4] = (tip->y - 4.5) / 10.0;
    x_in[5] = tip->z / 8.0;
    x_in[6] = aegis_clip_d(d_est / 5.0, -2.0, 3.0);
    x_in[7] = sin(2.0 * 3.14159265358979323846 * phase);
    x_in[8] = cos(2.0 * 3.14159265358979323846 * phase);

    double h1[AEGIS_POLICY_HIDDEN1];
    for (int j = 0; j < AEGIS_POLICY_HIDDEN1; j++) {{
        double acc = AEGIS_B1[j];
        for (int i = 0; i < AEGIS_POLICY_INPUT_DIM; i++) {{
            acc += x_in[i] * AEGIS_W1[i][j];
        }}
        h1[j] = tanh(acc);
    }}

    double h2[AEGIS_POLICY_HIDDEN2];
    for (int j = 0; j < AEGIS_POLICY_HIDDEN2; j++) {{
        double acc = AEGIS_B2[j];
        for (int i = 0; i < AEGIS_POLICY_HIDDEN1; i++) {{
            acc += h1[i] * AEGIS_W2[i][j];
        }}
        h2[j] = tanh(acc);
    }}

    for (int j = 0; j < AEGIS_POLICY_OUTPUT_DIM; j++) {{
        double acc = AEGIS_B3[j];
        for (int i = 0; i < AEGIS_POLICY_HIDDEN2; i++) {{
            acc += h2[i] * AEGIS_W3[i][j];
        }}
        out_vel[j] = acc;
    }}
    *out_laser_mw = 850u;
}}

#endif
"""
    out_path.write_text(content, encoding="utf-8")


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    rng = np.random.default_rng(SEED)
    xs, ys = build_dataset(rng)
    params, stats = train_mlp(xs, ys, rng)
    out_header = repo_root / "include" / "trained_policy_weights.h"
    write_header(out_header, params, stats)
    print(json.dumps(stats, indent=2))
    print(f"Wrote {out_header}")


if __name__ == "__main__":
    main()
