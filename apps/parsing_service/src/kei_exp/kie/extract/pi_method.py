"""The initial Pi pilot is selectable only by the explicit pin on a new Article."""
import re

from kei_exp.kie.extract.pi_capture import POLICY
from kei_exp.kie.extract.pi_vllm import POLICY as VLLM_POLICY

NUMBER = r"(?:0|[1-9][0-9]*)"
RELEASE = rf"{NUMBER}\.{NUMBER}\.{NUMBER}"
PRERELEASE_ID = rf"(?:{NUMBER}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)"
SEMVER = rf"{RELEASE}(?:-{PRERELEASE_ID}(?:\.{PRERELEASE_ID})*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
RESOURCE_PATTERNS = {"modelDigest": r"[0-9a-f]{64}", "runnerDigest": r"[0-9a-f]{64}",
                     "nodeVersion": "v" + RELEASE, "serverVersion": SEMVER}


def validate_selection(selection: dict, generation: int) -> None:
    pin = selection["method"]["pi"]
    limits = ("contextTokens", "maxAttempts", "maxTokens")
    if (not isinstance(pin, dict) or set(pin) != {"version", "sdk", "tokenizer", "resources", *limits}
            or type(pin["version"]) is not int or pin["version"] != 1
            or pin["sdk"] != "1.7.0" or pin["tokenizer"] not in (POLICY, VLLM_POLICY)
            or any(type(pin[key]) is not int or not 1 <= pin[key] <= 999_999_999 for key in limits)):
        raise ValueError("unsupported Pi Article method pin")
    resources = pin["resources"]
    patterns = RESOURCE_PATTERNS
    if pin["tokenizer"] == VLLM_POLICY:
        patterns = {**patterns, "modelRevision": r"[0-9a-f]{40}", "serverImage": r"sha256:[0-9a-f]{64}",
                    "templateDigest": r"[0-9a-f]{64}"}
    if (not isinstance(resources, dict) or resources.keys() != patterns.keys()
            or any(not isinstance(value, str) or not re.fullmatch(patterns[key], value)
                   for key, value in resources.items())):
        raise ValueError("invalid pinned Pi resource identity")
    options = selection["resolved"]["options"]
    if (selection["ordinal"] != 1 or generation != 1 or options.get("strategy") != "article"
            or selection["schemaTree"].get("recordScope") != "document"):
        raise ValueError("Pi Article requires the initial document selection")
    models = selection["method"].get("models")
    if models != {"fields": "instruct", "reasoning": "instruct"} or options.get("models") != models:
        raise ValueError("Pi Article requires the pinned instruction model")
