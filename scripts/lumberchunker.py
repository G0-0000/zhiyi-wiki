#!/usr/bin/env python3
import argparse
import json
import os
from pathlib import Path
import re
import sys
import urllib.error
import urllib.parse
import urllib.request


DEFAULT_TOKENIZER_DIR = "/home/g0/strata-v100/terminal/tools"
DEFAULT_TOKENIZER_GGUF = "/models/qwen3-embedding-4b/Qwen3-Embedding-4B-Q4_K_M.gguf"

PREFERRED_TOKENS = 500
MODEL_LOOKAHEAD_TOKENS = 1200
HARD_MAX_SHARD_TOKENS = 3072

_llm_calls = 0

system_prompt = """You will receive a Markdown document in units identified by 'ID XXXX: <text>'.

Choose a natural semantic breakpoint: return the ID of the first unit in the next group, not the first ID shown. Aim for groups of at most 500 tokens without cutting mechanically at 500. Keep each complete Markdown table row together, and group only related adjacent rows. Keep a table header and its separator with the first data row when possible; never duplicate a header.

Output only: Answer: ID XXXX"""


def trace(event, **metadata):
    fd = os.environ.get("LUMBERCHUNKER_TRACE_FD")
    if fd is None:
        return
    try:
        os.write(int(fd), (json.dumps({"source": "splitter", "event": event, **metadata}) + "\n").encode("utf-8"))
    except (ValueError, OverflowError, OSError):
        pass


def valid(data, source):
    try:
        end = 0
        for line in data.splitlines():
            row = json.loads(line)
            start, stop, text = row["byte_start"], row["byte_end"], row["text"]
            if (
                type(start) is not int
                or type(stop) is not int
                or not isinstance(text, str)
                or start != end
                or stop <= start
                or stop > len(source)
                or text.encode("utf-8") != source[start:stop]
            ):
                return False
            end = stop
        return end == len(source)
    except (ValueError, TypeError, KeyError, UnicodeError):
        return False


def paragraphs(source):
    """Return byte offsets for Markdown units, keeping headings and fenced blocks whole."""
    lines = source.splitlines(keepends=True)
    spans = []
    start = 0
    offset = 0
    fence = None
    heading_pending = False
    table = None
    for index, line in enumerate(lines):
        heading_line = line[3:] if offset == 0 and line.startswith(b"\xef\xbb\xbf") else line
        heading = fence is None and re.match(rb" {0,3}#{1,6}(?=[ \t\r\n]|$)", heading_line)
        stripped = line.lstrip(b" \t")
        marker = re.match(rb"(`{3,}|~{3,})", stripped)
        if fence is None and marker:
            fence = (marker.group(1)[:1], len(marker.group(1)))
        # shortcut: only labeled bare or inline-info triple-backtick openers.
        elif fence is None and re.fullmatch(
            rb"(?: {0,3}(?:[^ \t\r\n`][^`\r\n]*)?(?::|\xef\xbc\x9a)[ \t]*```[ \t]*"
            rb"| {0,3}[^ \t`\r\n][^`\r\n]*?```[A-Za-z][A-Za-z0-9_+.-]{0,15}[ \t]*)",
            line.rstrip(b"\r\n"),
        ):
            fence = (b"`", 3)
        elif fence is not None and marker and marker.group(1)[:1] == fence[0] and len(marker.group(1)) >= fence[1]:
            fence = None
        blank = not line.strip()
        end = offset + len(line)
        if fence is not None or marker:
            table = None
        elif table == "separator":
            table = "rows"
        elif table == "rows" and not heading and b"|" in line and not blank:
            if start < offset:
                spans.append((start, offset))
            start = offset
        elif (
            not heading
            and b"|" in line
            and index + 1 < len(lines)
            and b"|" in lines[index + 1]
            and re.fullmatch(
                rb" {0,3}\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*",
                lines[index + 1].rstrip(b"\r\n"),
            )
        ):
            table = "separator"
        else:
            table = None
        if heading:
            if not heading_pending:
                if start < offset:
                    spans.append((start, offset))
                start = offset
            heading_pending = True
        elif not blank:
            heading_pending = False
        elif fence is None and not heading_pending:
            if start < offset:
                spans.append((start, offset))
            start = end
        offset = end
    if start < len(source):
        spans.append((start, len(source)))
    # Prefix/suffix blank lines belong to neighboring spans so source coverage stays exact.
    if spans:
        starts = [span[0] for span in spans]
        starts[0] = 0
        spans = [
            (start, starts[index + 1] if index + 1 < len(starts) else len(source))
            for index, start in enumerate(starts)
        ]
    elif source:
        spans = [(0, len(source))]
    return spans


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        return None


