"""Pi's composer-v2 turn in the FREE call registry. Only the DBOS child sends the frozen request."""
from dataclasses import asdict
from decimal import Decimal, DecimalException
import json
from time import monotonic
from uuid import uuid4

import requests

from kei_exp.kie.extract import calls
from kei_exp.kie.extract.calls import Call
from kei_exp.kie.extract.durable import Boundary, canonical, digest
from kei_exp.kie.extract.pi_compaction import ollama_input_bound
from kei_exp.kie.extract.pi_guidance import compose_guidance
from kei_exp.kie.extract.pi_resources import verify_model, verify_served_context
from kei_exp.kie.extract.pi_strings import require_storable
from kei_exp.kie.extract.pi_vllm import POLICY as VLLM_POLICY

POLICY = "ollama:qwen2.5:utf8-v1"
# Reserve room for the tool name, arguments and stop tokens on a nearly full vLLM turn.
MIN_STRUCTURED_OUTPUT = 64


def count_vllm(provider, request, context_tokens):
    """Count the full tool transcript using the selected deployment's own chat template."""
    template = {key: request[key] for key in ('model', 'messages', 'tools', 'chat_template_kwargs') if key in request}
    template['add_generation_prompt'] = True
    base = provider['url'].removesuffix('/v1/chat/completions')
    with requests.Session() as session:
        session.trust_env = False
        # Use the same key order as the actual chat request, including the tools' JSON schemas.
        reply = session.post(base + '/tokenize', data=canonical(template).encode(),
                             headers={'Content-Type': 'application/json'}, allow_redirects=False, timeout=provider['timeout'])
        if reply.status_code != 200:
            raise ValueError('vLLM could not tokenize the exact Pi turn')
        tally = reply.json()
    count, context, ids = tally.get('count'), tally.get('max_model_len'), tally.get('tokens')
    if (type(count) is not int or count < 1 or type(context) is not int or context < context_tokens
            or not isinstance(ids, list) or len(ids) != count or any(type(token) is not int or token < 0 for token in ids)):
        raise ValueError('invalid vLLM count or served context')
    return count



def prepare_turn(lease, turn: int, request: dict, purpose: str = "turn") -> dict:
    """Plan one stable turn or replay the complete response, including tool calls and usage."""
    if type(turn) is not int or turn < 0 or purpose not in ("turn", "compaction", "repair"):
        raise ValueError("invalid Pi turn")
    selection = lease.state["selection"]
    pin = selection["method"]["pi"]
    effective = lease.call("resolve_selection", None)
    if effective is None:
        raise ValueError("Pi requires a frozen model")
    provider = effective["configuration"]["models"]["fields"]
    policy = pin["tokenizer"]
    if policy not in (POLICY, VLLM_POLICY) or request.get("model") != provider["model"]:
        raise ValueError("unsupported Pi deployment")
    require_storable(request)
    key = f"pi-turn:{turn}"
    scope = digest(request)
    manifest = {"plannerVersion": 1, "selectionId": selection["id"], "sourceGeneration": lease.state["source"]["generation"],
                "units": [{"key": key, "scope": scope, "ordinal": turn}], "coverage": {"turn": turn, "purpose": purpose}}
    context, reserve = pin["contextTokens"], request["max_tokens"]
    # Repeated counts during feedback selection need only the most recent body.
    last_wire, last_count = None, None

    def count(body):
        nonlocal last_wire, last_count
        wire = canonical(body)
        if last_wire != wire:
            last_count = (count_vllm(provider, body, context) if policy == VLLM_POLICY else
                          ollama_input_bound(wire, len(body["messages"])))
            last_wire = wire
        return last_count

    if policy == VLLM_POLICY:
        # A previous scheduler already assigned this ordinal. Follow its decision without
        # requesting a token count, even after a crash between either part of a split summary.
        assigned = lease.call("pi_session", "planned_turn", {"turn": turn})
        if assigned == "compaction" and purpose != "compaction":
            return {"compact": True}
        if assigned is None:
            if lease.call("heartbeat") != "RUN":
                raise Boundary()
            verify_model(provider, pin["resources"])
            room = context - count(request)
            if reserve < 2 or room < min(MIN_STRUCTURED_OUTPUT, reserve):
                if purpose == "compaction" or reserve < 2:
                    raise ValueError("Pi lacks output context for a useful summary or tool call")
                return {"compact": True}
    plan = lease.call("publish_plan", str(uuid4()), key, manifest)
    if plan is None:
        raise Boundary()
    descriptor = {"stage": "pi-turn", "scope": scope, "ordinal": turn, "planDigest": plan["digest"], "role": "fields"}
    capture = lease.call("capture_unit", str(uuid4()), key, descriptor)
    if capture is None:
        raise Boundary()
    identity = {"composer": 2, "purpose": purpose, "provider": provider, "tokenizer": policy, "baseDigest": scope}
    if capture["input"] is None:
        if policy == VLLM_POLICY and last_count is None:
            # The tokenizer receives the document too. Verify the pinned deployment before sending it.
            verify_model(provider, pin["resources"])
        if purpose == "compaction":
            examples = []
            omissions = [{"id": correction["id"], "reason": "stage"} for correction in capture["candidates"]]
        else:
            request, examples, omissions = compose_guidance(selection["schemaTree"], capture["candidates"], request,
                                                           count=count, ctx=context, reserve=reserve)
        prompt = count(request)
        if policy == VLLM_POLICY and (reserve < 2 or context - prompt < min(MIN_STRUCTURED_OUTPUT, reserve)):
            # A plan can exist without an input if a process died while composing it.
            # Its assigned purpose is immutable, even when the resumed count is unusable.
            raise ValueError("Pi lacks output context for the assigned turn")
        if prompt + reserve > context:
            # max_tokens is a ceiling. Preserve the whole transcript and give the model the
            # remaining context rather than failing merely because its configured maximum is large.
            reserve = max(1, context - prompt)
            request = {**request, "max_tokens": reserve}
            if policy == POLICY:  # the Ollama bound counts even the digits in max_tokens
                prompt = count(request)
        if prompt + reserve > context:
            raise ValueError("Pi turn exceeds the pinned context budget")
        budget = {"counted": prompt, "context": context, "reserve": reserve}
        lease.call("finalize_input", capture["id"], {**identity, "budget": budget, "wire": canonical(request),
                                                     "examples": examples, "omissions": omissions})
    else:
        # The registry owns the frozen guidance, wire and token count. A subsequent correction
        # must neither recompose the input nor require retokenization of this already admitted turn.
        saved = capture["input"]["request"]
        if any(saved[key] != value for key, value in identity.items()):
            raise ValueError("Pi turn input changed during replay")
    response = None
    if capture["checkpoint"] is not None:
        output = capture["checkpoint"]["output"]
        if not output["calls"][0]["ok"]:
            raise ValueError("Pi turn failed in this attempt")
        response = output["response"]
    return {"capture": capture["id"], "response": response}


