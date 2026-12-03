"""Loopback /v1/rerank server. Load the local Qwen3 model once per process."""

import argparse
import json
import signal
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from time import perf_counter

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer


class Reranker:
    def __init__(self, path, batch_size, max_tokens):
        if not torch.cuda.is_available():
            raise RuntimeError("CUDA is required for the local FP16 reranker")
        self.tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True, padding_side="left")
        self.model = AutoModelForCausalLM.from_pretrained(
            path, local_files_only=True, dtype=torch.float16, attn_implementation="sdpa"
        ).cuda().eval()
        self.labels = self.tokenizer.convert_tokens_to_ids(["no", "yes"])
        self.prefix = self.encode("<|im_start|>system\nDecide whether the document is relevant to the query and task. "
                                  "Reply only with yes or no.<|im_end|>\n<|im_start|>user\n"
                                  "<Instruct>: Find dialogue evidence that answers the question.\n<Query>: ")
        self.suffix = self.encode("<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n")
        self.batch_size = batch_size
        self.max_tokens = max_tokens
        self.requests = self.pairs = self.input_tokens = 0

    def encode(self, text):
        return self.tokenizer.encode(text, add_special_tokens=False)

    def health(self):
        return {"model": "Qwen3-Reranker-0.6B", "device": torch.cuda.get_device_name(),
                "dtype": str(self.model.dtype), "requests": self.requests, "pairs": self.pairs,
                "input_tokens": self.input_tokens, "peakAllocatedMiB": torch.cuda.max_memory_allocated() / 2**20}

    @torch.inference_mode()
    def rank(self, query, docs):
        head = self.prefix + self.encode(query)[:self.max_tokens // 3] + self.encode("\n<Document>: ")
        room = self.max_tokens - len(head) - len(self.suffix)
        documents = self.tokenizer(docs, truncation=True, max_length=room, add_special_tokens=False)["input_ids"]
        encoded = [head + doc + self.suffix for doc in documents]
        # Group similarly sized passages to avoid padding every document to
        # the longest passage in the request. Restore input indices in results.
        order = sorted(range(len(docs)), key=lambda i: len(encoded[i]))
        results = []
        for offset in range(0, len(order), self.batch_size):
            indices = order[offset:offset + self.batch_size]
            batch = self.tokenizer.pad({"input_ids": [encoded[i] for i in indices]}, padding=True,
                                       return_tensors="pt").to("cuda")
            logits = self.model(**batch, use_cache=False, logits_to_keep=1).logits[:, -1, self.labels]
            scores = logits.float().softmax(-1)[:, 1].tolist()
            results.extend({"index": index, "relevance_score": score} for index, score in zip(indices, scores))
        self.requests += 1
        self.pairs += len(docs)
        tokens = sum(map(len, encoded))
        self.input_tokens += tokens
        return sorted(results, key=lambda r: -r["relevance_score"]), tokens


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def reply(self, status, data):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != "/health":
            return self.reply(404, {"error": "Unknown endpoint"})
        self.reply(200, self.server.ranker.health())

    def do_POST(self):
        if self.path != "/v1/rerank":
            return self.reply(404, {"error": "Unknown endpoint"})
        try:
            size = int(self.headers.get("Content-Length", 0))
            if size <= 0 or size > 2 * 1024**2:
                return self.reply(413, {"error": "Invalid request size"})
            body = json.loads(self.rfile.read(size))
            query, docs = body["query"], body["documents"]
            if not isinstance(query, str) or not isinstance(docs, list) or not 1 <= len(docs) <= 64:
                raise ValueError()
            if not all(isinstance(doc, str) for doc in docs):
                raise ValueError()
            limit = body.get("top_n", len(docs))
            if type(limit) is not int or not 1 <= limit <= len(docs):
                raise ValueError()
        except (ValueError, KeyError, TypeError):
            return self.reply(400, {"error": "Invalid rerank request"})
        start = perf_counter()
        try:
            results, tokens = self.server.ranker.rank(query, docs)
        except torch.OutOfMemoryError:
            torch.cuda.empty_cache()
            return self.reply(503, {"error": "Insufficient CUDA memory"})
        self.reply(200, {"results": results[:limit], "usage": {"total_tokens": tokens},
                         "elapsedMs": (perf_counter() - start) * 1000})

    def log_request(self, *args):
        pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--port", type=int, default=8019)
    parser.add_argument("--batch-size", type=int, default=8)
    parser.add_argument("--max-tokens", type=int, default=1024)
    args = parser.parse_args()
    if args.batch_size < 1 or args.max_tokens < 256:
        parser.error("batch-size must be positive and max-tokens must be at least 256")
    with HTTPServer(("127.0.0.1", args.port), Handler) as server:
        server.ranker = Reranker(args.model, args.batch_size, args.max_tokens)
        def stop(*_):
            threading.Thread(target=server.shutdown, daemon=True).start()
        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGINT, stop)
        print(json.dumps(server.ranker.health()), flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