def ask_local(prompt, endpoint, model, api_key):
    global _llm_calls
    _llm_calls += 1
    payload = json.dumps(
        {
            "model": model,
            "temperature": 0.1,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": prompt},
            ],
        }
    ).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    request = urllib.request.Request(endpoint.rstrip("/") + "/chat/completions", data=payload, headers=headers)
    response_received = False
    try:
        opener = urllib.request.build_opener(NoRedirectHandler)
        trace("http_attempt")
        with opener.open(request, timeout=120) as response:
            response_received = True
            trace("http_response", status=response.status)
            result = json.load(response)
    except Exception as exc:
        if not response_received:
            if isinstance(exc, urllib.error.HTTPError):
                trace("http_error", status=exc.code)
            else:
                trace("http_error", reason="transport_error")
        raise RuntimeError(f"Local model request failed: {exc}") from exc
    try:
        return result["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError) as exc:
        raise RuntimeError("Local model returned an invalid chat-completions response") from exc


def select_boundary(source, spans, ids, start, end, count_tokens, endpoint, model, reselect=False):
    trace("window", count=end - start, start=start, end_exclusive=end, reselect=reselect)
    byte_start, byte_end = spans[start][0], spans[end - 1][1]
    counts = []
    for index in range(start + 1, end):
        cut = spans[index][0]
        before = count_tokens(source[byte_start:cut].decode("utf-8"))
        after = count_tokens(source[cut:byte_end].decode("utf-8"))
        counts.append(f"Before ID {index}: {before} tokens; from ID {index} to window end: {after} tokens")
    prompt = (
        system_prompt
        + "\nOriginal-slice token counts within this window:\n"
        + "\n".join(counts)
        + "\nDocument:\n"
        + "\n".join(ids[start:end])
    )
    if reselect:
        prompt += "\nReselect one natural breakpoint so both resulting groups have at most 500 tokens."
    for attempt in range(1, 3):
        attempt_prompt = prompt
        if attempt == 2:
            attempt_prompt += (
                f"\nChoose exactly one ID within the inclusive range {start + 1} through "
                f"{end - 1}; the first is not a cut; answer Answer: ID N only."
            )
        response = ask_local(attempt_prompt, endpoint, model, os.environ.get("OPENAI_API_KEY"))
        match = re.search(r"Answer: ID (\w+)", response) if isinstance(response, str) else None
        if not match or not match.group(1).isdigit():
            reason = "invalid_format"
        else:
            try:
                boundary = int(match.group(1))
            except ValueError:
                reason = "invalid_format"
            else:
                reason = "out_of_range" if boundary <= start or boundary >= end else None
        if reason is None:
            trace("cut_accepted", id=boundary, attempt=attempt)
            return boundary
        rejected = {"rejected_id": boundary} if reason == "out_of_range" and -(2**31) <= boundary < 2**31 else {}
        trace(
            "cut_invalid",
            reason=reason,
            attempt=attempt,
            allowed_min=start + 1,
            allowed_max=end - 1,
            **rejected,
        )
        if attempt == 1:
            trace("retry", attempt=2)
    raise RuntimeError("Local model returned invalid cut answers")


def _verify_coverage(source, ranges):
    reconstructed = b"".join(item["text"].encode("utf-8") for item in ranges)
    if (
        reconstructed != source
        or not ranges
        or ranges[0]["byte_start"] != 0
        or ranges[-1]["byte_end"] != len(source)
        or any(item["byte_start"] >= item["byte_end"] for item in ranges)
        or any(left["byte_end"] != right["byte_start"] for left, right in zip(ranges, ranges[1:]))
    ):
        raise RuntimeError("Output ranges do not exactly cover the source")


def _split_long_line(line_bytes, byte_offset, count_tokens, hard_max):
    text = line_bytes.decode("utf-8")
    n = len(text)
    out = []
    pos = 0
    cursor = byte_offset
    while pos < n:
        if count_tokens(text[pos:]) <= hard_max:
            end = n
        else:
            lo, hi = 1, n - pos
            while lo + 1 < hi:
                mid = (lo + hi) // 2
                if count_tokens(text[pos : pos + mid]) <= hard_max:
                    lo = mid
                else:
                    hi = mid
            max_end = pos + lo
            min_pref = pos + (max_end - pos) // 2
            end = max_end
            esc_nl = text.rfind("\\n", min_pref, max_end)
            if esc_nl != -1 and esc_nl + 2 > pos and count_tokens(text[pos : esc_nl + 2]) <= hard_max:
                end = esc_nl + 2
            else:
                for ws in range(max_end - 1, min_pref - 1, -1):
                    if text[ws].isspace():
                        if ws + 1 > pos and count_tokens(text[pos : ws + 1]) <= hard_max:
                            end = ws + 1
                        break
        piece = text[pos:end]
        piece_len = len(piece.encode("utf-8"))
        out.append({"byte_start": cursor, "byte_end": cursor + piece_len, "text": piece})
        cursor += piece_len
        pos = end
    return out


def enforce_hard_cap(source, ranges, count_tokens, hard_max=HARD_MAX_SHARD_TOKENS):
    result = []
    for item in ranges:
        if count_tokens(item["text"]) <= hard_max:
            result.append(item)
            continue
        start, stop = item["byte_start"], item["byte_end"]
        lines = source[start:stop].splitlines(keepends=True)
        offsets = [start]
        for line in lines:
            offsets.append(offsets[-1] + len(line))
        i = 0
        while i < len(lines):
            line_start, line_end = offsets[i], offsets[i + 1]
            line_bytes = source[line_start:line_end]
            line_tokens = count_tokens(line_bytes.decode("utf-8"))
            if line_tokens > hard_max:
                trace("hard_cap_intraline", byte_start=line_start, byte_end=line_end, tokens=line_tokens, hard_max=hard_max)
                print(
                    f"WARNING: splitting single physical line over {hard_max} tokens intra-line; "
                    f"bytes [{line_start}, {line_end}): {line_tokens} tokens",
                    file=sys.stderr,
                )
                result.extend(_split_long_line(line_bytes, line_start, count_tokens, hard_max))
                i += 1
                continue
            lo, hi = i + 1, len(lines)
            if count_tokens(source[line_start : offsets[hi]].decode("utf-8")) <= hard_max:
                lo = hi
            else:
                while lo + 1 < hi:
                    mid = (lo + hi) // 2
                    if count_tokens(source[line_start : offsets[mid]].decode("utf-8")) <= hard_max:
                        lo = mid
                    else:
                        hi = mid
            chunk_end = offsets[lo]
            result.append(
                {
                    "byte_start": line_start,
                    "byte_end": chunk_end,
                    "text": source[line_start:chunk_end].decode("utf-8"),
                }
            )
            i = lo
    return result


def segment(source, count_tokens, endpoint, model):
    spans = paragraphs(source)
    trace("parsed_units", count=len(spans))
    if not spans:
        raise RuntimeError("input contains no paragraphs")
    ids = [f"ID {index}: {source[start:end].decode('utf-8')}" for index, (start, end) in enumerate(spans)]

    def measure(start, end):
        byte_start, byte_end = spans[start][0], spans[end - 1][1]
        return byte_start, byte_end, count_tokens(source[byte_start:byte_end].decode("utf-8"))

    def fail(start, end, tokens, reason):
        trace("oversized_span", byte_start=start, byte_end=end, tokens=tokens, target=PREFERRED_TOKENS, reason=reason)
        raise RuntimeError(
            f"Unresolved oversized span bytes [{start}, {end}): {tokens} tokens "
            f"(target {PREFERRED_TOKENS}); {reason}"
        )

    def warn(start, end, tokens, reason):
        trace("oversized_span", byte_start=start, byte_end=end, tokens=tokens, target=PREFERRED_TOKENS, reason=reason)
        print(
            f"WARNING: unaccepted trial candidate pending manual audit; bytes "
            f"[{start}, {end}): {tokens} tokens (target {PREFERRED_TOKENS}); {reason}",
            file=sys.stderr,
        )

    boundaries = []
    chunk_number = 0
    while True:
        byte_start, byte_end, remaining_tokens = measure(chunk_number, len(ids))
        if remaining_tokens <= PREFERRED_TOKENS or chunk_number + 1 == len(ids):
            trace("model_skipped", reason="tail", remaining=len(ids) - chunk_number)
            boundaries.append(len(ids))
            break
        window_end = chunk_number + 1
        # Include the crossing unit so its natural boundary is still available to the model.
        while window_end < len(ids):
            window_end += 1
            if count_tokens("\n".join(ids[chunk_number:window_end])) >= MODEL_LOOKAHEAD_TOKENS:
                break
        try:
            boundary = select_boundary(source, spans, ids, chunk_number, window_end, count_tokens, endpoint, model)
        except RuntimeError as exc:
            fail(byte_start, byte_end, remaining_tokens, f"no valid semantic cut: {exc}")
        boundaries.append(boundary)
        chunk_number = boundary

    checked = []
    start = 0
    for end in boundaries:
        byte_start, byte_end, tokens = measure(start, end)
        if tokens <= PREFERRED_TOKENS:
            checked.append(end)
        elif end - start < 2:
            warn(byte_start, byte_end, tokens, "no candidate boundary for semantic reselection")
            checked.append(end)
        else:
            try:
                cut = select_boundary(source, spans, ids, start, end, count_tokens, endpoint, model, reselect=True)
            except RuntimeError as exc:
                fail(byte_start, byte_end, tokens, f"semantic reselection failed: {exc}")
            for sub_start, sub_end in ((start, cut), (cut, end)):
                sub_byte_start, sub_byte_end, sub_tokens = measure(sub_start, sub_end)
                if sub_tokens > PREFERRED_TOKENS:
                    warn(sub_byte_start, sub_byte_end, sub_tokens, "still over target after semantic reselection")
            checked.extend((cut, end))
        start = end

    ranges = []
    start = 0
    for end in checked:
        byte_start, byte_end = spans[start][0], spans[end - 1][1]
        ranges.append(
            {
                "byte_start": byte_start,
                "byte_end": byte_end,
                "text": source[byte_start:byte_end].decode("utf-8"),
            }
        )
        start = end
    _verify_coverage(source, ranges)
    if any(
        item["byte_start"] <= 0
        or source[item["byte_start"] - 1] not in (10, 13)
        or source[item["byte_start"] - 1 : item["byte_start"] + 1] == b"\r\n"
        for item in ranges[1:]
    ):
        raise RuntimeError("Output ranges cut through a source line")
    ranges = enforce_hard_cap(source, ranges, count_tokens)
    _verify_coverage(source, ranges)
    reconstructed = b"".join(item["text"].encode("utf-8") for item in ranges)
    trace(
        "output",
        chunks=len(ranges),
        reconstructed=(reconstructed == source),
        covers_source=(bool(ranges) and ranges[0]["byte_start"] == 0 and ranges[-1]["byte_end"] == len(source)),
    )
    return ranges


def load_tokenizer():
    tokenizer_dir = os.environ.get("STRATA_TOKENIZER_DIR", DEFAULT_TOKENIZER_DIR)
    if tokenizer_dir and tokenizer_dir not in sys.path:
        sys.path.insert(0, tokenizer_dir)
    gguf_path = os.environ.get("STRATA_TOKENIZER_GGUF", DEFAULT_TOKENIZER_GGUF)
    from strata_tokenizer import Tokenizer

    return Tokenizer.from_gguf(gguf_path)


def validate_loopback_endpoint(parser):
    endpoint = os.environ.get("OPENAI_BASE_URL", "http://127.0.0.1:8080/v1")
    model = os.environ.get("OPENAI_MODEL")
    if not model:
        parser.error("OPENAI_MODEL must name the local model")
    parsed = urllib.parse.urlparse(endpoint)
    if (
        parsed.scheme != "http"
        or parsed.hostname not in {"127.0.0.1", "localhost", "::1"}
        or parsed.username
        or parsed.password
    ):
        parser.error("OPENAI_BASE_URL must use an HTTP loopback host without credentials")
    return endpoint, model


def atomic_write_bytes(dest: Path, data: bytes):
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(f"{dest.name}.{os.getpid()}.tmp")
    try:
        with tmp.open("wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, dest)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def run_dry_count(manifest_path: Path, tokenizer):
    for raw_line in manifest_path.read_text(encoding="utf-8").splitlines():
        if not raw_line.strip():
            continue
        job = json.loads(raw_line)
        source_path = job["source_path"]
        source = Path(job["source_file"]).read_bytes()
        if len(source) == 0:
            row = {"source_path": source_path, "bytes": 0, "tokens": 0, "needs_llm": False, "status": "empty"}
        else:
            text = source.decode("utf-8")
            tokens = len(tokenizer.encode(text))
            row = {
                "source_path": source_path,
                "bytes": len(source),
                "tokens": tokens,
                "needs_llm": tokens > PREFERRED_TOKENS,
                "status": "ok",
            }
        sys.stdout.write(json.dumps(row, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 0


def run_batch(manifest_path: Path, tokenizer, endpoint: str, model: str):
    global _llm_calls
    count_tokens = lambda text: len(tokenizer.encode(text))
    had_failure = False
    for raw_line in manifest_path.read_text(encoding="utf-8").splitlines():
        if not raw_line.strip():
            continue
        job = json.loads(raw_line)
        source_path = job["source_path"]
        source_file = Path(job["source_file"])
        output_file = Path(job["output_file"])
        try:
            source = source_file.read_bytes()
            source.decode("utf-8")
            if len(source) == 0:
                row = {"source_path": source_path, "status": "empty", "shards": 0, "llm_calls": 0}
            elif output_file.exists():
                existing = output_file.read_bytes()
                if valid(existing, source):
                    row = {
                        "source_path": source_path,
                        "status": "cached",
                        "shards": len(existing.splitlines()),
                        "llm_calls": 0,
                    }
                else:
                    _llm_calls = 0
                    ranges = segment(source, count_tokens, endpoint, model)
                    payload = b"".join((json.dumps(item, ensure_ascii=False) + "\n").encode("utf-8") for item in ranges)
                    if not valid(payload, source):
                        raise RuntimeError("Serialized JSONL failed byte validation")
                    atomic_write_bytes(output_file, payload)
                    row = {"source_path": source_path, "status": "ok", "shards": len(ranges), "llm_calls": _llm_calls}
            else:
                _llm_calls = 0
                ranges = segment(source, count_tokens, endpoint, model)
                payload = b"".join((json.dumps(item, ensure_ascii=False) + "\n").encode("utf-8") for item in ranges)
                if not valid(payload, source):
                    raise RuntimeError("Serialized JSONL failed byte validation")
                atomic_write_bytes(output_file, payload)
                row = {"source_path": source_path, "status": "ok", "shards": len(ranges), "llm_calls": _llm_calls}
        except Exception as exc:
            had_failure = True
            row = {"source_path": source_path, "status": "failed", "error": str(exc)}
        sys.stdout.write(json.dumps(row, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 1 if had_failure else 0


def run_resplit_dry(manifest_path: Path, tokenizer, max_span_tokens: int):
    count_tokens = lambda text: len(tokenizer.encode(text))
    had_invalid = False
    for raw_line in manifest_path.read_text(encoding="utf-8").splitlines():
        if not raw_line.strip():
            continue
        job = json.loads(raw_line)
        source_path = job["source_path"]
        try:
            source = Path(job["source_file"]).read_bytes()
            source.decode("utf-8")
            if len(source) == 0:
                row = {
                    "source_path": source_path,
                    "status": "empty",
                    "total_shards": 0,
                    "over_spans": 0,
                    "max_tokens": 0,
                    "over_tokens": 0,
                }
            else:
                input_bytes = Path(job["input_jsonl"]).read_bytes()
                if not valid(input_bytes, source):
                    had_invalid = True
                    row = {
                        "source_path": source_path,
                        "status": "invalid",
                        "total_shards": 0,
                        "over_spans": 0,
                        "max_tokens": 0,
                        "over_tokens": 0,
                        "error": "input_jsonl failed byte validation",
                    }
                else:
                    rows = [json.loads(line) for line in input_bytes.splitlines()]
                    counts = [count_tokens(item["text"]) for item in rows]
                    over = [c for c in counts if c > max_span_tokens]
                    row = {
                        "source_path": source_path,
                        "status": "ok",
                        "total_shards": len(rows),
                        "over_spans": len(over),
                        "max_tokens": max(counts) if counts else 0,
                        "over_tokens": sum(over),
                    }
        except Exception as exc:
            had_invalid = True
            row = {
                "source_path": source_path,
                "status": "invalid",
                "total_shards": 0,
                "over_spans": 0,
                "max_tokens": 0,
                "over_tokens": 0,
                "error": str(exc),
            }
        sys.stdout.write(json.dumps(row, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 1 if had_invalid else 0


def run_resplit(manifest_path: Path, tokenizer, endpoint: str, model: str, max_span_tokens: int, force: bool = False):
    global _llm_calls
    count_tokens = lambda text: len(tokenizer.encode(text))
    had_failure = False
    for raw_line in manifest_path.read_text(encoding="utf-8").splitlines():
        if not raw_line.strip():
            continue
        job = json.loads(raw_line)
        source_path = job["source_path"]
        _llm_calls = 0
        try:
            source = Path(job["source_file"]).read_bytes()
            source.decode("utf-8")
            if len(source) == 0:
                row = {
                    "source_path": source_path,
                    "status": "empty",
                    "shards": 0,
                    "resplit_spans": 0,
                    "llm_calls": 0,
                    "max_tokens_before": 0,
                    "max_tokens_after": 0,
                }
            else:
                output_file = Path(job["output_file"])
                existing = output_file.read_bytes() if not force and output_file.exists() else None
                if existing is not None and valid(existing, source):
                    row = {
                        "source_path": source_path,
                        "status": "cached",
                        "shards": len(existing.splitlines()),
                        "resplit_spans": 0,
                        "llm_calls": 0,
                    }
                else:
                    input_bytes = Path(job["input_jsonl"]).read_bytes()
                    if not valid(input_bytes, source):
                        raise RuntimeError("input_jsonl failed byte validation")
                    original_lines = input_bytes.splitlines(keepends=True)
                    rows = [json.loads(line) for line in original_lines]
                    counts = [count_tokens(item["text"]) for item in rows]
                    max_before = max(counts) if counts else 0
                    oversized = {i for i, c in enumerate(counts) if c > max_span_tokens}
                    if not oversized:
                        atomic_write_bytes(output_file, input_bytes)
                        row = {
                            "source_path": source_path,
                            "status": "copied",
                            "shards": len(rows),
                            "resplit_spans": 0,
                            "llm_calls": 0,
                            "max_tokens_before": max_before,
                            "max_tokens_after": max_before,
                        }
                    else:
                        assembled = []
                        after_counts = []
                        for idx, line in enumerate(original_lines):
                            if idx in oversized:
                                start, stop = rows[idx]["byte_start"], rows[idx]["byte_end"]
                                sub_ranges = segment(source[start:stop], count_tokens, endpoint, model)
                                for item in sub_ranges:
                                    shifted = {
                                        "byte_start": start + item["byte_start"],
                                        "byte_end": start + item["byte_end"],
                                        "text": item["text"],
                                    }
                                    assembled.append((json.dumps(shifted, ensure_ascii=False) + "\n").encode("utf-8"))
                                    after_counts.append(count_tokens(item["text"]))
                            else:
                                assembled.append(line)
                                after_counts.append(counts[idx])
                        payload = b"".join(assembled)
                        if not valid(payload, source):
                            raise RuntimeError("Resplit JSONL failed byte validation")
                        atomic_write_bytes(output_file, payload)
                        row = {
                            "source_path": source_path,
                            "status": "resplit",
                            "shards": len(assembled),
                            "resplit_spans": len(oversized),
                            "llm_calls": _llm_calls,
                            "max_tokens_before": max_before,
                            "max_tokens_after": max(after_counts) if after_counts else 0,
                        }
        except Exception as exc:
            had_failure = True
            row = {
                "source_path": source_path,
                "status": "failed",
                "shards": 0,
                "resplit_spans": 0,
                "llm_calls": _llm_calls,
                "error": str(exc),
            }
        sys.stdout.write(json.dumps(row, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 1 if had_failure else 0


def main(argv=None):
    parser = argparse.ArgumentParser(description="Segment UTF-8 Markdown files using a local OpenAI-compatible endpoint.")
    parser.add_argument("input", nargs="?", help="Local UTF-8 Markdown file (single-file mode)")
    parser.add_argument("--batch-jsonl", type=Path, help="JSONL manifest for batch segmentation")
    parser.add_argument("--dry-run-count", type=Path, help="JSONL manifest for token-only dry-run count")
    parser.add_argument("--resplit-jsonl", type=Path, help="JSONL manifest for localized span resplitting")
    parser.add_argument("--max-span-tokens", type=int, default=1000, help="Max token threshold per span (default: 1000)")
    parser.add_argument("--dry-run", action="store_true", help="Inspect spans without calling the LLM (--resplit-jsonl)")
    parser.add_argument("--force", action="store_true", help="Ignore existing valid output files (--resplit-jsonl)")
    args = parser.parse_args(argv)

    modes = sum(bool(x) for x in (args.input, args.batch_jsonl, args.dry_run_count, args.resplit_jsonl))
    if modes != 1:
        parser.error("Specify exactly one of <input>, --batch-jsonl <file>, --dry-run-count <file>, or --resplit-jsonl <file>")
    if args.max_span_tokens <= 0:
        parser.error("--max-span-tokens must be > 0")
    if (args.dry_run or args.force) and args.resplit_jsonl is None:
        parser.error("--dry-run and --force are only valid with --resplit-jsonl")

    if args.dry_run_count is not None:
        tokenizer = load_tokenizer()
        return run_dry_count(args.dry_run_count, tokenizer)

    if args.resplit_jsonl is not None and args.dry_run:
        tokenizer = load_tokenizer()
        return run_resplit_dry(args.resplit_jsonl, tokenizer, args.max_span_tokens)

    endpoint, model = validate_loopback_endpoint(parser)
    tokenizer = load_tokenizer()

    if args.resplit_jsonl is not None:
        return run_resplit(args.resplit_jsonl, tokenizer, endpoint, model, args.max_span_tokens, force=args.force)

    if args.batch_jsonl is not None:
        return run_batch(args.batch_jsonl, tokenizer, endpoint, model)

    with open(args.input, "rb") as source_file:
        source = source_file.read()
    try:
        source.decode("utf-8")
    except UnicodeDecodeError as exc:
        parser.error(f"input is not UTF-8: {exc}")
    ranges = segment(source, lambda text: len(tokenizer.encode(text)), endpoint, model)
    for item in ranges:
        sys.stdout.buffer.write((json.dumps(item, ensure_ascii=False) + "\n").encode("utf-8"))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