def _safe_int(raw):
    value = int(raw)
    if abs(value) >= 2**53:
        raise ValueError('tool integer exceeds the interoperable JSON range')
    return value

def _safe_float(raw):
    value = float(raw)
    if not Decimal(raw).is_finite() or Decimal(str(value)) != Decimal(raw):
        raise ValueError('tool number loses precision across the bridge')
    return value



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
        # SessionManager and the tool runner use JavaScript numbers. A rounded
        # argument would no longer match the exact arguments in the capture.
        args = json.loads(arguments, parse_int=_safe_int, parse_float=_safe_float, parse_constant=_safe_float)
        require_storable(args)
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
    with calls.llm_span("pi-turn", provider["model"]) as span:
        span.set_attributes({"free.capture_id": capture, "free.pi.purpose": request["purpose"]})
        if "prompts" in calls.CAPTURE:
            span.set_attributes({"input.value": request["wire"], "input.mime_type": "application/json"})
        start = monotonic()
        response = None
        message = None
        error = None
        try:
            with requests.Session() as session:
                session.trust_env = False
                reply = session.post(provider["url"], data=request["wire"].encode(),
                                     headers={"Content-Type": "application/json"}, allow_redirects=False, timeout=provider["timeout"])
                if reply.status_code != 200:
                    raise ValueError("unexpected provider status")
                received = reply.json()
                require_storable(received)
                response = received
            verify_served_context(provider, resources, budget["context"])
            message = assistant_message(response)
            if request["purpose"] == "repair" and message["stopReason"] != "toolUse":
                raise ValueError("Pi repair requires a tool reply")
            prompt_tokens = message["usage"]["input"]
            if (request["tokenizer"] == VLLM_POLICY and prompt_tokens != budget["counted"]):
                raise ValueError("vLLM reported a different prompt token count")
            if (message["model"] != provider["model"] or prompt_tokens > budget["counted"]
                    or message["usage"]["output"] > budget["reserve"]):
                raise ValueError("unexpected Pi response model or usage")
        except (requests.RequestException, ValueError, KeyError, TypeError, AttributeError, RecursionError, DecimalException) as exc:
            # Never persist arbitrary exception text (URLs, HTTP headers or intermediary bodies).
            error = type(exc).__name__
            span.add_event("exception", {"exception.type": error})
        usage = response.get("usage", {}) if isinstance(response, dict) else {}
        def tokens(key):
            value = usage.get(key) if isinstance(usage, dict) else None
            return value if type(value) is int and value >= 0 else None
        call = Call("pi-turn", None, tokens("prompt_tokens"), tokens("completion_tokens"), monotonic() - start,
                    response["choices"][0]["finish_reason"] if error is None else None, error is None, error,
                    budget["counted"], budget["context"], budget["reserve"])
        if "responses" in calls.CAPTURE and isinstance(response, dict):
            choices = response.get("choices")
            raw = choices[0].get("message") if isinstance(choices, list) and choices and isinstance(choices[0], dict) else None
            if isinstance(raw, dict):
                content = {key: raw[key] for key in ("content", "reasoning", "reasoning_content", "tool_calls") if key in raw}
                span.set_attributes({"llm.output_messages.0.message.role": "assistant",
                                     "llm.output_messages.0.message.content": json.dumps(content, ensure_ascii=False)})
        calls.trace_calls(span, message if call.ok else None, [call])
    output = {"response": response, "calls": [asdict(call)], "piAttempt": [lease.attempt, lease.epoch]}
    if save_output(lease, capture, saved["input"]["digest"], output) is None:
        raise RuntimeError("could not persist the Pi turn")
    return {"ok": error is None, "capture": capture}
