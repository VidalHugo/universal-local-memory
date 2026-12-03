"""Run with python client.py while ulm serve is listening on port 8765."""
import json
import urllib.request


def request(path, data=None, base="http://127.0.0.1:8765", token=None):
    headers = {"Content-Type": "application/json"}
    if token is not None:
        headers["Authorization"] = "Bearer " + token
    body = None if data is None else json.dumps(data).encode("utf-8")
    req = urllib.request.Request(base + "/v1/" + path, data=body, headers=headers)
    with urllib.request.urlopen(req, timeout=30) as response:
        return json.load(response)


def demo(base="http://127.0.0.1:8765", token=None):
    def call(path, data=None):
        return request(path, data, base, token)

    event = call("ingest", {"id": "python-key", "text": "The spare key is in the blue drawer."})
    pack = call("recall", {"query": "Where is the spare key?", "budgetTokens": 2000})
    reflection = call("reflect", {"query": "Where is the spare key?"})
    return {"event": event["event"], "evidence": pack["l2Evidence"],
            "sources": reflection["sourceIds"], "stats": call("stats")}


if __name__ == "__main__":
    print(json.dumps(demo(), ensure_ascii=False, indent=2))
