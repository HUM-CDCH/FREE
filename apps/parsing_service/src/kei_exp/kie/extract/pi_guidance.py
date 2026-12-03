"""Compose frozen researcher examples into the actual provider input for a Pi turn."""
from .durable import select_guidance


def compose_guidance(schema_tree, candidates, request, *, count, ctx, reserve):
    if not candidates:
        return request, [], []

    def with_guidance(suffix):
        messages = request["messages"]
        if messages[0]["role"] == "system":
            system = {**messages[0], "content": messages[0]["content"] + suffix}
            return {**request, "messages": [system, *messages[1:]]}
        return {**request, "messages": [{"role": "system", "content": suffix.lstrip()}, *messages]}

    examples, omissions, suffix = select_guidance(
        schema_tree, candidates, lambda text: count(with_guidance(text)) + reserve <= ctx,
    )
    return with_guidance(suffix) if examples else request, examples, omissions
