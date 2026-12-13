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
MIN_SHARD_TOKENS = 80
MODEL_LOOKAHEAD_TOKENS = 1200
HARD_MAX_SHARD_TOKENS = 800

_llm_calls = 0

system_prompt = """You will receive a Markdown document in units identified by 'ID XXXX: <text>'.

Choose a natural semantic breakpoint: return the ID of the first unit in the next group, not the first ID shown. Aim for groups of at most 500 tokens without cutting mechanically at 500. Keep headings, short intro/lead-in lines (such as lines ending with ':' or '：'), and opening wrappers together with the content they introduce. Avoid creating tiny orphan fragments (such as a single short line, closing tag, or lone trailing table row); slightly exceeding 500 tokens is better than isolating a tiny fragment. Keep each complete Markdown table row together, and group related adjacent list items or table rows. Keep a table header and its separator with the first data row when possible; never duplicate a header.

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


_THEMATIC_BREAK_RE = re.compile(rb"^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$")
_HTML_COMMENT_RE = re.compile(rb"^ {0,3}<!--[\s\S]*?-->(?:[ \t]*\r?\n[ \t]*<!--[\s\S]*?-->)*[ \t]*$")
_HTML_CLOSE_TAG_RE = re.compile(rb"^ {0,3}</[A-Za-z][A-Za-z0-9:-]*>[ \t]*$")
_HTML_OPEN_WRAPPER_RE = re.compile(
    rb"^ {0,3}<(?:div|details|summary|section|figure|center|aside)\b[^>\r\n]*>(?:[^\r\n]*</summary>)?[ \t]*$",
    re.IGNORECASE,
)
_HEADING_START_RE = re.compile(rb"^ {0,3}#{1,6}(?=[ \t\r\n]|$)")
_LIST_OR_QUOTE_START_RE = re.compile(rb"^ {0,3}(?:[-*+] |\d+[.)] |>)")
_COLON_LEADIN_ENDINGS = (b":", "：".encode("utf-8"), b":**", "：**".encode("utf-8"), b"**:", "**：".encode("utf-8"))
_BLOCKQUOTE_PREFIX_RE = re.compile(rb"^(?: {0,3}>[ \t]?)+")
_LIST_ITEM_INDENT_RE = re.compile(rb"^( *)(?:[-*+] |\d+[.)] )")
_HTML_TR_START_RE = re.compile(rb"^[ \t]*<tr\b", re.IGNORECASE)


def _step_fence(fence, raw_no_nl, allow_labeled_shortcut=False):
    bq_match = _BLOCKQUOTE_PREFIX_RE.match(raw_no_nl)
    quote_depth = raw_no_nl[: bq_match.end()].count(b">") if bq_match else 0
    inner = raw_no_nl[bq_match.end() :] if bq_match else raw_no_nl
    if fence is not None and fence[0] > 0 and quote_depth < fence[0]:
        fence = None
    inner_stripped = inner.lstrip(b" \t")
    marker = re.match(rb"(`{3,}|~{3,})", inner_stripped)
    if fence is None and marker:
        rest = inner_stripped[marker.end() :]
        # CommonMark §4.5: backtick fence info strings cannot contain backticks.
        if marker.group(1)[:1] == b"~" or b"`" not in rest:
            fence = (quote_depth, marker.group(1)[:1], len(marker.group(1)))
    elif (
        fence is None
        and allow_labeled_shortcut
        and quote_depth == 0
        and re.fullmatch(
            rb"(?: {0,3}(?:[^ \t\r\n`][^`\r\n]*)?(?::|\xef\xbc\x9a)[ \t]*```[ \t]*"
            rb"| {0,3}[^ \t`\r\n][^`\r\n]*?```[A-Za-z][A-Za-z0-9_+.-]{0,15}[ \t]*)",
            raw_no_nl,
        )
    ):
        fence = (0, b"`", 3)
    elif (
        fence is not None
        and quote_depth == fence[0]
        and marker
        and marker.group(1)[:1] == fence[1]
        and len(marker.group(1)) >= fence[2]
        and not inner_stripped[marker.end() :].strip()
    ):
        fence = None
    return fence, marker


def _is_short_colon_leadin(span_bytes: bytes) -> bool:
    stripped = span_bytes.strip()
    if not stripped or len(stripped) > 180 or b"```" in stripped or b"~~~" in stripped or b"|" in stripped:
        return False
    nonblank = [line for line in stripped.splitlines() if line.strip()]
    if not (1 <= len(nonblank) <= 2):
        return False
    if _LIST_OR_QUOTE_START_RE.match(nonblank[0]):
        return False
    return nonblank[-1].rstrip().endswith(_COLON_LEADIN_ENDINGS)


def _merge_structural_spans(source: bytes, spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    if len(spans) <= 1:
        return spans

    # Pass 1 (left-to-right): attach thematic breaks and closing HTML tags to the preceding unit.
    merged: list[tuple[int, int]] = []
    for start, end in spans:
        stripped = source[start:end].strip()
        if merged and (_THEMATIC_BREAK_RE.fullmatch(stripped) or _HTML_CLOSE_TAG_RE.fullmatch(stripped)):
            prev_start, _ = merged[-1]
            merged[-1] = (prev_start, end)
        else:
            merged.append((start, end))

    # Pass 2 (right-to-left): attach comments, opening wrappers, leading breaks/closes, and colon lead-ins to next.
    out: list[tuple[int, int]] = []
    for start, end in reversed(merged):
        span_bytes = source[start:end]
        stripped = span_bytes.strip()
        is_colon = _is_short_colon_leadin(span_bytes)
        is_structural = bool(
            _HTML_COMMENT_RE.fullmatch(stripped)
            or _HTML_OPEN_WRAPPER_RE.fullmatch(stripped)
            or _THEMATIC_BREAK_RE.fullmatch(stripped)
            or _HTML_CLOSE_TAG_RE.fullmatch(stripped)
            or is_colon
        )
        if out and is_structural:
            next_start, next_end = out[-1]
            if not is_colon or not _HEADING_START_RE.match(source[next_start:next_end].lstrip()):
                out[-1] = (start, next_end)
                continue
        out.append((start, end))

    result = list(reversed(out))

    # Pass 3: attach any EOF comment or opening wrapper back onto the preceding unit.
    if len(result) >= 2:
        last_stripped = source[result[-1][0] : result[-1][1]].strip()
        if _HTML_COMMENT_RE.fullmatch(last_stripped) or _HTML_OPEN_WRAPPER_RE.fullmatch(last_stripped):
            prev_start, _ = result[-2]
            result[-2] = (prev_start, result[-1][1])
            result.pop()

    return result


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
        raw_no_nl = line.rstrip(b"\r\n")
        fence, marker = _step_fence(fence, raw_no_nl, allow_labeled_shortcut=True)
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
                rb" {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*",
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
            if not (
                fence is None
                and heading_pending
                and (_HTML_COMMENT_RE.fullmatch(raw_no_nl) or _HTML_OPEN_WRAPPER_RE.fullmatch(raw_no_nl))
            ):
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
        spans = _merge_structural_spans(source, spans)
    elif source:
        spans = [(0, len(source))]
    return spans


def _expand_oversized_spans(source: bytes, spans: list[tuple[int, int]], count_tokens, max_unit_tokens: int = PREFERRED_TOKENS) -> list[tuple[int, int]]:
    expanded: list[tuple[int, int]] = []
    for start, end in spans:
        chunk = source[start:end]
        if count_tokens(chunk.decode("utf-8")) <= max_unit_tokens:
            expanded.append((start, end))
            continue
        lines = chunk.splitlines(keepends=True)
        if len(lines) <= 1:
            expanded.append((start, end))
            continue
        offsets = [start]
        for line in lines:
            offsets.append(offsets[-1] + len(line))

        min_indent = None
        fence = None
        for line in lines:
            fence, _ = _step_fence(fence, line.rstrip(b"\r\n"), allow_labeled_shortcut=True)
            if fence is not None:
                continue
            m = _LIST_ITEM_INDENT_RE.match(line)
            if m:
                ind = len(m.group(1))
                if min_indent is None or ind < min_indent:
                    min_indent = ind

        split_indices: list[int] = []
        if min_indent is not None:
            fence = None
            for idx, line in enumerate(lines):
                fence, _ = _step_fence(fence, line.rstrip(b"\r\n"), allow_labeled_shortcut=True)
                if fence is not None:
                    continue
                m = _LIST_ITEM_INDENT_RE.match(line)
                if m and len(m.group(1)) == min_indent:
                    split_indices.append(idx)

        if len(split_indices) < 2:
            split_indices = []
            fence = None
            for idx, line in enumerate(lines):
                fence, _ = _step_fence(fence, line.rstrip(b"\r\n"), allow_labeled_shortcut=True)
                if fence is not None:
                    continue
                if _HTML_TR_START_RE.match(line):
                    split_indices.append(idx)

        if len(split_indices) >= 2:
            cuts = [start] + [offsets[idx] for idx in split_indices[1:]] + [end]
            for a, b in zip(cuts, cuts[1:]):
                expanded.append((a, b))
        else:
            expanded.append((start, end))
    return expanded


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


def select_boundary(
    source,
    spans,
    ids,
    start,
    end,
    count_tokens,
    endpoint,
    model,
    reselect=False,
    allowed_min=None,
    allowed_max=None,
):
    if allowed_min is None:
        allowed_min = start + 1
    if allowed_max is None:
        allowed_max = end - 1
    trace("window", count=end - start, start=start, end_exclusive=end, reselect=reselect)
    byte_start, byte_end = spans[start][0], spans[end - 1][1]
    counts = []
    for index in range(allowed_min, allowed_max + 1):
        cut = spans[index][0]
        before = count_tokens(source[byte_start:cut].decode("utf-8"))
        after = count_tokens(source[cut:byte_end].decode("utf-8"))
        counts.append(f"Before ID {index}: {before} tokens; from ID {index} to window end: {after} tokens")
    prompt = (
        system_prompt
        + f"\nAllowed breakpoint IDs (inclusive): {allowed_min} through {allowed_max}."
        + "\nOriginal-slice token counts within this window:\n"
        + "\n".join(counts)
        + "\nDocument:\n"
        + "\n".join(ids[start:end])
    )
    if reselect:
        prompt += "\nReselect one natural breakpoint so both resulting groups have at most 500 tokens."
    last_out_of_range = None
    for attempt in range(1, 3):
        attempt_prompt = prompt
        if attempt == 2:
            if last_out_of_range is not None:
                attempt_prompt += (
                    f"\nID {last_out_of_range} is outside the allowed range. "
                    f"Choose exactly one ID within the inclusive range {allowed_min} through "
                    f"{allowed_max}; answer Answer: ID N only."
                )
            else:
                attempt_prompt += (
                    f"\nChoose exactly one ID within the inclusive range {allowed_min} through "
                    f"{allowed_max}; the first is not a cut; answer Answer: ID N only."
                )
        response = ask_local(attempt_prompt, endpoint, model, os.environ.get("OPENAI_API_KEY"))
        match = re.search(r"Answer: ID (\w+)", response) if isinstance(response, str) else None
        if not match or not match.group(1).isdigit():
            reason = "invalid_format"
            last_out_of_range = None
        else:
            try:
                boundary = int(match.group(1))
            except ValueError:
                reason = "invalid_format"
                last_out_of_range = None
            else:
                reason = "out_of_range" if boundary < allowed_min or boundary > allowed_max else None
                last_out_of_range = boundary if reason == "out_of_range" else None
        if reason is None:
            trace("cut_accepted", id=boundary, attempt=attempt)
            return boundary
        rejected = {"rejected_id": boundary} if reason == "out_of_range" and -(2**31) <= boundary < 2**31 else {}
        trace(
            "cut_invalid",
            reason=reason,
            attempt=attempt,
            allowed_min=allowed_min,
            allowed_max=allowed_max,
            **rejected,
        )
        if attempt == 1:
            trace("retry", attempt=2)
    if last_out_of_range is not None:
        clamped = min(max(last_out_of_range, allowed_min), allowed_max)
        trace(
            "cut_clamped",
            requested=last_out_of_range,
            clamped=clamped,
            allowed_min=allowed_min,
            allowed_max=allowed_max,
        )
        return clamped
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
        rem = count_tokens(text[pos:])
        if rem <= hard_max:
            end = n
        else:
            k = (rem + hard_max - 1) // hard_max
            target = (rem + k - 1) // k
            lo, hi = 1, n - pos
            while lo + 1 < hi:
                mid = (lo + hi) // 2
                if count_tokens(text[pos : pos + mid]) <= hard_max:
                    lo = mid
                else:
                    hi = mid
            max_end = pos + lo
            if count_tokens(text[pos:max_end]) <= target:
                target_end = max_end
            else:
                lo_t, hi_t = 1, max_end - pos
                while lo_t + 1 < hi_t:
                    mid = (lo_t + hi_t) // 2
                    if count_tokens(text[pos : pos + mid]) <= target:
                        lo_t = mid
                    else:
                        hi_t = mid
                target_end = min(max_end, max(pos + 1, pos + lo_t))

            span = target_end - pos
            lo_pref = pos + max(1, span * 3 // 5)
            hi_pref = min(max_end, pos + max(span, span * 7 // 5))

            def _pick_closest(cands):
                valid_cands = [c for c in cands if pos < c <= hi_pref and count_tokens(text[pos:c]) <= hard_max]
                if not valid_cands:
                    return None
                return min(valid_cands, key=lambda c: (abs(c - target_end), -c))

            dbl_nl = []
            idx = text.find("\\n\\n", max(pos, lo_pref - 4), hi_pref)
            while idx != -1:
                cand = idx + 4
                if lo_pref <= cand <= hi_pref:
                    dbl_nl.append(cand)
                idx = text.find("\\n\\n", idx + 2, hi_pref)
            end = _pick_closest(dbl_nl)

            if end is None:
                sgl_nl = []
                idx = text.find("\\n", max(pos, lo_pref - 2), hi_pref)
                while idx != -1:
                    cand = idx + 2
                    if lo_pref <= cand <= hi_pref:
                        sgl_nl.append(cand)
                    idx = text.find("\\n", idx + 2, hi_pref)
                end = _pick_closest(sgl_nl)

            if end is None:
                ws_cands = [idx + 1 for idx in range(max(pos, lo_pref - 1), hi_pref) if text[idx].isspace()]
                end = _pick_closest(ws_cands)

            if end is None:
                end = target_end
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

        def tok(a_idx, b_idx):
            return count_tokens(source[offsets[a_idx] : offsets[b_idx]].decode("utf-8"))

        def emit_intraline(start_idx, line_idx):
            tail_idx = line_idx + 1
            if tail_idx < len(lines) and tok(tail_idx, len(lines)) < MIN_SHARD_TOKENS:
                span_end = stop
                next_idx = len(lines)
            else:
                span_end = offsets[tail_idx]
                next_idx = tail_idx
            fused_bytes = source[offsets[start_idx] : span_end]
            fused_tokens = count_tokens(fused_bytes.decode("utf-8"))
            trace(
                "hard_cap_intraline",
                byte_start=offsets[start_idx],
                byte_end=span_end,
                tokens=fused_tokens,
                hard_max=hard_max,
            )
            print(
                f"WARNING: splitting single physical line over {hard_max} tokens intra-line; "
                f"bytes [{offsets[start_idx]}, {span_end}): {fused_tokens} tokens",
                file=sys.stderr,
            )
            result.extend(_split_long_line(fused_bytes, offsets[start_idx], count_tokens, hard_max))
            return next_idx

        i = 0
        while i < len(lines):
            rem = tok(i, len(lines))
            if rem <= hard_max:
                tail_text = source[offsets[i] : stop].decode("utf-8")
                if rem < MIN_SHARD_TOKENS and result and count_tokens(result[-1]["text"] + tail_text) <= hard_max:
                    result[-1]["byte_end"] = stop
                    result[-1]["text"] += tail_text
                else:
                    result.append(
                        {
                            "byte_start": offsets[i],
                            "byte_end": stop,
                            "text": tail_text,
                        }
                    )
                break
            line_start, line_end = offsets[i], offsets[i + 1]
            line_tokens = count_tokens(source[line_start:line_end].decode("utf-8"))
            if line_tokens > hard_max:
                i = emit_intraline(i, i)
                continue

            k = (rem + hard_max - 1) // hard_max
            target = (rem + k - 1) // k

            lo, hi = i + 1, len(lines)
            if tok(i, hi) <= hard_max:
                lo = hi
            else:
                while lo + 1 < hi:
                    mid = (lo + hi) // 2
                    if tok(i, mid) <= hard_max:
                        lo = mid
                    else:
                        hi = mid
            max_end = lo

            # If a tiny prefix precedes a single physical line > hard_max, fuse them before splitting intra-line.
            if max_end < len(lines) and tok(max_end, max_end + 1) > hard_max and tok(i, max_end) < MIN_SHARD_TOKENS:
                i = emit_intraline(i, max_end)
                continue

            if tok(i, max_end) <= target:
                target_end = max_end
            else:
                lo_t, hi_t = i + 1, max_end
                while lo_t + 1 < hi_t:
                    mid = (lo_t + hi_t) // 2
                    if tok(i, mid) <= target:
                        lo_t = mid
                    else:
                        hi_t = mid
                target_end = lo_t

            min_left = max(MIN_SHARD_TOKENS, int(target * 0.6))
            max_tail = (k - 1) * hard_max
            best = None
            for c in range(i + 1, max_end + 1):
                if not lines[c - 1].strip():
                    prio = 2
                elif (
                    c < len(lines)
                    and (
                        _LIST_ITEM_INDENT_RE.match(lines[c])
                        or _HTML_TR_START_RE.match(lines[c])
                        or _HEADING_START_RE.match(lines[c])
                    )
                ):
                    prio = 1
                else:
                    continue
                left_t = tok(i, c)
                right_t = tok(c, len(lines))
                if left_t >= min_left and right_t >= MIN_SHARD_TOKENS and right_t <= max_tail:
                    score = (prio, -abs(left_t - target), c)
                    if best is None or score > best[0]:
                        best = (score, c)

            if best is not None:
                chosen = best[1]
            else:
                chosen = target_end
                while chosen < max_end and tok(chosen, len(lines)) > max_tail:
                    chosen += 1

            chunk_end = offsets[chosen]
            result.append(
                {
                    "byte_start": line_start,
                    "byte_end": chunk_end,
                    "text": source[line_start:chunk_end].decode("utf-8"),
                }
            )
            i = chosen
    return result


def _valid_cut_range(measure, start, end, tail_end, min_tokens):
    allowed_min = None
    for c in range(start + 1, end):
        if measure(start, c)[2] >= min_tokens:
            allowed_min = c
            break
    if allowed_min is None:
        return None
    allowed_max = None
    for c in range(end - 1, allowed_min - 1, -1):
        if measure(c, tail_end)[2] >= min_tokens:
            allowed_max = c
            break
    if allowed_max is None:
        return None
    return allowed_min, allowed_max


def segment(source, count_tokens, endpoint, model):
    spans = paragraphs(source)
    spans = _expand_oversized_spans(source, spans, count_tokens, PREFERRED_TOKENS)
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
        # Include the crossing unit so its natural boundary is still available to the model,
        # and ensure at least MIN_SHARD_TOKENS before the end of the window when possible.
        while window_end < len(ids):
            window_end += 1
            if (
                count_tokens("\n".join(ids[chunk_number:window_end])) >= MODEL_LOOKAHEAD_TOKENS
                and measure(chunk_number, window_end - 1)[2] >= MIN_SHARD_TOKENS
            ):
                break
        cut_range = _valid_cut_range(measure, chunk_number, window_end, len(ids), MIN_SHARD_TOKENS)
        if cut_range is None:
            trace("model_skipped", reason="min_shard_guard", remaining=len(ids) - chunk_number)
            boundaries.append(len(ids))
            break
        allowed_min, allowed_max = cut_range
        if allowed_min == allowed_max:
            boundary = allowed_min
            trace("cut_forced", id=boundary, reselect=False)
        else:
            try:
                boundary = select_boundary(
                    source,
                    spans,
                    ids,
                    chunk_number,
                    window_end,
                    count_tokens,
                    endpoint,
                    model,
                    allowed_min=allowed_min,
                    allowed_max=allowed_max,
                )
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
            cut_range = _valid_cut_range(measure, start, end, end, MIN_SHARD_TOKENS)
            if cut_range is None:
                warn(byte_start, byte_end, tokens, "no non-tiny candidate boundary for semantic reselection")
                checked.append(end)
            else:
                allowed_min, allowed_max = cut_range
                if allowed_min == allowed_max:
                    cut = allowed_min
                    trace("cut_forced", id=cut, reselect=True)
                else:
                    try:
                        cut = select_boundary(
                            source,
                            spans,
                            ids,
                            start,
                            end,
                            count_tokens,
                            endpoint,
                            model,
                            reselect=True,
                            allowed_min=allowed_min,
                            allowed_max=allowed_max,
                        )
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


def _select_resplit_windows(counts: list[int], max_span_tokens: int, min_span_tokens: int) -> list[tuple[int, int]]:
    n = len(counts)
    if n == 0:
        return []
    if min_span_tokens <= 0:
        return [(i, i + 1) for i, c in enumerate(counts) if max_span_tokens > 0 and c > max_span_tokens]
    marked = [False] * n
    for i, c in enumerate(counts):
        if max_span_tokens > 0 and c > max_span_tokens:
            marked[i] = True
        elif n > 1 and c < min_span_tokens:
            marked[i] = True
            if i > 0:
                marked[i - 1] = True
            if i + 1 < n:
                marked[i + 1] = True
    windows: list[tuple[int, int]] = []
    i = 0
    while i < n:
        if not marked[i]:
            i += 1
            continue
        j = i + 1
        while j < n and marked[j]:
            j += 1
        windows.append((i, j))
        i = j
    return windows


def run_resplit_dry(manifest_path: Path, tokenizer, max_span_tokens: int, min_span_tokens: int = 0):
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
                if min_span_tokens > 0:
                    row.update({"under_spans": 0, "windows": 0, "min_tokens": 0})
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
                    if min_span_tokens > 0:
                        row.update({"under_spans": 0, "windows": 0, "min_tokens": 0})
                else:
                    rows = [json.loads(line) for line in input_bytes.splitlines()]
                    counts = [count_tokens(item["text"]) for item in rows]
                    over = [c for c in counts if max_span_tokens > 0 and c > max_span_tokens]
                    row = {
                        "source_path": source_path,
                        "status": "ok",
                        "total_shards": len(rows),
                        "over_spans": len(over),
                        "max_tokens": max(counts) if counts else 0,
                        "over_tokens": sum(over),
                    }
                    if min_span_tokens > 0:
                        under = [c for c in counts if len(counts) > 1 and c < min_span_tokens]
                        windows = _select_resplit_windows(counts, max_span_tokens, min_span_tokens)
                        row.update(
                            {
                                "under_spans": len(under),
                                "windows": len(windows),
                                "min_tokens": min(counts) if counts else 0,
                            }
                        )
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
            if min_span_tokens > 0:
                row.update({"under_spans": 0, "windows": 0, "min_tokens": 0})
        sys.stdout.write(json.dumps(row, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 1 if had_invalid else 0


def run_resplit(
    manifest_path: Path,
    tokenizer,
    endpoint: str,
    model: str,
    max_span_tokens: int,
    force: bool = False,
    min_span_tokens: int = 0,
):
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
                if min_span_tokens > 0:
                    row.update({"resplit_windows": 0, "min_tokens_before": 0, "min_tokens_after": 0})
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
                    min_before = min(counts) if counts else 0
                    windows = _select_resplit_windows(counts, max_span_tokens, min_span_tokens)
                    if not windows:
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
                        if min_span_tokens > 0:
                            row.update(
                                {
                                    "resplit_windows": 0,
                                    "min_tokens_before": min_before,
                                    "min_tokens_after": min_before,
                                }
                            )
                    else:
                        window_by_start = {lo: hi for lo, hi in windows}
                        assembled = []
                        after_counts = []
                        idx = 0
                        while idx < len(original_lines):
                            if idx in window_by_start:
                                hi = window_by_start[idx]
                                start, stop = rows[idx]["byte_start"], rows[hi - 1]["byte_end"]
                                sub_ranges = segment(source[start:stop], count_tokens, endpoint, model)
                                for item in sub_ranges:
                                    shifted = {
                                        "byte_start": start + item["byte_start"],
                                        "byte_end": start + item["byte_end"],
                                        "text": item["text"],
                                    }
                                    assembled.append((json.dumps(shifted, ensure_ascii=False) + "\n").encode("utf-8"))
                                    after_counts.append(count_tokens(item["text"]))
                                idx = hi
                            else:
                                assembled.append(original_lines[idx])
                                after_counts.append(counts[idx])
                                idx += 1
                        payload = b"".join(assembled)
                        if not valid(payload, source):
                            raise RuntimeError("Resplit JSONL failed byte validation")
                        atomic_write_bytes(output_file, payload)
                        row = {
                            "source_path": source_path,
                            "status": "resplit",
                            "shards": len(assembled),
                            "resplit_spans": sum(hi - lo for lo, hi in windows),
                            "llm_calls": _llm_calls,
                            "max_tokens_before": max_before,
                            "max_tokens_after": max(after_counts) if after_counts else 0,
                        }
                        if min_span_tokens > 0:
                            row.update(
                                {
                                    "resplit_windows": len(windows),
                                    "min_tokens_before": min_before,
                                    "min_tokens_after": min(after_counts) if after_counts else 0,
                                }
                            )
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
    parser.add_argument(
        "--max-span-tokens",
        type=int,
        default=HARD_MAX_SHARD_TOKENS,
        help=f"Max token threshold per span (0 disables, default: {HARD_MAX_SHARD_TOKENS})",
    )
    parser.add_argument(
        "--min-span-tokens",
        type=int,
        default=0,
        help="Min token threshold per span in multi-shard docs (0 disables, default: 0)",
    )
    parser.add_argument("--dry-run", action="store_true", help="Inspect spans without calling the LLM (--resplit-jsonl)")
    parser.add_argument("--force", action="store_true", help="Ignore existing valid output files (--resplit-jsonl)")
    args = parser.parse_args(argv)

    modes = sum(bool(x) for x in (args.input, args.batch_jsonl, args.dry_run_count, args.resplit_jsonl))
    if modes != 1:
        parser.error("Specify exactly one of <input>, --batch-jsonl <file>, --dry-run-count <file>, or --resplit-jsonl <file>")
    if args.max_span_tokens < 0 or args.min_span_tokens < 0:
        parser.error("--max-span-tokens and --min-span-tokens must be >= 0")
    if args.max_span_tokens == 0 and args.min_span_tokens == 0:
        parser.error("At least one of --max-span-tokens or --min-span-tokens must be > 0")
    if args.min_span_tokens > 0 and args.max_span_tokens > 0 and args.min_span_tokens >= args.max_span_tokens:
        parser.error("--min-span-tokens must be < --max-span-tokens when both are > 0")
    if (args.dry_run or args.force or args.min_span_tokens > 0) and args.resplit_jsonl is None:
        parser.error("--dry-run, --force, and --min-span-tokens are only valid with --resplit-jsonl")

    if args.dry_run_count is not None:
        tokenizer = load_tokenizer()
        return run_dry_count(args.dry_run_count, tokenizer)

    if args.resplit_jsonl is not None and args.dry_run:
        tokenizer = load_tokenizer()
        return run_resplit_dry(args.resplit_jsonl, tokenizer, args.max_span_tokens, min_span_tokens=args.min_span_tokens)

    endpoint, model = validate_loopback_endpoint(parser)
    tokenizer = load_tokenizer()

    if args.resplit_jsonl is not None:
        return run_resplit(
            args.resplit_jsonl,
            tokenizer,
            endpoint,
            model,
            args.max_span_tokens,
            force=args.force,
            min_span_tokens=args.min_span_tokens,
        )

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
