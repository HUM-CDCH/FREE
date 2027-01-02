"""Aggregate-only CLI. Read the README for suite coverage and interpretation."""

import argparse
import json
import os

from .run import LocalServer, benchmark


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, '{"error":"invalid arguments"}\n')


def main():
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--suite", choices=["all", "core", "fragments", "dense", "numeric", "reference"], default="all")
    parser.add_argument("--port", type=int, help="Local HTTP port at 127.0.0.1, requires --model")
    parser.add_argument("--model", help="Local vision model, requires --port")
    parser.add_argument("--prompt-only", action="store_true", help="Omit response_format on the local server")
    parser.add_argument("--single-page", action="store_true", help="Stress page breaks with one image per local model call")
    parser.add_argument("--ocr", action="store_true", help="Enable local RapidOCR word grounding on CPU")
    args = parser.parse_args()
    try:
        live = args.port is not None or args.model is not None or args.prompt_only or args.single_page
        server = LocalServer(args.port, args.model, args.prompt_only, args.single_page) if live else None
        result = benchmark(args.suite, server, ocr=args.ocr)
    except Exception:
        # A transport or parser exception may contain a prompt, model response or URL.
        parser.exit(1, '{"error":"benchmark failed"}\n')
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    os.environ["KEI_NO_DOTENV"] = "1"
    main()
