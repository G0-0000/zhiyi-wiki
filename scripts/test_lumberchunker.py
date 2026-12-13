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
        self.assertEqual(mock_ask.call_count, 1)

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
                    "llm_calls": 1,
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
                    "shards": 2,
                    "resplit_spans": 1,
                    "llm_calls": 0,
                    "max_tokens_before": 1250,
                    "max_tokens_after": 625,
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
        # Single unbreakable multiline block (no blank lines): 40 lines x 100 tokens = 4000 tokens > 800
        lines = [f"行{i:02d} " + make_words("项", 99) + "\n" for i in range(40)]
        source = "".join(lines).encode("utf-8")
        src = self.root / "block.md"
        src.write_bytes(source)
        in_file = self.root / "block.jsonl"
        in_file.write_bytes(make_jsonl(source, [(0, len(source))]))
        out_file = self.root / "block_out.jsonl"
        manifest = self._write_manifest(
            [
                {
                    "source_path": "block.md",
                    "source_file": str(src),
                    "input_jsonl": str(in_file),
                    "output_file": str(out_file),
                }
            ]
        )

        code, rows, _stderr, mock_ask = self._run_main(
            ["--resplit-jsonl", str(manifest), "--max-span-tokens", "800"]
        )
        self.assertEqual(code, 0)
        self.assertEqual(mock_ask.call_count, 0)
        out_bytes = out_file.read_bytes()
        self.assertTrue(lumberchunker.valid(out_bytes, source))

        out_rows = [json.loads(line) for line in out_bytes.splitlines()]
        self.assertEqual(len(out_rows), 5)
        for item in out_rows:
            toks = len(self.tokenizer.encode(item["text"]))
            self.assertGreaterEqual(toks, lumberchunker.MIN_SHARD_TOKENS)
            self.assertLessEqual(toks, lumberchunker.HARD_MAX_SHARD_TOKENS)
            self.assertTrue(item["text"].endswith("\n"))
        self.assertEqual(rows[0]["status"], "resplit")
        self.assertEqual(rows[0]["llm_calls"], 0)
        self.assertLessEqual(rows[0]["max_tokens_after"], lumberchunker.HARD_MAX_SHARD_TOKENS)

    def test_hard_cap_tier2_single_physical_line_with_escaped_newlines(self):
        # Single physical line with multi-byte UTF-8 and literal \n separators: ~4200 tokens > 800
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
            ["--resplit-jsonl", str(manifest), "--max-span-tokens", "800"]
        )
        self.assertEqual(code, 0)
        self.assertEqual(mock_ask.call_count, 0)
        self.assertIn("intra-line", stderr)

        out_bytes = out_file.read_bytes()
        self.assertTrue(lumberchunker.valid(out_bytes, source))
        out_rows = [json.loads(line) for line in out_bytes.splitlines()]
        self.assertGreaterEqual(len(out_rows), 6)
        # First chunk should end right after a preferred literal \n\n boundary
        self.assertTrue(out_rows[0]["text"].endswith("\\n\\n"))
        for item in out_rows:
            toks = len(self.tokenizer.encode(item["text"]))
            self.assertGreaterEqual(toks, lumberchunker.MIN_SHARD_TOKENS)
            self.assertLessEqual(toks, lumberchunker.HARD_MAX_SHARD_TOKENS)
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
            ["--resplit-jsonl", str(manifest), "--max-span-tokens", "800", "--force"]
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


