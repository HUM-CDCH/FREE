"""Pi's composer-v2 turn in the FREE call registry. Only the DBOS child sends the frozen request."""
from dataclasses import asdict
import json
from time import monotonic
from uuid import uuid4

import requests

from kei_exp.kie.extract.calls import Call
from kei_exp.kie.extract.durable import Boundary, canonical, digest
from kei_exp.kie.extract.pi_resources import verify_model, verify_served_context

POLICY = "ollama:qwen2.5:utf8-v1"


def prepare_turn(lease, turn: int, request: dict, purpose: str = "turn") -> dict:
    """Plan one stable turn or replay the complete response, including tool calls and usage."""
    if type(turn) is not int or turn < 0 or purpose not in ("turn", "compaction"):
        raise ValueError("invalid Pi turn")
    selection = lease.state["selection"]
    pin = selection["method"]["pi"]
    effective = lease.call("resolve_selection", None)
    if effective is None:
        raise ValueError("Pi requires a frozen model")
    provider = effective["configuration"]["models"]["fields"]
    if pin["tokenizer"] != POLICY or request.get("model") != provider["model"]:
        raise ValueError("unsupported Pi deployment")
    # The bound charges every serialized byte plus per-message template framing and fixed template overhead.
    # Every received reply must confirm the count was sufficient. The budget belongs to the pinned selection.
    wire = canonical(request)
    counted = len(wire.encode()) + 512 + 64 * len(request["messages"])
    budget = {"counted": counted, "context": pin["contextTokens"], "reserve": request["max_tokens"]}
    if counted + budget["reserve"] > budget["context"]:
        raise ValueError("Pi turn exceeds the pinned context budget")
    key = f"pi-turn:{turn}"
    scope = digest(request)
    manifest = {"plannerVersion": 1, "selectionId": selection["id"], "sourceGeneration": lease.state["source"]["generation"],
                "units": [{"key": key, "scope": scope, "ordinal": turn}], "coverage": {"turn": turn, "purpose": purpose}}
    plan = lease.call("publish_plan", str(uuid4()), key, manifest)
    if plan is None:
        raise Boundary()
    descriptor = {"stage": "pi-turn", "scope": scope, "ordinal": turn, "planDigest": plan["digest"], "role": "fields"}
    capture = lease.call("capture_unit", str(uuid4()), key, descriptor)
    if capture is None:
        raise Boundary()
    frozen = {"composer": 2, "purpose": purpose, "provider": provider, "tokenizer": POLICY, "budget": budget, "wire": wire}
    if capture["input"] is None:
        lease.call("finalize_input", capture["id"], frozen)
    elif capture["input"]["request"] != frozen:
        raise ValueError("Pi turn input changed during replay")
    response = None
    if capture["checkpoint"] is not None:
        output = capture["checkpoint"]["output"]
        if not output["calls"][0]["ok"]:
            raise ValueError("Pi turn failed in this attempt")
        response = output["response"]
    return {"capture": capture["id"], "response": response}


