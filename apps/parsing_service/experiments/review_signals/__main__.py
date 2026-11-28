"""python -m experiments.review_signals --help"""
import argparse
import json
from pathlib import Path

from . import adjudication, analyze, registration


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
    report.add_argument("--output", type=Path, help="separate directory for report and Studio traces")
    report.add_argument("--decisions", type=Path, help="completed JSON exported by review-sheet")
    report.add_argument("--provisional", action="store_true", help="descriptive run using unresolved automatic labels")
    report.add_argument("--registered", action="store_true", help="verify the v1 design and report primary comparisons")
    sheet = commands.add_parser("review-sheet", help="create an offline blind adjudication form before scoring")
    for name in ("dataset", "work", "output"):
        sheet.add_argument(name, type=Path)
    sheet.add_argument("--registered", action="store_true")
    register = commands.add_parser("register", help="write the frozen confirmation config and family split")
    register.add_argument("directory", type=Path)
    sentinel = commands.add_parser("sentinel")
    sentinel.add_argument("results", type=Path)
    args = parser.parse_args()
    if args.command == "prepare":
        analyze.prepare(args.dataset, args.results, args.work,
                        {"nli": args.nli_revision, "embedding": args.embedding_revision})
    elif args.command == "register":
        registration.register(args.directory)
    elif args.command == "review-sheet":
        count = adjudication.sheet(args.dataset, args.work, args.output, registered=args.registered)
        print(f"{count} cases in {args.output}")
    elif args.command == "sentinel":
        print(json.dumps(analyze.sentinel(args.results), indent=1))
    else:
        try:
            analyze.report(args.dataset, args.work, set(json.loads(args.tuning.read_text())),
                           decisions=json.loads(args.decisions.read_text()) if args.decisions else None,
                           provisional=args.provisional, registered=args.registered, output=args.output)
        except ValueError as error:
            parser.exit(2, f"{error}\n")


main()