class SmallShardPreventionTests(unittest.TestCase):
    def setUp(self):
        self.tokenizer = FakeTokenizer()
        self.count_tokens = lambda text: len(self.tokenizer.encode(text))

    def _assert_exact_coverage(self, source: bytes, spans):
        self.assertTrue(spans)
        self.assertEqual(spans[0][0], 0)
        self.assertEqual(spans[-1][1], len(source))
        for (a0, b0), (a1, b1) in zip(spans, spans[1:]):
            self.assertLess(a0, b0)
            self.assertEqual(b0, a1)
        self.assertLess(spans[-1][0], spans[-1][1])
        self.assertEqual(b"".join(source[a:b] for a, b in spans), source)

    def test_paragraphs_binds_breaks_closing_tags_comments_and_wrappers(self):
        doc = (
            "---\n"
            "title: Frontmatter\n"
            "---\n\n"
            "Setext Title\n"
            "---\n\n"
            "Alpha paragraph.\n\n"
            "---\n\n"
            "***\n\n"
            "___\n\n"
            "</div>\n\n"
            "---\n\n"
            "<!-- timeline -->\n\n"
            "Beta paragraph.\n\n"
            "## Video Guides\n\n"
            '<div align="center">\n\n'
            "<table><tr><td>ok</td></tr></table>\n\n"
            "</details>\n\n"
            "```markdown\n"
            "inside fence\n\n"
            "---\n\n"
            "after fence break\n"
            "```\n"
        ).encode("utf-8")

        spans = lumberchunker.paragraphs(doc)
        self._assert_exact_coverage(doc, spans)
        units = [doc[a:b].decode("utf-8") for a, b in spans]

        # Frontmatter and Setext heading stay intact and unmerged
        self.assertTrue(units[0].startswith("---\ntitle: Frontmatter\n---"))
        self.assertTrue(units[1].startswith("Setext Title\n---"))
        # Standalone ---, ***, ___, </div>, --- attach to Alpha paragraph
        self.assertIn("Alpha paragraph.", units[2])
        self.assertIn("***", units[2])
        self.assertIn("___", units[2])
        self.assertIn("</div>", units[2])
        # <!-- timeline --> attaches forward to Beta paragraph
        self.assertTrue(units[3].startswith("<!-- timeline -->\n\nBeta paragraph."))
        # Heading + opening <div align="center"> + <table> + </details> stay cohesive
        self.assertIn("## Video Guides", units[4])
        self.assertIn('<div align="center">', units[4])
        self.assertIn("<table>", units[4])
        self.assertIn("</details>", units[4])
        # Fenced block remains whole with inner --- untouched
        self.assertTrue(units[5].startswith("```markdown\n"))
        self.assertIn("---", units[5])
        self.assertEqual(len(units), 6)

    def test_paragraphs_binds_short_colon_leadins_but_respects_headings_and_lists(self):
        doc = (
            "Exact commands:\n\n"
            "```bash\n"
            "echo hi\n"
            "```\n\n"
            "关键源码坐标：\n\n"
            "- item one:\n\n"
            "- item two\n\n"
            "Trailing intro:\n\n"
            "## Next Section\n\n"
            "Body text.\n"
        ).encode("utf-8")

        spans = lumberchunker.paragraphs(doc)
        self._assert_exact_coverage(doc, spans)
        units = [doc[a:b].decode("utf-8") for a, b in spans]

        # "Exact commands:" attaches to the following fenced bash block
        self.assertTrue(units[0].startswith("Exact commands:\n\n```bash"))
        # "关键源码坐标：" attaches to "- item one:", while "- item two" stays separate (list item not merged)
        self.assertTrue(units[1].startswith("关键源码坐标：\n\n- item one:"))
        self.assertTrue(units[2].startswith("- item two"))
        # "Trailing intro:" does NOT cross a "# Heading" boundary
        self.assertTrue(units[3].startswith("Trailing intro:"))
        self.assertTrue(units[4].startswith("## Next Section"))
        self.assertEqual(len(units), 5)

    def test_segment_pass1_prevents_tiny_leading_and_eof_shards(self):
        # Tiny leading unit (15t) + huge unit (1500t) + trailing unit (200t)
        p0 = (make_words("lead", 15) + "\n\n").encode("utf-8")
        p1 = (make_words("huge", 1500) + "\n\n").encode("utf-8")
        p2 = (make_words("tail", 200) + "\n").encode("utf-8")
        doc1 = p0 + p1 + p2
        with (
            mock.patch.object(lumberchunker, "ask_local") as mock_ask,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            ranges1 = lumberchunker.segment(doc1, self.count_tokens, "http://127.0.0.1:8080/v1", "m")
        self.assertEqual(mock_ask.call_count, 0)
        self.assertEqual(len(ranges1), 3)
        self.assertTrue(ranges1[0]["text"].startswith("lead"))
        self.assertEqual(ranges1[2]["text"], p2.decode("utf-8"))
        for r in ranges1:
            toks = self.count_tokens(r["text"])
            self.assertGreaterEqual(toks, lumberchunker.MIN_SHARD_TOKENS)
            self.assertLessEqual(toks, lumberchunker.HARD_MAX_SHARD_TOKENS)

        # Tiny EOF tail: [597t, 11t] -> kept as 1 shard, 0 LLM calls
        s0 = (make_words("body", 597) + "\n\n").encode("utf-8")
        s1 = (make_words("fin", 11) + "\n").encode("utf-8")
        doc2 = s0 + s1
        with (
            mock.patch.object(lumberchunker, "ask_local") as mock_ask2,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            ranges2 = lumberchunker.segment(doc2, self.count_tokens, "http://127.0.0.1:8080/v1", "m")
        self.assertEqual(mock_ask2.call_count, 0)
        self.assertEqual(len(ranges2), 1)
        self.assertEqual(ranges2[0]["text"], doc2.decode("utf-8"))

    def test_segment_pass2_reselect_avoids_tiny_orphans(self):
        # [17t, 493t] = 510t > 500t: no non-tiny split exists -> skips reselect with 0 LLM calls
        doc_a = (make_words("hdr", 17) + "\n\n" + make_words("blk", 493) + "\n").encode("utf-8")
        with (
            mock.patch.object(lumberchunker, "ask_local") as mock_ask_a,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            ranges_a = lumberchunker.segment(doc_a, self.count_tokens, "http://127.0.0.1:8080/v1", "m")
        self.assertEqual(mock_ask_a.call_count, 0)
        self.assertEqual(len(ranges_a), 1)

        # [858t, 19t] = 877t > 800t: no tiny orphan left when hard-capped to <= 800t
        doc_b = (make_words("big", 858) + "\n\n" + make_words("tiny", 19) + "\n").encode("utf-8")
        with (
            mock.patch.object(lumberchunker, "ask_local") as mock_ask_b,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            ranges_b = lumberchunker.segment(doc_b, self.count_tokens, "http://127.0.0.1:8080/v1", "m")
        self.assertEqual(mock_ask_b.call_count, 0)
        self.assertEqual(len(ranges_b), 2)
        for r in ranges_b:
            toks = self.count_tokens(r["text"])
            self.assertGreaterEqual(toks, lumberchunker.MIN_SHARD_TOKENS)
            self.assertLessEqual(toks, lumberchunker.HARD_MAX_SHARD_TOKENS)

        # [300t, 280t, 15t] = 595t > 500t: only boundary ID 1 keeps both sides >= 30t -> forced with 0 LLM calls
        u0 = (make_words("u0", 300) + "\n\n").encode("utf-8")
        u1 = (make_words("u1", 280) + "\n\n").encode("utf-8")
        u2 = (make_words("u2", 15) + "\n").encode("utf-8")
        doc_c = u0 + u1 + u2
        with (
            mock.patch.object(lumberchunker, "ask_local") as mock_ask_c,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            ranges_c = lumberchunker.segment(doc_c, self.count_tokens, "http://127.0.0.1:8080/v1", "m")
        self.assertEqual(mock_ask_c.call_count, 0)
        self.assertEqual(len(ranges_c), 2)
        self.assertEqual(ranges_c[0]["text"], u0.decode("utf-8"))
        self.assertEqual(ranges_c[1]["text"], (u1 + u2).decode("utf-8"))

        # [50t, 480t] = 530t > 500t: 50t < MIN_SHARD_TOKENS (80) -> skips reselect with 0 LLM calls
        doc_d = (make_words("mid", 50) + "\n\n" + make_words("rest", 480) + "\n").encode("utf-8")
        with (
            mock.patch.object(lumberchunker, "ask_local") as mock_ask_d,
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            ranges_d = lumberchunker.segment(doc_d, self.count_tokens, "http://127.0.0.1:8080/v1", "m")
        self.assertEqual(mock_ask_d.call_count, 0)
        self.assertEqual(len(ranges_d), 1)

    def test_select_boundary_enforces_allowed_min_and_max(self):
        parts = [(make_words(f"p{i}", 20) + "\n\n").encode("utf-8") for i in range(5)]
        source = b"".join(parts)
        spans = lumberchunker.paragraphs(source)
        ids = [f"ID {i}: {source[a:b].decode('utf-8')}" for i, (a, b) in enumerate(spans)]
        responses = iter(["Answer: ID 1", "Answer: ID 2"])

        def fake_ask(prompt, endpoint, model, api_key):
            # Attempt 1 only lists allowed range 2..3
            if "Choose exactly one ID" not in prompt:
                self.assertIn("Allowed breakpoint IDs (inclusive): 2 through 3.", prompt)
                self.assertNotIn("Before ID 1:", prompt)
                self.assertNotIn("Before ID 4:", prompt)
                self.assertIn("Before ID 2:", prompt)
                self.assertIn("Before ID 3:", prompt)
            else:
                self.assertIn("ID 1 is outside the allowed range.", prompt)
                self.assertIn("2 through 3", prompt)
            return next(responses)

        with mock.patch.object(lumberchunker, "ask_local", side_effect=fake_ask) as mock_ask:
            cut = lumberchunker.select_boundary(
                source,
                spans,
                ids,
                0,
                5,
                self.count_tokens,
                "http://127.0.0.1:8080/v1",
                "m",
                allowed_min=2,
                allowed_max=3,
            )
        self.assertEqual(cut, 2)
        self.assertEqual(mock_ask.call_count, 2)

    def test_select_boundary_clamps_repeated_out_of_range_and_rejects_invalid_format(self):
        parts = [(make_words(f"p{i}", 20) + "\n\n").encode("utf-8") for i in range(5)]
        source = b"".join(parts)
        spans = lumberchunker.paragraphs(source)
        ids = [f"ID {i}: {source[a:b].decode('utf-8')}" for i, (a, b) in enumerate(spans)]

        # Repeated out_of_range -> clamps to allowed_max (3)
        with mock.patch.object(lumberchunker, "ask_local", side_effect=["Answer: ID 4", "Answer: ID 4"]) as mock_ask:
            cut = lumberchunker.select_boundary(
                source,
                spans,
                ids,
                0,
                5,
                self.count_tokens,
                "http://127.0.0.1:8080/v1",
                "m",
                allowed_min=2,
                allowed_max=3,
            )
        self.assertEqual(cut, 3)
        self.assertEqual(mock_ask.call_count, 2)

        # Repeated invalid_format -> still raises RuntimeError
        with mock.patch.object(lumberchunker, "ask_local", side_effect=["garbage", "still bad"]):
            with self.assertRaises(RuntimeError):
                lumberchunker.select_boundary(
                    source,
                    spans,
                    ids,
                    0,
                    5,
                    self.count_tokens,
                    "http://127.0.0.1:8080/v1",
                    "m",
                    allowed_min=2,
                    allowed_max=3,
                )


class LargeChunkHandlingTests(unittest.TestCase):
    def setUp(self):
        self.tokenizer = FakeTokenizer()
        self.count_tokens = lambda text: len(self.tokenizer.encode(text))

    def _assert_exact_coverage(self, source: bytes, spans):
        self.assertTrue(spans)
        self.assertEqual(spans[0][0], 0)
        self.assertEqual(spans[-1][1], len(source))
        for (a0, b0), (a1, b1) in zip(spans, spans[1:]):
            self.assertLess(a0, b0)
            self.assertEqual(b0, a1)
        self.assertEqual(b"".join(source[a:b] for a, b in spans), source)

    def test_blockquoted_fence_inline_backticks_and_gfm_short_table_delimiter(self):
        doc = (
            "> [!TIP]\n"
            "> ```bash\n"
            "> echo hello\n"
            "> ```\n\n"
            "Normal paragraph after blockquote.\n\n"
            "```bash\n"
            "echo in_real_fence\n"
            "```\n\n"
            "```inline``` text line.\n\n"
            "Paragraph after inline backticks.\n\n"
            "| A | B |\n"
            "| - | -: |\n"
            "| r1 | v1 |\n"
            "| r2 | v2 |\n"
        ).encode("utf-8")

        spans = lumberchunker.paragraphs(doc)
        self._assert_exact_coverage(doc, spans)
        units = [doc[a:b].decode("utf-8") for a, b in spans]

        self.assertTrue(units[0].startswith("> [!TIP]"))
        self.assertTrue(units[1].startswith("Normal paragraph"))
        self.assertTrue(units[2].startswith("```bash\necho in_real_fence"))
        self.assertTrue(units[3].startswith("```inline```"))
        self.assertTrue(units[4].startswith("Paragraph after inline backticks."))
        self.assertTrue(units[5].startswith("| A | B |"))
        self.assertTrue(units[6].startswith("| r1 | v1 |"))
        self.assertTrue(units[7].startswith("| r2 | v2 |"))
        self.assertEqual(len(units), 8)

    def test_expand_oversized_spans_splits_tight_lists_and_html_tables_only_above_target(self):
        big_list = (
            "## Timeline\n\n"
            + "- item0 " + make_words("x", 180) + "\n"
            + "  - nested " + make_words("y", 100) + "\n"
            + "- item1 " + make_words("z", 200) + "\n"
            + "- item2 " + make_words("w", 200) + "\n\n"
        ).encode("utf-8")
        small_list = ("- s1 a b\n- s2 c d\n\n").encode("utf-8")
        big_table = (
            "<table>\n"
            + "  <tr><td>" + make_words("cell0", 200) + "</td></tr>\n"
            + "  <tr><td>" + make_words("cell1", 200) + "</td></tr>\n"
            + "  <tr><td>" + make_words("cell2", 200) + "</td></tr>\n"
            + "</table>\n"
        ).encode("utf-8")
        doc = big_list + small_list + big_table

        spans = lumberchunker.paragraphs(doc)
        expanded = lumberchunker._expand_oversized_spans(doc, spans, self.count_tokens, 500)
        self._assert_exact_coverage(doc, expanded)
        units = [doc[a:b].decode("utf-8") for a, b in expanded]

        # big_list (3 top-level items, nested sub-bullet kept with item0) + small_list (1) + big_table (3 <tr>) = 7
        self.assertEqual(len(units), 7)
        self.assertIn("## Timeline", units[0])
        self.assertIn("nested", units[0])
        self.assertTrue(units[1].startswith("- item1"))
        self.assertTrue(units[2].startswith("- item2"))
        self.assertEqual(units[3], small_list.decode("utf-8"))
        self.assertTrue(units[4].startswith("<table>"))
        self.assertIn("</table>", units[6])

    def test_enforce_hard_cap_splits_balanced_and_prefers_blank_lines_in_fences(self):
        # 860t block (10 lines x 86t) -> balanced 5+5 (~430t + ~430t), not greedy 774t + 86t
        lines_860 = [(make_words(f"L{i}", 86) + "\n").encode("utf-8") for i in range(10)]
        src_860 = b"".join(lines_860)
        out_860 = lumberchunker.enforce_hard_cap(
            src_860,
            [{"byte_start": 0, "byte_end": len(src_860), "text": src_860.decode("utf-8")}],
            self.count_tokens,
            hard_max=800,
        )
        self.assertEqual(len(out_860), 2)
        t0 = self.count_tokens(out_860[0]["text"])
        t1 = self.count_tokens(out_860[1]["text"])
        self.assertEqual(t0, 430)
        self.assertEqual(t1, 430)

        # Fenced code block with blank-line sections totaling ~1200t -> splits cleanly on blank line
        sec1 = "```bash\n" + "".join(make_words("cmd1", 50) + "\n" for _ in range(11)) + "\n"
        sec2 = "".join(make_words("cmd2", 50) + "\n" for _ in range(12)) + "```\n"
        fence_src = (sec1 + sec2).encode("utf-8")
        out_fence = lumberchunker.enforce_hard_cap(
            fence_src,
            [{"byte_start": 0, "byte_end": len(fence_src), "text": fence_src.decode("utf-8")}],
            self.count_tokens,
            hard_max=800,
        )
        lumberchunker._verify_coverage(fence_src, out_fence)
        self.assertEqual(len(out_fence), 2)
        self.assertTrue(out_fence[0]["text"].endswith("\n\n"))
        for item in out_fence:
            toks = self.count_tokens(item["text"])
            self.assertGreaterEqual(toks, lumberchunker.MIN_SHARD_TOKENS)
            self.assertLessEqual(toks, 800)

    def test_enforce_hard_cap_fuses_tiny_heading_prefix_before_oversized_single_line(self):
        # 4-token heading prefix + 900-token single physical line -> 0 tiny orphans, all <= 800t
        prefix = "## 6. Gotchas\n\n"
        long_line = "- " + make_words("word", 899) + "\n"
        source = (prefix + long_line).encode("utf-8")
        with mock.patch.object(sys, "stderr", io.StringIO()) as err_buf:
            out = lumberchunker.enforce_hard_cap(
                source,
                [{"byte_start": 0, "byte_end": len(source), "text": source.decode("utf-8")}],
                self.count_tokens,
                hard_max=800,
            )
        lumberchunker._verify_coverage(source, out)
        self.assertIn("intra-line", err_buf.getvalue())
        self.assertEqual(len(out), 2)
        self.assertTrue(out[0]["text"].startswith("## 6. Gotchas\n\n"))
        for item in out:
            toks = self.count_tokens(item["text"])
            self.assertGreaterEqual(toks, lumberchunker.MIN_SHARD_TOKENS)
            self.assertLessEqual(toks, 800)

    def test_min_span_tokens_dry_run_and_localized_window_resplit(self):
        # Outer row0 (200t, untouched) + [row1 (150t), row2 (15t), row3 (180t)] + outer row4 (220t, untouched)
        # + single-shard doc (40t, untouched copied verbatim)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)

        r0 = (make_words("outer0", 200) + "\n\n").encode("utf-8")
        r1 = (make_words("left", 150) + "\n\n").encode("utf-8")
        r2 = (make_words("tiny", 15) + "\n\n").encode("utf-8")
        r3 = (make_words("right", 180) + "\n\n").encode("utf-8")
        r4 = make_words("outer4", 220).encode("utf-8")
        source = r0 + r1 + r2 + r3 + r4
        src = root / "multi.md"
        src.write_bytes(source)

        raw_r0 = ('{"text": ' + json.dumps(r0.decode("utf-8")) + f', "byte_start": 0, "byte_end": {len(r0)}}}\n').encode("utf-8")
        off4 = len(r0) + len(r1) + len(r2) + len(r3)
        raw_r4 = ('{"text": ' + json.dumps(r4.decode("utf-8")) + f', "byte_start": {off4}, "byte_end": {len(source)}}}\n').encode("utf-8")
        spans = [
            (0, len(r0)),
            (len(r0), len(r0) + len(r1)),
            (len(r0) + len(r1), len(r0) + len(r1) + len(r2)),
            (len(r0) + len(r1) + len(r2), off4),
            (off4, len(source)),
        ]
        in_file = root / "multi_in.jsonl"
        in_file.write_bytes(make_jsonl(source, spans, raw_lines={0: raw_r0, 4: raw_r4}))
        out_file = root / "multi_out.jsonl"

        short_src = root / "short.md"
        short_bytes = make_words("solo", 40).encode("utf-8")
        short_src.write_bytes(short_bytes)
        short_in = root / "short_in.jsonl"
        short_in.write_bytes(make_jsonl(short_bytes, [(0, len(short_bytes))]))
        short_out = root / "short_out.jsonl"

        manifest = root / "manifest.jsonl"
        manifest.write_text(
            json.dumps({"source_path": "multi.md", "source_file": str(src), "input_jsonl": str(in_file), "output_file": str(out_file)})
            + "\n"
            + json.dumps({"source_path": "short.md", "source_file": str(short_src), "input_jsonl": str(short_in), "output_file": str(short_out)})
            + "\n",
            encoding="utf-8",
        )

        # 1. Dry-run without model env
        out_dry = io.StringIO()
        with (
            mock.patch.dict(os.environ, {}, clear=True),
            mock.patch.object(lumberchunker, "load_tokenizer", return_value=self.tokenizer),
            mock.patch.object(sys, "stdout", out_dry),
        ):
            dry_code = lumberchunker.main(["--resplit-jsonl", str(manifest), "--min-span-tokens", "80", "--max-span-tokens", "0", "--dry-run"])
        self.assertEqual(dry_code, 0)
        dry_rows = [json.loads(l) for l in out_dry.getvalue().splitlines() if l.strip()]
        self.assertEqual(dry_rows[0]["under_spans"], 1)
        self.assertEqual(dry_rows[0]["windows"], 1)
        self.assertEqual(dry_rows[0]["min_tokens"], 15)
        self.assertEqual(dry_rows[1]["under_spans"], 0)
        self.assertEqual(dry_rows[1]["windows"], 0)

        # 2. Run localized window resplit: window [r1, r2, r3] = 345t <= 500t -> merged cleanly with 0 LLM calls!
        out_run = io.StringIO()
        with (
            mock.patch.dict(os.environ, {"OPENAI_BASE_URL": "http://127.0.0.1:8080/v1", "OPENAI_MODEL": "m"}, clear=True),
            mock.patch.object(lumberchunker, "load_tokenizer", return_value=self.tokenizer),
            mock.patch.object(lumberchunker, "ask_local") as mock_ask,
            mock.patch.object(sys, "stdout", out_run),
        ):
            run_code = lumberchunker.main(["--resplit-jsonl", str(manifest), "--min-span-tokens", "80", "--max-span-tokens", "0"])
        self.assertEqual(run_code, 0)
        self.assertEqual(mock_ask.call_count, 0)
        run_rows = [json.loads(l) for l in out_run.getvalue().splitlines() if l.strip()]
        self.assertEqual(run_rows[0]["status"], "resplit")
        self.assertEqual(run_rows[0]["resplit_windows"], 1)
        self.assertEqual(run_rows[0]["resplit_spans"], 3)
        self.assertEqual(run_rows[0]["min_tokens_before"], 15)
        self.assertEqual(run_rows[0]["min_tokens_after"], 200)
        self.assertEqual(run_rows[1]["status"], "copied")

        out_bytes = out_file.read_bytes()
        self.assertTrue(lumberchunker.valid(out_bytes, source))
        out_lines = out_bytes.splitlines(keepends=True)
        self.assertEqual(len(out_lines), 3)
        self.assertEqual(out_lines[0], raw_r0)
        self.assertEqual(out_lines[2], raw_r4)
        mid = json.loads(out_lines[1])
        self.assertEqual((mid["byte_start"], mid["byte_end"]), (len(r0), off4))
        self.assertEqual(short_out.read_bytes(), short_in.read_bytes())

    def test_min_span_cli_validation(self):
        with mock.patch.object(sys, "stderr", io.StringIO()):
            for argv in (
                ["--resplit-jsonl", "x.jsonl", "--min-span-tokens", "-1"],
                ["--resplit-jsonl", "x.jsonl", "--min-span-tokens", "800", "--max-span-tokens", "800"],
                ["a.md", "--min-span-tokens", "80"],
            ):
                with self.assertRaises(SystemExit) as cm:
                    lumberchunker.main(argv)
                self.assertEqual(cm.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
