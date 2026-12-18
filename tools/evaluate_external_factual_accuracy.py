"""Offline scoring of frozen binary predictions against signed external adjudications.

The custodian must independently retain the prediction digest before truth
release and verify the adjudicator's identity, evidence and independence.
The scorer verifies the supplied contract, not real-world truth itself.
"""
from __future__ import annotations

import argparse
import json
from math import isfinite, log
from pathlib import Path
from statistics import mean

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

if __package__:
    from tools.verify_cognitive_checkpoint import digest, encode, require_digest, strict_json, timestamp
else:
    from verify_cognitive_checkpoint import digest, encode, require_digest, strict_json, timestamp


def identifier(value):
    if not isinstance(value, str) or not value or value.strip() != value:
        raise ValueError("invalid evidence identifier")
    return value


def probability(value):
    if type(value) not in (int, float) or not isfinite(value) or not 0 <= value <= 1:
        raise ValueError("invalid binary forecast probability")
    return float(value)


def indexed(rows):
    result = {}
    if not isinstance(rows, list):
        raise ValueError("expected a list of claim records")
    for row in rows:
        key = identifier(row["claim_id"])
        if key in result:
            raise ValueError("duplicate benchmark claim")
        require_digest(row["claim_sha256"])
        result[key] = row
    return result


def metrics(pairs):
    if not pairs:
        return None
    # Clipping applies only to log loss; the original probabilities are used
    # for Brier score, accuracy and calibration.
    eps = 1e-15
    bins = [[] for _ in range(10)]
    for p, y in pairs:
        bins[min(9, int(p * 10))].append((p, y))
    calibration = [{"lower": i / 10, "upper": (i + 1) / 10, "count": len(b),
                    "mean_probability": mean(p for p, _ in b),
                    "observed_frequency": mean(y for _, y in b)}
                   for i, b in enumerate(bins) if b]
    return {
        "brier_loss": mean((p - y) ** 2 for p, y in pairs),
        "log_loss_clipped": mean(-log(max(eps, min(1 - eps, p if y else 1 - p))) for p, y in pairs),
        "decision_accuracy": mean(.5 if p == .5 else int((p > .5) == bool(y)) for p, y in pairs),
        "calibration_bins": calibration,
        "expected_calibration_error": sum(b["count"] * abs(b["mean_probability"] - b["observed_frequency"])
                                          for b in calibration) / len(pairs),
    }


def evaluate(forecasts, signed_truth, trusted_key: Ed25519PublicKey, *,
             expected_forecasts_sha256: str, expected_truth_sha256: str) -> dict:
    if digest(forecasts) != require_digest(expected_forecasts_sha256):
        raise ValueError("frozen forecast anchor mismatch")
    labels = signed_truth["manifest"]
    if digest(labels) != require_digest(expected_truth_sha256):
        raise ValueError("ground truth anchor mismatch")
    trusted_key.verify(bytes.fromhex(signed_truth["signature"]), encode(labels))
    if (forecasts["format"] != "brain-binary-forecasts-v1"
            or labels["format"] != "brain-external-adjudications-v1"
            or identifier(forecasts["dataset_id"]) != identifier(labels["dataset_id"])):
        raise ValueError("benchmark format or dataset mismatch")
    verifier = identifier(labels["verifier_id"])
    if verifier == identifier(forecasts["producer_id"]):
        raise ValueError("forecast producer cannot adjudicate its own benchmark")
    if labels["forecast_sha256"] != expected_forecasts_sha256:
        raise ValueError("adjudication does not bind the frozen forecast set")
    predictions = indexed(forecasts["claims"])
    truth = indexed(labels["claims"])
    if not predictions or not set(truth) <= set(predictions):
        raise ValueError("empty forecast set or unexpected adjudication")
    training = forecasts["declared_training_claim_ids"]
    if not isinstance(training, list) or any(identifier(x) in predictions for x in training):
        raise ValueError("declared training/evaluation overlap")
    candidate, baseline = [], []
    unresolved = []
    for key, pred in sorted(predictions.items()):
        p, b = probability(pred["probability"]), probability(pred["baseline_probability"])
        created = timestamp(pred["forecast_at"])
        origins = pred["evidence_origins"]
        if not isinstance(origins, list) or not origins:
            raise ValueError("missing forecast evidence provenance")
        origins = {identifier(x) for x in origins}
        label = truth.get(key)
        if label is None:
            unresolved.append(key)
            continue
        if (label["claim_sha256"] != pred["claim_sha256"]
                or timestamp(label["adjudicated_at"]) <= created):
            raise ValueError("claim identity or adjudication chronology mismatch")
        if label["status"] == "unresolved":
            if label.get("truth") is not None:
                raise ValueError("unresolved adjudication must not assert truth")
            unresolved.append(key)
            continue
        if label["status"] != "resolved" or type(label["truth"]) is not bool:
            raise ValueError("invalid adjudication status")
        if identifier(label["origin_id"]) in origins:
            raise ValueError("adjudication reuses a declared forecast origin")
        identifier(label["evidence_ref"])
        y = int(label["truth"])
        candidate.append((p, y))
        baseline.append((b, y))
    return {
        "dataset_id": forecasts["dataset_id"], "verifier_id": verifier,
        "forecast_sha256": expected_forecasts_sha256, "truth_sha256": expected_truth_sha256,
        "forecast_count": len(predictions), "resolved_count": len(candidate),
        "coverage": len(candidate) / len(predictions), "unresolved_claim_ids": unresolved,
        "candidate": metrics(candidate), "baseline": metrics(baseline),
        "external_factual_accuracy_certified": False,
        "limitations": ["Signature and declared origin checks do not prove the adjudicator is independent.",
                        "External custody must establish forecast freeze before truth release.",
                        "Training overlap checks use declared IDs, not a verified training history.",
                        "Metrics apply only to resolved claims; missing labels can introduce selection bias."],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--forecasts", type=Path, required=True)
    parser.add_argument("--truth", type=Path, required=True)
    parser.add_argument("--trusted-public-key", type=Path, required=True)
    parser.add_argument("--expected-forecasts-sha256", required=True)
    parser.add_argument("--expected-truth-sha256", required=True)
    args = parser.parse_args()
    result = evaluate(strict_json(args.forecasts.read_text()), strict_json(args.truth.read_text()),
                      Ed25519PublicKey.from_public_bytes(args.trusted_public_key.read_bytes()),
                      expected_forecasts_sha256=args.expected_forecasts_sha256,
                      expected_truth_sha256=args.expected_truth_sha256)
    print(json.dumps(result, indent=2, sort_keys=True))
    if result["resolved_count"] == 0:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
