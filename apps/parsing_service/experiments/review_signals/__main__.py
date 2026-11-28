"""python -m experiments.review_signals --help"""
import argparse
import json
from pathlib import Path

from . import analyze


def main():
    parser = argparse.ArgumentParser(description="Review-signal benchmark: populations, model inputs and report")
    commands = parser.add_subparsers(dest="command", required=True)
    prepare = commands.add_parser("prepare")
    for name in ("dataset", "results", "work"):
        prepare.add_argument(name, type=Path)
    prepare.add_argument("--nli-revision", required=True)
    prepare.add_argument("--embedding-revision", required=True)
    report = commands.add_parser("report")
    for name in ("dataset", "work", "tuning"):
        report.add_argument(name, type=Path)
    sentinel = commands.add_parser("sentinel")
    sentinel.add_argument("results", type=Path)
    args = parser.parse_args()
    if args.command == "prepare":
        analyze.prepare(args.dataset, args.results, args.work,
                        {"nli": args.nli_revision, "embedding": args.embedding_revision})
    elif args.command == "sentinel":
        print(json.dumps(analyze.sentinel(args.results), indent=1))
    else:
        analyze.report(args.dataset, args.work, set(json.loads(args.tuning.read_text())))


main()
