"""Focused checks for the permitted engine patches; no paid/network calls."""
import ast
import asyncio
import base64
import contextlib
import importlib.util
import io
import multiprocessing
import os
import sys
import json
import tempfile
import subprocess
import unittest
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

ROOT = Path(__file__).resolve().parents[5] / "resources/skills/paperbanana"
sys.path.insert(0, str(ROOT))
for name in list(os.environ):
    if name.endswith(("_API_KEY", "_BASE_URL")):
        os.environ.pop(name)


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


run = load("paperbanana_run", ROOT / "skill/run.py")
models = load("paperbanana_models", ROOT / "skill/list_models.py")
from utils import generation_utils as gen
from utils.plot_execution import execute_plot_code_worker
from utils.paperviz_processor import PaperVizProcessor
from PIL import Image


class TaskTests(unittest.TestCase):
    def test_result_extraction_both_tasks_and_fallbacks(self):
        for task in ("diagram", "plot"):
            prefix = f"target_{task}"
            result = {f"{prefix}_critic_desc5_base64_jpg": "latest",
                      f"{prefix}_critic_desc0_base64_jpg": "first"}
            self.assertEqual(run.extract_final_image_b64(result, "demo_full", task), "latest")
            self.assertEqual(run.extract_final_image_b64({f"{prefix}_stylist_desc0_base64_jpg": "style"}, "demo_full", task), "style")
            self.assertEqual(run.extract_final_image_b64({f"{prefix}_desc0_base64_jpg": "plan"}, "demo_planner_critic", task), "plan")
            self.assertIsNone(run.extract_final_image_b64({}, "demo_full", task))

    def test_cli_passes_task_and_reads_mirror_before_dataset_import(self):
        tree = ast.parse((ROOT / "skill/run.py").read_text(encoding="utf-8"))
        config_call = next(n for n in ast.walk(tree) if isinstance(n, ast.Call)
                           and isinstance(n.func, ast.Attribute) and n.func.attr == "ExpConfig")
        task_arg = next(n for n in config_call.keywords if n.arg == "task_name")
        self.assertEqual(ast.unparse(task_arg.value), "args.task")
        body = next(n for n in tree.body if isinstance(n, ast.AsyncFunctionDef) and n.name == "run").body
        snippets = [ast.unparse(n) for n in body]
        self.assertLess(next(i for i, n in enumerate(snippets) if "HF_ENDPOINT" in n),
                        next(i for i, n in enumerate(snippets) if "ensure_dataset(args.task)" in n))

    def test_public_data_never_uses_an_ambient_hub_token(self):
        import huggingface_hub
        with tempfile.TemporaryDirectory() as temp:
            for prepare in (run._load_prepare(), run._vendored_prepare):
                with patch.object(huggingface_hub, "hf_hub_download", side_effect=OSError("offline")) as download:
                    with self.assertRaises(OSError):
                        prepare(["diagram"], Path(temp))
                    self.assertIs(download.call_args.kwargs.get("token"), False)

    def test_windows_pipe_encoding_and_no_plot_without_consent(self):
        with tempfile.TemporaryDirectory() as folder:
            import shutil
            engine = Path(folder) / "中文 目录" / "engine"
            shutil.copytree(ROOT, engine, ignore=shutil.ignore_patterns("data", "results", "model_config.yaml", "__pycache__"))
            proc = subprocess.run([sys.executable, "-B", str(engine / "skill/run.py"), "--task", "plot",
                                   "--caption", "图", "--content", "data"],
                                  env={**os.environ, "PYTHONIOENCODING": "gbk", "HF_HUB_OFFLINE": "1"},
                                  capture_output=True, timeout=30)
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("--allow-plot-code", proc.stderr.decode("utf-8", "replace"))
            self.assertFalse((engine / "data").exists())

    def test_windows_spawn_plot_execution(self):
        with ProcessPoolExecutor(max_workers=1, mp_context=multiprocessing.get_context("spawn")) as pool:
            result = pool.submit(execute_plot_code_worker,
                                 "import matplotlib.pyplot as plt\nplt.bar(['A','B'], [2,5])", 72).result(timeout=60)
        image = Image.open(io.BytesIO(base64.b64decode(result)))
        self.assertGreater(image.width, 100)
        self.assertGreater(image.height, 100)


