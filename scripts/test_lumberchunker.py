import io
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lumberchunker


class FakeTokenizer:
    """Whitespace word tokenizer for deterministic, fast unit tests."""

    def encode(self, text: str):
        return text.split()


def make_words(token: str, count: int) -> str:
    return " ".join([token] * count)


def make_jsonl(source: bytes, byte_spans, raw_lines=None) -> bytes:
    lines = []
    for idx, (start, stop) in enumerate(byte_spans):
        if raw_lines and idx in raw_lines:
            lines.append(raw_lines[idx])
        else:
            row = {
                "byte_start": start,
                "byte_end": stop,
                "text": source[start:stop].decode("utf-8"),
            }
            lines.append((json.dumps(row, ensure_ascii=False) + "\n").encode("utf-8"))
    return b"".join(lines)


def fake_ask_local_first_cut(prompt, endpoint, model, api_key):
    lumberchunker._llm_calls += 1
    match = re.search(r"Before ID (\d+):", prompt)
    if not match:
        raise AssertionError(f"Expected candidate ID in prompt: {prompt[:200]}")
    return f"Answer: ID {match.group(1)}"


class ResplitJsonlTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.tokenizer = FakeTokenizer()

    def tearDown(self):
        self._tmp.cleanup()

    def _write_manifest(self, jobs) -> Path:
        manifest = self.root / "manifest.jsonl"
        manifest.write_text(
            "".join(json.dumps(job, ensure_ascii=False) + "\n" for job in jobs),
            encoding="utf-8",
        )
        return manifest

    def _run_main(self, argv, env=None, ask_side_effect=fake_ask_local_first_cut):
        stdout = io.StringIO()
        stderr = io.StringIO()
        patched_env = {"OPENAI_BASE_URL": "http://127.0.0.1:8080/v1", "OPENAI_MODEL": "test-model"}
        if env is not None:
            patched_env = env
        with (
            mock.patch.dict(os.environ, patched_env, clear=True),
            mock.patch.object(lumberchunker, "load_tokenizer", return_value=self.tokenizer),
            mock.patch.object(lumberchunker, "ask_local", side_effect=ask_side_effect) as mock_ask,
            mock.patch.object(sys, "stdout", stdout),
            mock.patch.object(sys, "stderr", stderr),
        ):
            code = lumberchunker.main(argv)
        rows = [json.loads(line) for line in stdout.getvalue().splitlines() if line.strip()]
        return code, rows, stderr.getvalue(), mock_ask

    def test_dry_run_counts_over_and_under_spans_without_model_env(self):
        # Doc 1: two spans (300t under, 1200t over)
        s1_a = (make_words("甲", 300) + "\n\n").encode("utf-8")
        s1_b = (make_words("乙", 1200) + "\n").encode("utf-8")
        doc1 = s1_a + s1_b
        src1 = self.root / "doc1.md"
        src1.write_bytes(doc1)
        in1 = self.root / "doc1.jsonl"
        in1.write_bytes(make_jsonl(doc1, [(0, len(s1_a)), (len(s1_a), len(doc1))]))

        # Doc 2: all under threshold (500t, 500t)
        s2_a = (make_words("a", 500) + "\n\n").encode("utf-8")
        s2_b = (make_words("b", 500) + "\n").encode("utf-8")
        doc2 = s2_a + s2_b
        src2 = self.root / "doc2.md"
        src2.write_bytes(doc2)
        in2 = self.root / "doc2.jsonl"
        in2.write_bytes(make_jsonl(doc2, [(0, len(s2_a)), (len(s2_a), len(doc2))]))

        # Doc 3: empty
        src3 = self.root / "doc3.md"
        src3.write_bytes(b"")
        in3 = self.root / "doc3.jsonl"
        in3.write_bytes(b"")

        manifest = self._write_manifest(
            [
                {"source_path": "doc1.md", "source_file": str(src1), "input_jsonl": str(in1)},
                {"source_path": "doc2.md", "source_file": str(src2), "input_jsonl": str(in2)},
                {"source_path": "doc3.md", "source_file": str(src3), "input_jsonl": str(in3)},
            ]
        )

        # Empty env proves --dry-run does not require OPENAI_MODEL or endpoint validation.
        code, rows, _stderr, mock_ask = self._run_main(
            ["--resplit-jsonl", str(manifest), "--max-span-tokens", "1000", "--dry-run"],
            env={},
        )
        self.assertEqual(code, 0)
        self.assertEqual(mock_ask.call_count, 0)
        self.assertEqual(
            rows,
            [
                {
                    "source_path": "doc1.md",
                    "status": "ok",
                    "total_shards": 2,
                    "over_spans": 1,
                    "max_tokens": 1200,
                    "over_tokens": 1200,
                },
                {
                    "source_path": "doc2.md",
                    "status": "ok",
                    "total_shards": 2,
                    "over_spans": 0,
                    "max_tokens": 500,
                    "over_tokens": 0,
                },
                {
                    "source_path": "doc3.md",
                    "status": "empty",
                    "total_shards": 0,
                    "over_spans": 0,
                    "max_tokens": 0,
                    "over_tokens": 0,
                },
            ],
        )

    def test_dry_run_invalid_jsonl_emits_invalid_and_exits_1(self):
        src = self.root / "bad.md"
        src.write_bytes(b"hello world\n")
        bad_in = self.root / "bad.jsonl"
        bad_in.write_bytes(b'{"byte_start":0,"byte_end":5,"text":"hello"}\n')
        manifest = self._write_manifest(
            [{"source_path": "bad.md", "source_file": str(src), "input_jsonl": str(bad_in)}]
        )

        code, rows, _stderr, _mock_ask = self._run_main(
            ["--resplit-jsonl", str(manifest), "--dry-run"],
            env={},
        )
        self.assertEqual(code, 1)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["status"], "invalid")
        self.assertIn("error", rows[0])

    def test_under_threshold_copies_verbatim_with_zero_llm_calls(self):
        p1 = (make_words("alpha", 400) + "\n\n").encode("utf-8")
        p2 = (make_words("beta", 600) + "\n").encode("utf-8")
        source = p1 + p2
        src = self.root / "under.md"
        src.write_bytes(source)

        # Deliberately non-canonical spacing/key order to verify byte-verbatim copy.
        raw0 = (
            '{"text":' + json.dumps(p1.decode("utf-8")) + ',"byte_end":' + str(len(p1)) + ',"byte_start":0}\n'
        ).encode("utf-8")
        in_bytes = make_jsonl(source, [(0, len(p1)), (len(p1), len(source))], raw_lines={0: raw0})
        in_file = self.root / "under.jsonl"
        in_file.write_bytes(in_bytes)
        out_file = self.root / "out" / "under.jsonl"

        manifest = self._write_manifest(
            [
                {
                    "source_path": "under.md",
                    "source_file": str(src),
                    "input_jsonl": str(in_file),
                    "output_file": str(out_file),
                }
            ]
        )

        code, rows, _stderr, mock_ask = self._run_main(["--resplit-jsonl", str(manifest), "--max-span-tokens", "1000"])
        self.assertEqual(code, 0)
        self.assertEqual(mock_ask.call_count, 0)
        self.assertEqual(out_file.read_bytes(), in_bytes)
        self.assertEqual(
            rows,
            [
                {
                    "source_path": "under.md",
                    "status": "copied",
                    "shards": 2,
                    "resplit_spans": 0,
                    "llm_calls": 0,
                    "max_tokens_before": 600,
                    "max_tokens_after": 600,
                }
            ],
        )

    def test_resplit_only_oversized_span_preserves_untouched_rows_verbatim_and_shifts_offsets(self):
        # Row 0: multi-byte UTF-8 untouched (700 tokens)
        row0_bytes = ("# 标题\n\n" + make_words("中文", 698) + "\n\n").encode("utf-8")
        # Row 1: oversized (3 paragraphs x 400 tokens = 1200 tokens > 1000)
        mid_p0 = (make_words("甲词", 400) + "\n\n").encode("utf-8")
        mid_p1 = (make_words("乙词", 400) + "\n\n").encode("utf-8")
        mid_p2 = (make_words("丙词", 400) + "\n\n").encode("utf-8")
        row1_bytes = mid_p0 + mid_p1 + mid_p2
        # Row 2: untouched tail without trailing newline (200 tokens)
        row2_bytes = make_words("尾词", 200).encode("utf-8")

        source = row0_bytes + row1_bytes + row2_bytes
        src = self.root / "mixed.md"
        src.write_bytes(source)

        # Give untouched rows distinct formatting so any re-serialization would be caught.
        raw_row0 = (
            '{"text":  '
            + json.dumps(row0_bytes.decode("utf-8"), ensure_ascii=False)
            + ', "byte_end": '
            + str(len(row0_bytes))
            + ', "byte_start": 0}\n'
        ).encode("utf-8")
        raw_row2 = (
            '{"byte_end": '
            + str(len(source))
            + ', "byte_start": '
            + str(len(row0_bytes) + len(row1_bytes))
            + ', "text": '
            + json.dumps(row2_bytes.decode("utf-8"), ensure_ascii=False)
            + "}\n"
        ).encode("utf-8")

        in_bytes = make_jsonl(
            source,
            [
                (0, len(row0_bytes)),
                (len(row0_bytes), len(row0_bytes) + len(row1_bytes)),
                (len(row0_bytes) + len(row1_bytes), len(source)),
            ],
            raw_lines={0: raw_row0, 2: raw_row2},
        )
        self.assertTrue(lumberchunker.valid(in_bytes, source))

        in_file = self.root / "mixed.jsonl"
        in_file.write_bytes(in_bytes)
        out_file = self.root / "out" / "mixed.jsonl"
        manifest = self._write_manifest(
            [
                {
                    "source_path": "mixed.md",
                    "source_file": str(src),
                    "input_jsonl": str(in_file),
                    "output_file": str(out_file),
                }
            ]
        )

        code, rows, _stderr, mock_ask = self._run_main(["--resplit-jsonl", str(manifest), "--max-span-tokens", "1000"])
        self.assertEqual(code, 0)
        self.assertEqual(mock_ask.call_count, 2)

        out_bytes = out_file.read_bytes()
        self.assertTrue(lumberchunker.valid(out_bytes, source))
        out_lines = out_bytes.splitlines(keepends=True)
        # 1 untouched + 3 resplit sub-rows + 1 untouched = 5 rows
        self.assertEqual(len(out_lines), 5)
        self.assertEqual(out_lines[0], raw_row0)
        self.assertEqual(out_lines[-1], raw_row2)

        parsed = [json.loads(line) for line in out_lines]
        off0 = len(row0_bytes)
        self.assertEqual((parsed[1]["byte_start"], parsed[1]["byte_end"]), (off0, off0 + len(mid_p0)))
        self.assertEqual(
            (parsed[2]["byte_start"], parsed[2]["byte_end"]),
            (off0 + len(mid_p0), off0 + len(mid_p0) + len(mid_p1)),
        )
        self.assertEqual(
            (parsed[3]["byte_start"], parsed[3]["byte_end"]),
            (off0 + len(mid_p0) + len(mid_p1), off0 + len(row1_bytes)),
        )

        self.assertEqual(
            rows,
            [
                {
                    "source_path": "mixed.md",
                    "status": "resplit",
                    "shards": 5,
                    "resplit_spans": 1,
                    "llm_calls": 2,
                    "max_tokens_before": 1200,
                    "max_tokens_after": 700,
                }
            ],
        )

    def test_cached_output_returns_cached_with_zero_llm_calls_and_force_overrides(self):
        source = (make_words("word", 1200) + "\n").encode("utf-8")
        src = self.root / "cached.md"
        src.write_bytes(source)
        in_file = self.root / "cached_in.jsonl"
        in_file.write_bytes(make_jsonl(source, [(0, len(source))]))
        out_file = self.root / "cached_out.jsonl"
        # Pre-populate a valid 2-shard cache
        mid = source.index(b" ", len(source) // 2) + 1
        cached_bytes = make_jsonl(source, [(0, mid), (mid, len(source))])
        out_file.write_bytes(cached_bytes)

        manifest = self._write_manifest(
            [
                {
                    "source_path": "cached.md",
                    "source_file": str(src),
                    "input_jsonl": str(in_file),
                    "output_file": str(out_file),
                }
            ]
        )

        code, rows, _stderr, mock_ask = self._run_main(["--resplit-jsonl", str(manifest)])
        self.assertEqual(code, 0)
        self.assertEqual(mock_ask.call_count, 0)
        self.assertEqual(out_file.read_bytes(), cached_bytes)
        self.assertEqual(
            rows,
            [
                {
                    "source_path": "cached.md",
                    "status": "cached",
                    "shards": 2,
                    "resplit_spans": 0,
                    "llm_calls": 0,
                }
            ],
        )

        # --force ignores valid cache and reprocesses
        code2, rows2, _stderr2, _mock_ask2 = self._run_main(["--resplit-jsonl", str(manifest), "--force"])
        self.assertEqual(code2, 0)
        self.assertEqual(rows2[0]["status"], "resplit")
        self.assertTrue(lumberchunker.valid(out_file.read_bytes(), source))

    def test_unbreakable_single_paragraph_oversized_span_does_not_crash(self):
        # Single paragraph with >1000 tokens and no trailing newline
        source = make_words("unbreakable", 1250).encode("utf-8")
        src = self.root / "mono.md"
        src.write_bytes(source)
        in_file = self.root / "mono.jsonl"
        in_file.write_bytes(make_jsonl(source, [(0, len(source))]))
        out_file = self.root / "mono_out.jsonl"
        manifest = self._write_manifest(
            [
                {
                    "source_path": "mono.md",
                    "source_file": str(src),
                    "input_jsonl": str(in_file),
                    "output_file": str(out_file),
                }
            ]
        )

        code, rows, stderr, mock_ask = self._run_main(["--resplit-jsonl", str(manifest), "--max-span-tokens", "1000"])
        self.assertEqual(code, 0)
        self.assertEqual(mock_ask.call_count, 0)
        self.assertIn("WARNING", stderr)
        out_bytes = out_file.read_bytes()
        self.assertTrue(lumberchunker.valid(out_bytes, source))
        self.assertEqual(
            rows,
            [
                {
                    "source_path": "mono.md",
                    "status": "resplit",
                    "shards": 1,
                    "resplit_spans": 1,
                    "llm_calls": 0,
                    "max_tokens_before": 1250,
                    "max_tokens_after": 1250,
                }
            ],
        )

    def test_failed_job_continues_remaining_jobs_without_partial_files(self):
        bad_src = self.root / "bad.md"
        bad_src.write_bytes(b"abc\n")
        bad_in = self.root / "bad.jsonl"
        bad_in.write_bytes(b"not-json\n")
        bad_out = self.root / "bad_out.jsonl"

        ok_src = self.root / "ok.md"
        ok_src.write_bytes(b"hello world\n")
        ok_in = self.root / "ok.jsonl"
        ok_in.write_bytes(make_jsonl(b"hello world\n", [(0, 12)]))
        ok_out = self.root / "ok_out.jsonl"

        manifest = self._write_manifest(
            [
                {
                    "source_path": "bad.md",
                    "source_file": str(bad_src),
                    "input_jsonl": str(bad_in),
                    "output_file": str(bad_out),
                },
                {
                    "source_path": "ok.md",
                    "source_file": str(ok_src),
                    "input_jsonl": str(ok_in),
                    "output_file": str(ok_out),
                },
            ]
        )

        code, rows, _stderr, _mock_ask = self._run_main(["--resplit-jsonl", str(manifest)])
        self.assertEqual(code, 1)
        self.assertFalse(bad_out.exists())
        self.assertTrue(ok_out.exists())
        self.assertEqual(rows[0]["status"], "failed")
        self.assertIn("error", rows[0])
        self.assertEqual(rows[1]["status"], "copied")

    def test_hard_cap_tier1_multiline_unbreakable_block_splits_on_line_boundaries(self):
        # Single unbreakable bullet list (no blank lines): 40 lines x 100 tokens = 4000 tokens > 3072
        lines = [f"- 行{i:02d} " + make_words("项", 98) + "\n" for i in range(40)]
        source = "".join(lines).encode("utf-8")
        src = self.root / "bullets.md"
        src.write_bytes(source)
        in_file = self.root / "bullets.jsonl"
        in_file.write_bytes(make_jsonl(source, [(0, len(source))]))
        out_file = self.root / "bullets_out.jsonl"
        manifest = self._write_manifest(
            [
                {
                    "source_path": "bullets.md",
                    "source_file": str(src),
                    "input_jsonl": str(in_file),
                    "output_file": str(out_file),
                }
            ]
        )

        code, rows, _stderr, mock_ask = self._run_main(
            ["--resplit-jsonl", str(manifest), "--max-span-tokens", "3072"]
        )
        self.assertEqual(code, 0)
        self.assertEqual(mock_ask.call_count, 0)
        out_bytes = out_file.read_bytes()
        self.assertTrue(lumberchunker.valid(out_bytes, source))

        out_rows = [json.loads(line) for line in out_bytes.splitlines()]
        self.assertEqual(len(out_rows), 2)
        for item in out_rows:
            self.assertLessEqual(len(self.tokenizer.encode(item["text"])), lumberchunker.HARD_MAX_SHARD_TOKENS)
            self.assertTrue(item["text"].endswith("\n"))
        self.assertEqual(rows[0]["status"], "resplit")
        self.assertEqual(rows[0]["llm_calls"], 0)
        self.assertLessEqual(rows[0]["max_tokens_after"], lumberchunker.HARD_MAX_SHARD_TOKENS)

    def test_hard_cap_tier2_single_physical_line_with_escaped_newlines(self):
        # Single physical line with multi-byte UTF-8 and literal \n separators: 4200 tokens > 3072
        sections = [f"## 节{i} " + make_words("内容", 298) for i in range(14)]
        source = ("\\n\\n".join(sections) + "\n").encode("utf-8")
        self.assertEqual(len(source.splitlines(keepends=True)), 1)

        src = self.root / "singleline.md"
        src.write_bytes(source)
        in_file = self.root / "singleline.jsonl"
        in_file.write_bytes(make_jsonl(source, [(0, len(source))]))
        out_file = self.root / "singleline_out.jsonl"
        manifest = self._write_manifest(
            [
                {
                    "source_path": "singleline.md",
                    "source_file": str(src),
                    "input_jsonl": str(in_file),
                    "output_file": str(out_file),
                }
            ]
        )

        code, rows, stderr, mock_ask = self._run_main(
            ["--resplit-jsonl", str(manifest), "--max-span-tokens", "3072"]
        )
        self.assertEqual(code, 0)
        self.assertEqual(mock_ask.call_count, 0)
        self.assertIn("intra-line", stderr)

        out_bytes = out_file.read_bytes()
        self.assertTrue(lumberchunker.valid(out_bytes, source))
        out_rows = [json.loads(line) for line in out_bytes.splitlines()]
        self.assertGreaterEqual(len(out_rows), 2)
        # First chunk should end right after a preferred literal \n boundary
        self.assertTrue(out_rows[0]["text"].endswith("\\n"))
        for item in out_rows:
            self.assertLessEqual(len(self.tokenizer.encode(item["text"])), lumberchunker.HARD_MAX_SHARD_TOKENS)
        self.assertEqual(rows[0]["status"], "resplit")
        self.assertLessEqual(rows[0]["max_tokens_after"], lumberchunker.HARD_MAX_SHARD_TOKENS)

    def test_inplace_force_refresh_preserves_untouched_rows_atomically(self):
        row0 = (make_words("保留", 200) + "\n\n").encode("utf-8")
        row1 = "".join(f"```txt\n" if i == 0 else ("```\n" if i == 41 else make_words("代码", 100) + "\n") for i in range(42)).encode("utf-8")
        source = row0 + row1
        src = self.root / "inplace.md"
        src.write_bytes(source)

        raw0 = (
            '{"text": '
            + json.dumps(row0.decode("utf-8"), ensure_ascii=False)
            + ', "byte_end": '
            + str(len(row0))
            + ', "byte_start": 0}\n'
        ).encode("utf-8")
        cache_file = self.root / "cache.jsonl"
        cache_file.write_bytes(
            make_jsonl(source, [(0, len(row0)), (len(row0), len(source))], raw_lines={0: raw0})
        )

        manifest = self._write_manifest(
            [
                {
                    "source_path": "inplace.md",
                    "source_file": str(src),
                    "input_jsonl": str(cache_file),
                    "output_file": str(cache_file),
                }
            ]
        )

        code, rows, _stderr, mock_ask = self._run_main(
            ["--resplit-jsonl", str(manifest), "--max-span-tokens", "3072", "--force"]
        )
        self.assertEqual(code, 0)
        self.assertEqual(mock_ask.call_count, 0)
        out_bytes = cache_file.read_bytes()
        self.assertTrue(lumberchunker.valid(out_bytes, source))
        out_lines = out_bytes.splitlines(keepends=True)
        self.assertEqual(out_lines[0], raw0)
        self.assertGreaterEqual(len(out_lines), 3)
        self.assertEqual(rows[0]["status"], "resplit")
        self.assertLessEqual(rows[0]["max_tokens_after"], lumberchunker.HARD_MAX_SHARD_TOKENS)

    def test_cli_validation(self):
        with mock.patch.object(sys, "stderr", io.StringIO()):
            with self.assertRaises(SystemExit) as cm:
                lumberchunker.main(["--resplit-jsonl", "x.jsonl", "--max-span-tokens", "0"])
            self.assertEqual(cm.exception.code, 2)
            with self.assertRaises(SystemExit) as cm2:
                lumberchunker.main(["a.md", "--resplit-jsonl", "x.jsonl"])
            self.assertEqual(cm2.exception.code, 2)
            with self.assertRaises(SystemExit) as cm3:
                lumberchunker.main(["a.md", "--dry-run"])
            self.assertEqual(cm3.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