def assistant_message(response):
    """The SDK projection, validated before a response can become a reusable checkpoint."""
    created = response['created']
    if type(created) is not int or not 0 <= created <= (2**53 - 1) // 1000:
        raise ValueError('invalid Pi generation timestamp')
    choice, = response['choices']
    message = choice['message']
    reason = {'stop': 'stop', 'tool_calls': 'toolUse'}.get(choice['finish_reason'])
    if reason is None or message['role'] != 'assistant':
        raise ValueError('Pi generation did not finish')
    content = []
    for key in ('reasoning_content', 'reasoning', 'content'):
        value = message.get(key)
        if value is not None and not isinstance(value, str):
            raise ValueError('expected Pi assistant text')
    if thinking := message.get('reasoning_content') or message.get('reasoning'):
        content.append({'type': 'thinking', 'thinking': thinking})
    if text := message.get('content'):
        content.append({'type': 'text', 'text': text})
    tools = message.get('tool_calls', [])
    if not isinstance(tools, list) or bool(tools) != (reason == 'toolUse'):
        raise ValueError('incomplete Pi tool call')
    if reason == 'stop' and not (message.get('content') or '').strip():
        raise ValueError('empty Pi generation')
    ids = set()
    for tool in tools:
        handle, name = tool['id'], tool['function']['name']
        arguments = tool['function']['arguments']
        if not isinstance(arguments, str):
            raise ValueError('expected serialized Pi tool arguments')
        args = json.loads(arguments)
        if (not isinstance(handle, str) or not handle or handle in ids or tool['type'] != 'function'
                or not isinstance(name, str) or not name or not isinstance(args, dict)):
            raise ValueError('invalid Pi tool call')
        ids.add(handle)
        content.append({'type': 'toolCall', 'id': handle, 'name': name, 'arguments': args})
    usage = response['usage']
    for key in ('prompt_tokens', 'completion_tokens', 'total_tokens'):
        if type(usage[key]) is not int or not 0 <= usage[key] < 2**53:
            raise ValueError('invalid Pi provider usage')
    if usage['prompt_tokens'] == 0 or usage['total_tokens'] != usage['prompt_tokens'] + usage['completion_tokens']:
        raise ValueError('inconsistent Pi usage')
    return {'role': 'assistant', 'provider': 'free', 'api': 'free-capture', 'model': response['model'],
            'timestamp': created * 1000, 'stopReason': reason, 'content': content,
            'usage': {'input': usage['prompt_tokens'], 'output': usage['completion_tokens'],
                      'cacheRead': 0, 'cacheWrite': 0, 'totalTokens': usage['total_tokens'],
                      'cost': dict.fromkeys(('input', 'output', 'cacheRead', 'cacheWrite', 'total'), 0)}}


def invoke_turn(lease, capture: str, saved: dict, save_output) -> dict:
    """Send the exact captured body once. begin_call durably charges each physical attempt, including crashes."""
    request = saved["input"]["request"]
    provider, budget = request["provider"], request["budget"]
    resources = lease.state["selection"]["method"]["pi"]["resources"]
    verify_model(provider, resources)
    if not lease.call("begin_call", capture):
        return {"ok": True, "boundary": True}
    start = monotonic()
    response = None
    error = None
    try:
        with requests.Session() as session:
            session.trust_env = False
            reply = session.post(provider["url"], data=request["wire"].encode(),
                                 headers={"Content-Type": "application/json"}, allow_redirects=False, timeout=provider["timeout"])
            if reply.status_code != 200:
                raise ValueError("unexpected provider status")
            response = reply.json()
        verify_served_context(provider, resources, budget["context"])
        message = assistant_message(response)
        if (message["model"] != provider["model"] or message["usage"]["input"] > budget["counted"]
                or message["usage"]["output"] > budget["reserve"]):
            raise ValueError("unexpected Pi response model or usage")
    except (requests.RequestException, ValueError, KeyError, TypeError, AttributeError) as exc:
        # Never persist arbitrary exception text (URLs, HTTP headers or intermediary bodies).
        error = type(exc).__name__
    usage = response.get("usage", {}) if isinstance(response, dict) else {}
    def tokens(key):
        value = usage.get(key) if isinstance(usage, dict) else None
        return value if type(value) is int and value >= 0 else None
    call = Call("pi-turn", None, tokens("prompt_tokens"), tokens("completion_tokens"), monotonic() - start,
                response["choices"][0]["finish_reason"] if error is None else None, error is None, error,
                budget["counted"], budget["context"], budget["reserve"])
    output = {"response": response, "calls": [asdict(call)], "piAttempt": [lease.attempt, lease.epoch]}
    if save_output(lease, capture, saved["input"]["digest"], output) is None:
        raise RuntimeError("could not persist the Pi turn")
    return {"ok": error is None, "capture": capture}
