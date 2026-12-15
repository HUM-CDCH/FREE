"""Record a single already-admitted evaluation extraction with the worker's restricted connection."""
import argparse
import json
import os
from pathlib import Path

from .replay import drive


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("case", type=Path)
    args = parser.parse_args()
    admission = json.loads((args.case / "admission.json").read_bytes())
    head, = admission["extraction_runtime.head"]
    routes = {"instruction": os.environ["KEI_EXTRACT_URL"]}
    if os.environ.get("KEI_NUEXTRACT_URL"):
        routes["fields"] = os.environ["KEI_NUEXTRACT_URL"]
    measurements = drive(os.environ["KEI_SYSTEM_DATABASE_URL"], args.case, head["id"],
                         head["attemptId"], "record", routes)
    print(json.dumps({"measurements": measurements}))


if __name__ == "__main__":
    main()