class RoutesTests(unittest.IsolatedAsyncioTestCase):
    async def test_missing_credentials_stop_before_download(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, {"LOCAL_OPENAI_API_KEY": "ignored"}), \
             patch.object(run, "PROJECT_ROOT", Path(temp)), patch.object(run, "ensure_dataset", side_effect=AssertionError):
            cfg = Path(temp) / "configs"
            cfg.mkdir()
            (cfg / "model_config.yaml").write_bytes((ROOT / "configs/model_config.template.yaml").read_bytes())
            args = run.build_parser().parse_args(["--caption", "test", "--content", "test"])
            with self.assertRaisesRegex(SystemExit, "model_config.yaml"):
                await run.run(args)

    async def test_automatic_retrieval_rejects_unusable_references(self):
        from agents.retriever_agent import RetrieverAgent
        with tempfile.TemporaryDirectory() as folder:
            agent = RetrieverAgent(exp_config=SimpleNamespace(main_model_name="local/test", task_name="diagram",
                                                              temperature=1, work_dir=Path(folder)))
            ds = Path(folder) / "data/PaperBananaBench/diagram"
            ds.mkdir(parents=True)
            (ds / "ref.json").write_text(json.dumps([{"id": "ref", "content": "sample", "visual_intent": "demo"}]))
            for ids in ([], ["unknown"], ["unknown", "ref"]):
                with patch.object(gen, "call_model_with_retry_async", return_value=[json.dumps({"top10_diagrams": ids})]):
                    query = {"content": "demo", "visual_intent": "test"}
                    if "ref" in ids:
                        self.assertEqual((await agent.process(query))["top10_references"], ["ref"])
                    else:
                        with self.assertRaisesRegex(RuntimeError, "references"):
                            await agent.process(query)

    async def test_text_failure_raises_without_printing_provider_error(self):
        client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(
            create=AsyncMock(side_effect=ValueError("sensitive-sentinel")))))
        output = io.StringIO()
        with contextlib.redirect_stdout(output), self.assertRaises(RuntimeError):
            await gen._openai_compatible_chat_with_retry(
                client=client, provider_name="local", model_name="test", contents=[],
                config=dict(system_prompt="", temperature=1, candidate_num=1, max_completion_tokens=3),
                max_attempts=1, retry_delay=0, error_context="", token_param="max_tokens", log_style="provider")
        self.assertNotIn("sensitive-sentinel", output.getvalue())

    async def test_failed_download_does_not_rebill_or_log_signed_urls(self):
        item = SimpleNamespace(b64_json=None, url="https://example.test/figure?sig=secret-sentinel")
        create = AsyncMock(return_value=SimpleNamespace(data=[item]))
        http = AsyncMock()
        http.__aenter__.return_value.get.side_effect = gen.httpx.ReadTimeout(item.url)
        output = io.StringIO()
        with patch.object(gen, "openai_client", SimpleNamespace(images=SimpleNamespace(generate=create))), \
             patch.object(gen.httpx, "AsyncClient", return_value=http), contextlib.redirect_stdout(output):
            result = await gen.call_openai_image_generation_with_retry_async("model", "prompt", {}, 3, 0)
        self.assertEqual(result, ["Error"])
        self.assertEqual(create.await_count, 1)
        self.assertEqual(http.__aenter__.return_value.get.await_count, 3)
        self.assertNotIn("secret-sentinel", output.getvalue())

    async def test_critic_early_stop_and_maximum_rounds_for_both_tasks(self):
        for task in ("diagram", "plot"):
            for stop in (True, False):
                processor = object.__new__(PaperVizProcessor)
                processor.exp_config = SimpleNamespace(main_model_name="local/test", image_gen_model_name="images/test")
                async def critique(data, source):
                    index = data["current_critic_round"]
                    data[f"target_{task}_critic_suggestions{index}"] = "No changes needed." if stop else "Revise labels"
                    return data
                async def visualize(data):
                    index = data["current_critic_round"]
                    data[f"target_{task}_critic_desc{index}_base64_jpg"] = f"image-{index}"
                    return data
                processor.critic_agent = SimpleNamespace(process=AsyncMock(side_effect=critique))
                processor.visualizer_agent = SimpleNamespace(process=AsyncMock(side_effect=visualize))
                result = await processor._run_critic_iterations({f"target_{task}_stylist_desc0_base64_jpg": "initial"}, task, 3)
                self.assertEqual(processor.critic_agent.process.await_count, 1 if stop else 3)
                self.assertEqual(processor.visualizer_agent.process.await_count, 0 if stop else 3)
                self.assertEqual(result["eval_image_field"], f"target_{task}_stylist_desc0_base64_jpg" if stop else f"target_{task}_critic_desc2_base64_jpg")

    async def test_candidate_failure_keeps_other_nine_candidates(self):
        processor = object.__new__(PaperVizProcessor)
        processor.exp_config = SimpleNamespace(exp_mode="demo_full", retrieval_setting="auto", max_critic_rounds=3)
        processor.retriever_agent = SimpleNamespace(process=AsyncMock(side_effect=lambda doc, **_: doc))
        async def process(doc, **_):
            if doc["filename"] == "candidate_3":
                raise ValueError("model output invalid")
            return {**doc, "target_diagram_desc0_base64_jpg": "image"}
        processor.process_single_query = process
        results = [r async for r in processor.process_queries_batch(
            [{"filename": f"candidate_{i}"} for i in range(10)], max_concurrent=10, do_eval=False)]
        self.assertEqual(len(results), 10)
        self.assertEqual(sum("candidate_error" in r for r in results), 1)
        self.assertEqual(sum("target_diagram_desc0_base64_jpg" in r for r in results), 9)

    async def test_no_images_is_a_nonzero_cli_failure(self):
        from utils.config import ExpConfig
        with tempfile.TemporaryDirectory() as temp:
            args = run.build_parser().parse_args(["--caption", "test", "--content", "test", "--task", "plot", "--allow-plot-code",
                                                 "--num-candidates", "1", "--output", str(Path(temp) / "figure.png"),
                                                 "--main-model-name", "local/test", "--image-gen-model-name", "images/test"])
            async def batch(*_, **__):
                yield {"candidate_error": "ValueError"}
            processor = SimpleNamespace(process_queries_batch=batch)
            config = SimpleNamespace(task_name="plot")
            cfg = Path(temp) / "configs"
            cfg.mkdir()
            (cfg / "model_config.yaml").write_text("api_keys: {local_openai_api_key: test}\nbase_urls: {local_openai_base_url: https://example.test}")
            with patch.dict(os.environ, {"OPENAI_API_KEY": "inherited-wrong-provider", "GEMINI_BASE_URL": "https://wrong.test",
                                         "HF_TOKEN": "ignored", "GOOGLE_GENAI_USE_VERTEXAI": "true", "OPENAI_LOG": "debug"}), \
                 patch.object(run, "PROJECT_ROOT", Path(temp)), \
                 patch.object(run, "ensure_model_config"), patch.object(run, "ensure_dataset"), \
                 patch("utils.config.ExpConfig", return_value=config), \
                 patch("utils.paperviz_processor.PaperVizProcessor", return_value=processor), \
                 patch("agents.planner_agent.PlannerAgent"), patch("agents.visualizer_agent.VisualizerAgent"), \
                 patch("agents.stylist_agent.StylistAgent"), patch("agents.critic_agent.CriticAgent"), \
                 patch("agents.retriever_agent.RetrieverAgent"), patch("agents.vanilla_agent.VanillaAgent"), \
                 patch("agents.polish_agent.PolishAgent"):
                with self.assertRaises(SystemExit) as exit_code:
                    await run.run(args)
                self.assertEqual(exit_code.exception.code, 1)
                self.assertNotIn("OPENAI_API_KEY", os.environ)
                self.assertNotIn("GEMINI_BASE_URL", os.environ)
                for name in ("HF_TOKEN", "GOOGLE_GENAI_USE_VERTEXAI", "OPENAI_LOG"):
                    self.assertNotIn(name, os.environ)
            self.assertFalse((Path(temp) / "figure.png").exists())

    async def dispatch(self, model, ratio="21:9", size="2k"):
        return await gen.dispatch_image_generation(model, prompt="diagram", contents=[], system_prompt="system",
                                                    temperature=1.0, aspect_ratio=ratio, image_size=size,
                                                    gemini_config_args={"system_instruction": "system"})

    async def test_images_strip_prefix_and_only_gpt_gets_special_parameters(self):
        with patch.object(gen, "call_openai_image_generation_with_retry_async", new_callable=AsyncMock) as call:
            await self.dispatch("images/nano-banana-3")
            self.assertEqual(call.call_args.kwargs["model_name"], "nano-banana-3")
            self.assertEqual(call.call_args.kwargs["config"], {"size": "2k"})
            await self.dispatch("images/new-provider", "1:1")
            self.assertEqual(call.call_args.kwargs["config"], {"size": "1024x1024"})
            await self.dispatch("images/gpt-image-2.6-flare", "2:3")
            self.assertEqual(call.call_args.kwargs["config"], {
                "size": "1024x1536", "quality": "high", "background": "opaque", "output_format": "png"})

    async def test_gemini_preserves_native_parameters_and_uppercase_size(self):
        with patch.object(gen, "call_gemini_with_retry_async", new_callable=AsyncMock) as call:
            await self.dispatch("gemini-3.1-flash-image")
            config = call.call_args.kwargs["config"]
            self.assertEqual(config.image_config.image_size, "2K")
            self.assertEqual(config.image_config.aspect_ratio, "21:9")
            self.assertEqual(config.system_instruction, "system")
            self.assertEqual(config.response_modalities, ["IMAGE"])

    async def test_images_accept_url_and_base64_without_extra_parameters(self):
        create = AsyncMock(return_value=SimpleNamespace(data=[SimpleNamespace(b64_json="aW1hZ2U=", url=None)]))
        with patch.object(gen, "openai_client", SimpleNamespace(images=SimpleNamespace(generate=create))):
            self.assertEqual(await gen.call_openai_image_generation_with_retry_async("model", "prompt", {"size": "2k"}, 1, 0), ["aW1hZ2U="])
            self.assertEqual(create.call_args.kwargs, {"model": "model", "prompt": "prompt", "n": 1, "size": "2k"})
            create.return_value = SimpleNamespace(data=[SimpleNamespace(b64_json=None, url="https://example.test/figure.png")])
            response = SimpleNamespace(content=b"downloaded", raise_for_status=lambda: None)
            http = AsyncMock()
            http.__aenter__.return_value.get.return_value = response
            with patch.object(gen.httpx, "AsyncClient", return_value=http):
                self.assertEqual(await gen.call_openai_image_generation_with_retry_async("model", "prompt", {}, 1, 0), [base64.b64encode(b"downloaded").decode()])


