"""Run the installed CLI against a synthetic Core pipe, without credentials or network."""
import base64
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from PIL import Image

ROOT = Path(__file__).resolve().parents[5] / "resources/skills/paperbanana"


class CloudTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.engine = Path(directory.name) / "临时 engine"
        shutil.copytree(ROOT, self.engine, ignore=shutil.ignore_patterns("data", "results", "model_config.yaml", "__pycache__"))
        (self.engine / "configs/model_config.yaml").write_text("api_keys: [broken: [secret-sentinel", encoding="utf8")
        self.output = self.engine.parent / "图.png"
        buf = io.BytesIO()
        Image.new("RGB", (128, 80), "red").save(buf, "PNG")
        self.png = base64.b64encode(buf.getvalue()).decode()
        for task in ("diagram", "plot"):
            directory = self.engine / "data/PaperBananaBench" / task
            (directory / "images").mkdir(parents=True)
            references = []
            for i in range(200):
                references.append(dict(id=f"ref_{i}", content="diagram " * 400, visual_intent="caption", path_to_gt_image="images/ref.png"))
            (directory / "images/ref.png").write_bytes(buf.getvalue())
            (directory / "ref.json").write_text(json.dumps(references), encoding="utf8")

    def invoke(self, replies, task="diagram", edit_refs=4, extra=()):
        # No model or authority travels in a request from the worker.
        initial = dict(content="实验 A=2 B=5", caption="测试", max_refs=edit_refs, context=32768, max_output=4096)
        payload = "\n".join(json.dumps(item) for item in [initial, *[dict(value=v) for v in replies]]) + "\n"
        result = subprocess.run(
            [sys.executable, "-I", "-B", "-X", "utf8", str(self.engine / "skill/run.py"),
             "--cloud-pipe", "--output", str(self.output), "--task", task, *extra],
            input=payload, text=True, encoding="utf8", timeout=100, capture_output=True,
            env={**os.environ, "HF_HUB_OFFLINE": "1", "OPENAI_API_KEY": "secret-sentinel"})
        self.assertNotIn("secret-sentinel", result.stderr + result.stdout)
        self.assertNotIn("实验", result.stderr)
        return result, [json.loads(line) for line in result.stdout.splitlines()]

    def test_diagram_retrieval_critique_and_edits_are_single_shot(self):
        selection = json.dumps({"top10_diagrams": [f"ref_{i}" for i in range(10)]})
        revise = json.dumps({"critic_suggestions": "fix labels", "revised_description": "updated"})
        stop = json.dumps({"critic_suggestions": "No changes needed.", "revised_description": "No changes needed."})
        result, calls = self.invoke([selection, "plan", "style", self.png, revise, self.png, stop])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([c["kind"] for c in calls], ["text", "text", "text", "image", "text", "image", "text", "done"])
        for item in calls:
            self.assertNotIn("model", item)
            if item["kind"] == "text":
                self.assertLess(len(item["prompt"]), 50000)
                self.assertNotIn(self.png[:60], item["prompt"])
        self.assertIn("实验", calls[1]["prompt"])
        self.assertEqual(len(calls[3]["references"]), 4)
        self.assertEqual(len(calls[5]["references"]), 1)
        self.assertIn("updated", calls[5]["prompt"])
        self.assertEqual(calls[-1]["saved"], [0])
        with Image.open(self.output) as img:
            img.verify()

    def test_text_only_image_model_and_failed_response_never_resubmit(self):
        result, calls = self.invoke(["plan", "style"], edit_refs=0, extra=("--retrieval-setting", "none"))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([c["kind"] for c in calls], ["text", "text", "image"])
        self.assertEqual(calls[-1]["references"], [])
        self.assertFalse(self.output.exists())

    def test_bad_critique_keeps_paid_draft_and_never_replays(self):
        for bad in ("invalid", '{"critic_suggestions":"fix labels"}'):
            with self.subTest(bad=bad):
                result, calls = self.invoke(["plan", "style", self.png, bad], extra=("--retrieval-setting", "none"))
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual([c["kind"] for c in calls], ["text", "text", "image", "text"])
                with Image.open(self.output.parent / "draft_0.png") as image:
                    image.verify()
                (self.output.parent / "draft_0.png").unlink()

    def test_batch_failure_stops_before_next_paid_candidate(self):
        result, calls = self.invoke(["plan", "style", self.png, "invalid", "plan2", "style2", self.png],
                                    extra=("--retrieval-setting", "none", "--num-candidates", "10"))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([c["kind"] for c in calls], ["text", "text", "image", "text"])
        self.assertTrue((self.output.parent / "draft_0.png").is_file())
        self.assertFalse((self.output.parent / "draft_1.png").exists())

    def test_plot_failed_render_does_not_regenerate_old_description(self):
        revise = json.dumps({"critic_suggestions": "fix code", "revised_description": "revised specification"})
        code = "import matplotlib.pyplot as plt\nplt.bar(['A','B'],[2,5])"
        result, calls = self.invoke(["plan", "initial style", "raise ValueError()", revise, code,
                                     '{"critic_suggestions":"No changes needed."}'],
                                    task="plot", extra=("--allow-plot-code", "--retrieval-setting", "none"))
        self.assertIn("revised specification", calls[4]["prompt"])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([c["kind"] for c in calls], ["text"] * 6 + ["done"])

    def test_plot_needs_consent_then_uses_only_text_and_local_rendering(self):
        blocked, calls = self.invoke([], task="plot")
        self.assertIn("--allow-plot-code", blocked.stderr)
        self.assertFalse(calls)
        code = "import matplotlib.pyplot as plt\nplt.bar(['A','B'],[2,5])"
        result, calls = self.invoke(["plan", "style", code, '{"critic_suggestions":"No changes needed."}'],
                                    task="plot", edit_refs=0, extra=("--allow-plot-code", "--retrieval-setting", "none"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([c["kind"] for c in calls], ["text"] * 4 + ["done"])
        self.assertIn("plt.bar", calls[3]["prompt"])
        self.assertTrue(self.output.is_file())


if __name__ == "__main__":
    unittest.main()
