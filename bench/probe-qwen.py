"""Smoke-test local Qwen3 reranking by scoring the two answer logits."""

import json
import sys
from math import ceil
from time import perf_counter

import torch
import transformers
from transformers import AutoModelForCausalLM, AutoTokenizer


def percentile(values, fraction):
    return sorted(values)[ceil(len(values) * fraction) - 1]


def main(directory):
    if not torch.cuda.is_available():
        raise RuntimeError("PyTorch CUDA is unavailable")
    torch.cuda.reset_peak_memory_stats()
    start = perf_counter()
    tokenizer = AutoTokenizer.from_pretrained(directory, local_files_only=True, padding_side="left")
    model = AutoModelForCausalLM.from_pretrained(
        directory, local_files_only=True, dtype=torch.float16, attn_implementation="sdpa"
    ).cuda().eval()
    torch.cuda.synchronize()
    load_ms = (perf_counter() - start) * 1000

    cases = [
        ("Where was the telescope returned?", [
            "The borrowed telescope was returned to the observatory desk after sunset.",
            "A telescope collects light using a series of mirrors.",
            "At the observatory desk they sold tickets for the evening lecture.",
            "We returned the rented canoe to the riverside shed that afternoon.",
        ]),
        ("备用钥匙放在哪里？", [
            "备用钥匙留在门口最下面那个蓝色抽屉里。",
            "蓝色抽屉旁边的架子用来放雨伞和快递。",
            "她出门以后才发现手上的钥匙开不了单位的门。",
            "我们把备用电池收进了工具箱，免得再找一遍。",
        ]),
    ]
    system = (
        '<|im_start|>system\nDecide whether the document is relevant to the query and task. '
        'Reply only with yes or no.<|im_end|>\n<|im_start|>user\n'
    )
    task = "<Instruct>: Find dialogue evidence that answers the question."
    suffix = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
    texts = [
        f"{system}{task}\n<Query>: {query}\n<Document>: {passage}{suffix}"
        for query, passages in cases for passage in passages
    ]
    batch = tokenizer(texts, padding=True, add_special_tokens=False, return_tensors="pt").to("cuda")
    labels = tokenizer.convert_tokens_to_ids(["no", "yes"])

    def infer():
        with torch.inference_mode():
            scores = model(**batch, use_cache=False, logits_to_keep=1).logits[:, -1, labels]
            return scores.float().softmax(dim=-1)[:, 1].tolist()

    infer()
    timings = []
    for _ in range(7):
        start = perf_counter()
        scores = infer()
        torch.cuda.synchronize()
        timings.append((perf_counter() - start) * 1000)

    passes = True
    offset = 0
    for _, passages in cases:
        group = scores[offset:offset + len(passages)]
        passes = passes and group[0] > max(group[1:])
        offset += len(passages)
    print(json.dumps({
        "backend": "PyTorch CUDA SDPA",
        "device": torch.cuda.get_device_name(0),
        "torch": torch.__version__,
        "transformers": transformers.__version__,
        "dtype": str(model.dtype),
        "loadMs": load_ms,
        "batch": len(texts),
        "tokensPerPairAfterPadding": batch["input_ids"].shape[1],
        "ms": {"p50": percentile(timings, 0.5), "p95": percentile(timings, 0.95)},
        "runsMs": timings,
        "peakAllocatedMiB": torch.cuda.max_memory_allocated() / 1024**2,
        "passesRelevanceCheck": passes,
        "scores": scores,
    }))


if __name__ == "__main__":
    main(sys.argv[1])
