"""Experimental, bounded CPU LightGBM JSON worker.

This module only fits a numeric regression model and returns forecasts. It has
no filesystem or network access and makes no inventory or order decisions.
Run it as a process that accepts one JSON request on stdin and writes one JSON
response on stdout; diagnostics are deliberately kept off stdout.
"""

from __future__ import annotations

import json
import math
import sys
from typing import Any


PROTOCOL_VERSION = 1
MODEL_ID = "lightgbm-cpu-regression-experimental"
MAX_REQUEST_BYTES = 32 * 1024 * 1024
MAX_TRAINING_ROWS = 100_000
MAX_PREDICTION_ROWS = 10_000
MAX_FEATURES = 128
MAX_TOTAL_CELLS = 3_000_000
MAX_ITERATIONS = 100
MAX_LEAVES = 31
THREADS = 2
SEED = 20261020


class RequestError(ValueError):
    """Raised for invalid or oversized input requests."""


def _validate_matrix(name: str, value: Any, expected_width: int | None) -> tuple[list[list[float]], int]:
    if not isinstance(value, list) or not value:
        raise RequestError(f"{name} must be a non-empty array of feature rows")
    if len(value) > (MAX_TRAINING_ROWS if name == "training_features" else MAX_PREDICTION_ROWS):
        raise RequestError(f"{name} exceeds the row limit")

    rows: list[list[float]] = []
    width = expected_width
    for row_index, row in enumerate(value):
        if not isinstance(row, list) or not row:
            raise RequestError(f"{name}[{row_index}] must be a non-empty feature row")
        if width is None:
            width = len(row)
            if width > MAX_FEATURES:
                raise RequestError(f"feature count exceeds {MAX_FEATURES}")
        if len(row) != width:
            raise RequestError(f"{name}[{row_index}] has {len(row)} features; expected {width}")
        numeric_row: list[float] = []
        for col_index, item in enumerate(row):
            if isinstance(item, bool) or not isinstance(item, (int, float)):
                raise RequestError(f"{name}[{row_index}][{col_index}] must be numeric")
            number = float(item)
            if not math.isfinite(number):
                raise RequestError(f"{name}[{row_index}][{col_index}] must be finite")
            numeric_row.append(number)
        rows.append(numeric_row)
    assert width is not None
    return rows, width


def validate_request(payload: Any) -> tuple[list[list[float]], list[float], list[list[float]], list[int]]:
    if not isinstance(payload, dict):
        raise RequestError("request must be a JSON object")

    required = {"training_features", "targets", "prediction_features", "categorical_feature_indices"}
    missing = sorted(required.difference(payload))
    if missing:
        raise RequestError(f"missing required field(s): {', '.join(missing)}")

    train_x, feature_count = _validate_matrix("training_features", payload["training_features"], None)
    predict_x, prediction_width = _validate_matrix("prediction_features", payload["prediction_features"], feature_count)
    if prediction_width != feature_count:
        raise RequestError("training_features and prediction_features must have the same feature count")
    if (len(train_x) + len(predict_x)) * feature_count > MAX_TOTAL_CELLS:
        raise RequestError("total feature cells exceed the request limit")

    target_values = payload["targets"]
    if not isinstance(target_values, list) or len(target_values) != len(train_x):
        raise RequestError("targets must contain exactly one value per training row")
    targets: list[float] = []
    for index, item in enumerate(target_values):
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            raise RequestError(f"targets[{index}] must be numeric")
        number = float(item)
        if not math.isfinite(number):
            raise RequestError(f"targets[{index}] must be finite")
        if number < 0:
            raise RequestError(f"targets[{index}] must be non-negative")
        targets.append(number)

    cat_indices = payload["categorical_feature_indices"]
    if not isinstance(cat_indices, list):
        raise RequestError("categorical_feature_indices must be an array of zero-based feature indices")
    if any(isinstance(index, bool) or not isinstance(index, int) for index in cat_indices):
        raise RequestError("categorical feature indices must be integers")
    if len(set(cat_indices)) != len(cat_indices):
        raise RequestError("categorical feature indices must be unique")
    if any(index < 0 or index >= feature_count for index in cat_indices):
        raise RequestError(f"categorical feature indices must be between 0 and {feature_count - 1}")
    for name, matrix in (("training_features", train_x), ("prediction_features", predict_x)):
        for row_index, row in enumerate(matrix):
            for col_index in cat_indices:
                value = row[col_index]
                if value < 0 or not value.is_integer() or value > 2_147_483_647:
                    raise RequestError(
                        f"{name}[{row_index}][{col_index}] categorical values must be non-negative 32-bit integers"
                    )

    return train_x, targets, predict_x, cat_indices


def fit_predict(payload: Any) -> dict[str, Any]:
    train_x, targets, predict_x, cat_indices = validate_request(payload)

    try:
        import lightgbm as lgb
        import numpy as np
    except ImportError as exc:
        raise RuntimeError("LightGBM is not installed in this Python environment") from exc

    dataset = lgb.Dataset(
        np.asarray(train_x, dtype=np.float64),
        label=targets,
        categorical_feature=cat_indices,
        free_raw_data=True,
    )
    params = {
        "boosting_type": "gbdt",
        "objective": "regression",
        "metric": "l1",
        "device_type": "cpu",
        "deterministic": True,
        "force_col_wise": True,
        "seed": SEED,
        "data_random_seed": SEED,
        "feature_fraction_seed": SEED,
        "bagging_seed": SEED,
        "num_threads": THREADS,
        "num_leaves": MAX_LEAVES,
        "max_depth": 5,
        "min_data_in_leaf": 2,
        "max_bin": 63,
        "learning_rate": 0.05,
        "lambda_l2": 1.0,
        "verbosity": -1,
        "force_row_wise": False,
    }
    booster = lgb.train(params, dataset, num_boost_round=MAX_ITERATIONS)
    predictions = [
        max(0.0, float(value))
        for value in booster.predict(np.asarray(predict_x, dtype=np.float64), num_threads=THREADS)
    ]
    if any(not math.isfinite(value) for value in predictions):
        raise RuntimeError("model produced a non-finite prediction")

    return {
        "protocol_version": PROTOCOL_VERSION,
        "model": MODEL_ID,
        "library_version": str(lgb.__version__),
        "training_rows": len(train_x),
        "feature_count": len(train_x[0]),
        "prediction_rows": len(predict_x),
        "predictions": predictions,
    }


def main() -> int:
    try:
        raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(raw) > MAX_REQUEST_BYTES:
            raise RequestError(f"request exceeds {MAX_REQUEST_BYTES} bytes")
        try:
            payload = json.loads(raw)
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise RequestError("stdin must contain one valid UTF-8 JSON request") from exc
        response = fit_predict(payload)
        sys.stdout.write(json.dumps(response, allow_nan=False, separators=(",", ":")) + "\n")
        return 0
    except Exception as exc:  # Keep process protocol errors machine-readable.
        response = {"error": str(exc) or exc.__class__.__name__}
        sys.stdout.write(json.dumps(response, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