class ModelListTests(unittest.TestCase):
    def test_malformed_config_does_not_print_secret_lines(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "model_config.yaml"
            config.write_text("api_keys: [invalid: [ secret-sentinel", encoding="utf-8")
            error = io.StringIO()
            with patch.object(sys, "argv", ["list_models.py", "--config", str(config)]), contextlib.redirect_stderr(error):
                self.assertEqual(models.main(), 1)
            self.assertNotIn("secret-sentinel", error.getvalue())

    def test_gateway_base_urls_are_passed_to_both_sdk_clients(self):
        config = {"api_keys": {"google_api_key": "image", "openai_api_key": "image", "local_openai_api_key": "text"},
                  "base_urls": {"gemini_base_url": "https://gateway.test", "openai_base_url": "https://gateway.test/v1",
                                "local_openai_base_url": "https://gateway.test/v1"}}
        with patch.object(gen, "model_config", config), patch.object(gen.genai, "Client") as gemini, \
             patch.object(gen, "AsyncOpenAI") as openai:
            gen.reinitialize_clients()
            self.assertEqual(gemini.call_args.kwargs["http_options"].base_url, "https://gateway.test")
            self.assertEqual(openai.call_args_list[0].kwargs, {"api_key": "image", "base_url": "https://gateway.test/v1"})
            self.assertEqual(openai.call_args_list[1].kwargs, {"api_key": "text", "base_url": "https://gateway.test/v1"})
        gen.reinitialize_clients()

    def test_separate_token_groups_prices_and_routes(self):
        catalog = {"success": True, "group_ratio": {"default": 0.5, "主流生图": 1},
                   "model_group_ratio": {"text": {"default": 0.23}}, "data": [
                       {"model_name": "image", "supported_endpoint_types": ["image-generation"],
                        "enable_groups": ["主流生图"], "billing_expr": "fixed(0.10)"},
                       {"model_name": "text", "supported_endpoint_types": ["openai"],
                        "enable_groups": ["default"], "billing_expr": "p*2+c*10"},
                       {"model_name": "video", "supported_endpoint_types": ["openai-video", "openai"],
                        "enable_groups": ["default"]}]}
        self.assertEqual(models.model_rows(catalog, "default", "主流生图"), [
            ("IMAGE", "images/image", "主流生图", "$0.1/image"),
            ("TEXT", "local/text", "default", "(p*2+c*10) x 0.23 USD")])
        self.assertEqual(models.model_rows(catalog, "unavailable", "unavailable"), [])
        with self.assertRaises(ValueError):
            models.model_rows({"success": False}, "default", "主流生图")


if __name__ == "__main__":
    unittest.main()
