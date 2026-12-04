"""The opt-in Pi Article method uses the deployment model and native SDK session."""


def validate_selection(selection: dict, generation: int) -> None:
    pin = selection["method"]["pi"]
    # Version 1 remains readable for already-persisted pilot results. Resource
    # attestations and byte-exact HTTP replay are no longer execution guarantees.
    if (not isinstance(pin, dict) or type(pin.get("version")) is not int or pin["version"] not in (1, 2)
            or (pin["version"] == 2 and set(pin) != {"version", "sdk", "contextTokens"})
            or pin.get("sdk") != "1.7.0" or type(pin.get("contextTokens")) is not int
            or not 1 <= pin["contextTokens"] <= 999_999_999):
        raise ValueError("unsupported Pi Article method pin")
    options = selection["resolved"]["options"]
    if (selection["ordinal"] != 1 or generation != 1 or options.get("strategy") != "article"
            or selection["schemaTree"].get("recordScope") != "document"):
        raise ValueError("Pi Article requires the initial document selection")
    models = selection["method"].get("models")
    if models != {"fields": "instruct", "reasoning": "instruct"} or options.get("models") != models:
        raise ValueError("Pi Article requires the deployment instruction model")
