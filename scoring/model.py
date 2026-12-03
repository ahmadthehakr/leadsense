"""Train and score from explicitly supplied, labeled numeric features."""

import argparse
import csv
import json
from pathlib import Path

import joblib
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import classification_report, confusion_matrix, roc_auc_score, RocCurveDisplay
from sklearn.model_selection import train_test_split

FEATURES = ("has_email", "has_phone", "has_value", "has_close_date", "is_qualified")
LABELS = ("is_genuine", "has_intent")


def features(record):
    values = [int(record[key]) for key in FEATURES]
    if any(value not in (0, 1) for value in values):
        raise ValueError("Features must be binary")
    return values


def train(args):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    import seaborn as sns

    with open(args.csv, encoding="utf-8", newline="") as source:
        rows = list(csv.DictReader(source))
    x = [features(row) for row in rows]
    args.directory.mkdir(parents=True, exist_ok=True)
    models = {}
    reports = {}
    for label in LABELS:
        y = [int(row[label]) for row in rows]
        if set(y) != {0, 1}:
            raise ValueError(f"{label} requires positive and negative examples")
        x_train, x_test, y_train, y_test = train_test_split(
            x, y, test_size=0.25, random_state=42, stratify=y
        )
        model = LogisticRegression(max_iter=1000, class_weight="balanced").fit(x_train, y_train)
        scores = model.predict_proba(x_test)[:, 1]
        predictions = model.predict(x_test)
        reports[label] = {
            "roc_auc": roc_auc_score(y_test, scores),
            "classification": classification_report(y_test, predictions, output_dict=True, zero_division=0),
        }
        _, axes = plt.subplots(1, 2, figsize=(10, 4))
        RocCurveDisplay.from_predictions(y_test, scores, ax=axes[0])
        sns.heatmap(confusion_matrix(y_test, predictions), annot=True, fmt="d", ax=axes[1])
        axes[1].set(xlabel="Predicted", ylabel="Observed")
        plt.tight_layout()
        plt.savefig(args.directory / (label + ".png"), dpi=160)
        plt.close()
        models[label] = model
    joblib.dump(models, args.directory / "scoring.joblib")
    (args.directory / "metrics.json").write_text(json.dumps(reports, indent=2), encoding="utf-8")


def score(args):
    models = joblib.load(args.model)
    with args.input.open(encoding="utf-8") as source:
        x = [features(json.load(source))]
    print(json.dumps({
        "modelScore": round(100 * models["has_intent"].predict_proba(x)[0, 1]),
        "fakeRisk": round(100 * (1 - models["is_genuine"].predict_proba(x)[0, 1])),
    }))


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(required=True)
    training = commands.add_parser("train")
    training.add_argument("csv", type=Path)
    training.add_argument("directory", type=Path)
    training.set_defaults(action=train)
    scoring = commands.add_parser("score")
    scoring.add_argument("model", type=Path)
    scoring.add_argument("input", type=Path)
    scoring.set_defaults(action=score)
    args = parser.parse_args()
    args.action(args)


if __name__ == "__main__":
    main()

