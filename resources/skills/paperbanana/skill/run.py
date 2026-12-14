# Modified by OpenH3 to adapt the desktop CLI, task selection, configuration, downloads and output.
# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""
CLI entry point for PaperBanana Skill.
Generates publication-quality academic diagrams and plots from method text.
"""

import argparse
import asyncio
import base64
import json
import os
import shutil
import sys
from io import BytesIO
from pathlib import Path

# Ensure project root is on sys.path
PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from utils.critic_rounds import critic_round_indexes  # noqa: E402
from utils.legacy_generation_options import (  # noqa: E402
    FIGURE_SIZE_TO_IMAGE_SIZE,
    generation_additional_info,
)

FIGURE_SIZE_CHOICES = list(FIGURE_SIZE_TO_IMAGE_SIZE)


def build_additional_info(args) -> dict:
    """The per-candidate ``additional_info``, routed through the shared helper.

    Kept as a named seam so the wiring can be tested. Building this dict inline
    was the original defect: ``figure_size`` never reached the pipeline.
    """
    return generation_additional_info(args.aspect_ratio, args.figure_size)


def ensure_model_config():
    """Copy model_config.template.yaml to model_config.yaml if missing."""
    configs_dir = PROJECT_ROOT / "configs"
    config_path = configs_dir / "model_config.yaml"
    template_path = configs_dir / "model_config.template.yaml"
    if not config_path.exists() and template_path.exists():
        shutil.copy2(template_path, config_path)


DATASET_ROOT = "PaperBananaBench"
_PREPARE_REPO_ID = "dwzhu/PaperBananaBench"
_PREPARE_SPLITS = ("test", "ref")


def dataset_task_dir(task_name: str) -> Path:
    return PROJECT_ROOT / "data" / DATASET_ROOT / task_name


def task_dir_usable(task_dir: Path) -> bool:
    """Whether a task directory is complete enough to retrieve from.

    The download short-circuit uses this. ``ref.json`` and ``images/`` are
    both required, so a half-populated directory is downloaded again.
    """
    return (task_dir / "ref.json").exists() and (task_dir / "images").is_dir()


def _prepare_script_candidates() -> tuple[Path, ...]:
    """Where ``prepare`` lives, from a checkout or an installed skill.

    ``Path(__file__)`` is used instead of ``PROJECT_ROOT`` so a test (or a
    caller) can point the data directory elsewhere without hiding the script.
    """
    here = Path(__file__).resolve().parent
    return (
        here.parent / "scripts" / "prepare_bench.py",
        here / "scripts" / "prepare_bench.py",
        here / "prepare_bench.py",
    )


def _load_prepare():
    """Return ``prepare`` from ``scripts/prepare_bench.py`` when it ships here.

    ``import scripts.prepare_bench`` is fragile: ``scripts`` is not a package,
    and an installed skill is not always launched with the repo root on
    ``sys.path``. Loading by file location works from the project root and from
    a skill tree that still contains the script. Otherwise the vendored copy
    below is used, so a skill install that did not ship ``scripts/`` can still
    download the dataset.
    """
    cached = getattr(_load_prepare, "fn", None)
    if cached is not None:
        return cached

    import importlib.util

    for script in _prepare_script_candidates():
        if not script.is_file():
            continue
        spec = importlib.util.spec_from_file_location(
            "paperbanana_prepare_bench", script
        )
        if spec is None or spec.loader is None:
            continue
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        try:
            spec.loader.exec_module(module)
        except Exception:
            sys.modules.pop(spec.name, None)
            raise
        _load_prepare.fn = module.prepare
        return module.prepare

    _load_prepare.fn = _vendored_prepare
    return _vendored_prepare


def _missing_dataset_dependency(exc: ImportError) -> bool:
    name = getattr(exc, "name", None) or ""
    if name in {"huggingface_hub", "pyarrow", "pyarrow.parquet"}:
        return True
    text = str(exc)
    missing = "No module named" in text or "cannot import name" in text
    return missing and ("huggingface_hub" in text or "pyarrow" in text)


def _vendored_diagram_record(r):
    return {
        "id": r["id"],
        "content": r["content"],
        "visual_intent": r["visual_intent"],
        "path_to_gt_image": r["path_to_gt_image"],
        "category": r["category"],
        "additional_info": {
            "file_name": r["source_pdf"],
            "file_path": f"pdfs/{r['source_pdf']}",
            "diagram_page_num": r["diagram_page_num"],
            "method_section_title": r["method_section_title"],
            "width": r["width"],
            "height": r["height"],
            "rounded_ratio": r["rounded_ratio"],
        },
        "split": r["split"],
    }


def _vendored_plot_record(r):
    return {
        "id": r["id"],
        "content": json.loads(r["content"]),
        "visual_intent": r["visual_intent"],
        "path_to_gt_image": r["path_to_gt_image"],
        "original_category": r["original_category"],
        "additional_info": {
            "gt_code": r["gt_code"],
            "width": float(r["width"]),
            "height": float(r["height"]),
            "rounded_ratio": r["rounded_ratio"],
        },
        "difficulty": r["difficulty"],
        "category": r["category"],
    }


def _vendored_prepare(tasks, data_dir: Path, revision=None, parquet_dir=None):
    """Same behavior as ``scripts/prepare_bench.prepare``.

    Installed skills that do not include ``scripts/prepare_bench.py`` call this
    copy. Keep it in step with that script.
    """
    import pyarrow.parquet as pq

    out_root = data_dir / "PaperBananaBench"
    for task in tasks:
        task_dir = out_root / task
        (task_dir / "images").mkdir(parents=True, exist_ok=True)
        for split in _PREPARE_SPLITS:
            fname = f"data/{task}/{split}-00000-of-00001.parquet"
            if parquet_dir:
                path = Path(parquet_dir) / task / f"{split}-00000-of-00001.parquet"
            else:
                from huggingface_hub import hf_hub_download
                path = hf_hub_download(
                    _PREPARE_REPO_ID, fname, repo_type="dataset", revision=revision, token=False
                )
            rows = pq.read_table(path).to_pylist()
            records = []
            for r in rows:
                img = r.get("image") or {}
                if img.get("bytes"):
                    target = (task_dir / r["path_to_gt_image"]).resolve()
                    if target.parent != (task_dir / "images").resolve():
                        raise ValueError("Invalid reference image path")
                    target.write_bytes(img["bytes"])
                records.append(
                    _vendored_diagram_record(r)
                    if task == "diagram"
                    else _vendored_plot_record(r)
                )
            with open(task_dir / f"{split}.json", "w", encoding="utf-8") as f:
                json.dump(records, f, ensure_ascii=False, indent=4)
            print(f"{task}/{split}: {len(records)} samples -> {task_dir}")


def ensure_dataset(task_name: str):
    """Download PaperBananaBench for ``task_name`` when it is not already usable.

    The Hub dataset publishes Parquet (configs ``diagram`` and ``plot``, splits
    ``test`` and ``ref``). ``prepare`` writes
    ``data/PaperBananaBench/<task>/{test,ref}.json`` and ``images/``, the layout
    the Retriever and Planner already read. Image bytes are stored on the rows
    under the original ``path_to_gt_image`` names.
    """
    task_dir = dataset_task_dir(task_name)
    if task_dir_usable(task_dir):
        return
    try:
        prepare = _load_prepare()
        prepare([task_name], PROJECT_ROOT / "data")
    except ImportError as exc:
        if _missing_dataset_dependency(exc):
            print(
                "ERROR: huggingface_hub and pyarrow are required for automatic "
                "dataset download.\n"
                "Install them with: pip install huggingface_hub pyarrow",
                file=sys.stderr,
            )
            sys.exit(1)
        raise


def extract_final_image_b64(result: dict, exp_mode: str, task_name: str) -> str | None:
    """Return the base64-encoded final image from a pipeline result dict.

    Follows the same fallback order as demo.py:display_candidate_result.
    """
    prefix = f"target_{task_name}"

    # Highest available critic image, including rounds past the old 0–3 cap.
    for round_idx in reversed(critic_round_indexes(result, prefix)):
        key = f"{prefix}_critic_desc{round_idx}_base64_jpg"
        if result.get(key):
            return result[key]

    # Fallback: stylist (demo_full) or planner
    if exp_mode == "demo_full":
        key = f"target_{task_name}_stylist_desc0_base64_jpg"
    else:
        key = f"target_{task_name}_desc0_base64_jpg"
    return result.get(key)


def configure_runtime(args):
    """Check only the selected routes, before loading provider SDKs or data."""
    import yaml

    # A local process change only. Spawned plot workers inherit the same limited environment.
    keep = {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE",
            "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME", "APPDATA", "LOCALAPPDATA",
            "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "MPLCONFIGDIR",
            "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "HF_HUB_OFFLINE",
            "XDG_CACHE_HOME"}
    for key in tuple(os.environ):
        if key.upper() not in keep:
            os.environ.pop(key, None)

    if args.cloud_pipe:
        # Only the public benchmark mirror preference applies to cloud runs.
        try:
            config = yaml.safe_load((PROJECT_ROOT / "configs/model_config.yaml").read_text(encoding="utf-8-sig"))
            mirror = config.get("data", {}).get("hf_endpoint", "https://hf-mirror.com")
            return mirror if isinstance(mirror, str) else "https://hf-mirror.com"
        except (OSError, UnicodeError, AttributeError, yaml.YAMLError):
            return "https://hf-mirror.com"
    ensure_model_config()
    path = PROJECT_ROOT / "configs" / "model_config.yaml"
    try:
        cfg = yaml.safe_load(path.read_text(encoding="utf-8-sig"))
        keys, urls = cfg["api_keys"], cfg["base_urls"]
        main = args.main_model_name or cfg["defaults"]["main_model_name"]
        image = args.image_gen_model_name or cfg["defaults"]["image_gen_model_name"]
        if not main.startswith("local/") or not main[6:].strip():
            raise ValueError
        routes = [("local_openai_api_key", "local_openai_base_url")]
        if args.task == "diagram":
            if image.startswith("images/") and image[7:].strip():
                routes.append(("openai_api_key", "openai_base_url"))
            elif image.startswith("gemini-") and "image" in image:
                routes.append(("google_api_key", "gemini_base_url"))
            else:
                raise ValueError
        for key, url in routes:
            if not keys[key].strip() or keys[key].strip().startswith("<") or not urls[url].strip():
                raise ValueError
        return cfg.get("data", {}).get("hf_endpoint", "")
    except (OSError, UnicodeError, AttributeError, KeyError, TypeError, ValueError, yaml.YAMLError):
        raise SystemExit("For cloud generation, sign in to OpenH3 and use Paper Figures. Manual CLI only: check model_config.yaml, routes and keys.") from None


async def run(args):
    if args.task == "plot" and not args.allow_plot_code:
        raise SystemExit("Plots run generated Python locally without a sandbox. Consent requires --allow-plot-code.")
    if args.num_candidates < 1 or args.max_critic_rounds < 0:
        raise SystemExit("Specify positive candidates and non-negative critic rounds.")
    if args.cloud_pipe:
        from skill import cloud
        args.content, args.caption = cloud.start(args.output)
        args.main_model_name = args.image_gen_model_name = "openh3-cloud"
    if args.caption_file:
        args.caption = Path(args.caption_file).read_text(encoding="utf-8-sig").strip()
    content = Path(args.content_file).read_text(encoding="utf-8-sig") if args.content_file else args.content
    if not args.caption or not args.caption.strip() or not content.strip():
        raise SystemExit("A caption and content are required.")
    hf_endpoint = configure_runtime(args)
    if hf_endpoint:
        os.environ["HF_ENDPOINT"] = hf_endpoint
    if args.retrieval_setting in ("auto", "random"):
        ensure_dataset(args.task)

    # Late imports so env is ready
    from agents.planner_agent import PlannerAgent
    from agents.visualizer_agent import VisualizerAgent
    from agents.stylist_agent import StylistAgent
    from agents.critic_agent import CriticAgent
    from agents.retriever_agent import RetrieverAgent
    from agents.vanilla_agent import VanillaAgent
    from agents.polish_agent import PolishAgent
    from utils import config
    from utils.paperviz_processor import PaperVizProcessor

    exp_mode = args.exp_mode
    exp_config = config.ExpConfig(
        dataset_name="Demo",
        split_name="demo",
        task_name=args.task,
        exp_mode=exp_mode,
        retrieval_setting=args.retrieval_setting,
        planner_metaphor=args.planner_metaphor,
        main_model_name=args.main_model_name,
        image_gen_model_name=args.image_gen_model_name,
        work_dir=PROJECT_ROOT,
    )

    processor = PaperVizProcessor(
        exp_config=exp_config,
        vanilla_agent=VanillaAgent(exp_config=exp_config),
        planner_agent=PlannerAgent(exp_config=exp_config),
        visualizer_agent=VisualizerAgent(exp_config=exp_config),
        stylist_agent=StylistAgent(exp_config=exp_config),
        critic_agent=CriticAgent(exp_config=exp_config),
        retriever_agent=RetrieverAgent(exp_config=exp_config),
        polish_agent=PolishAgent(exp_config=exp_config),
    )

    num_candidates = args.num_candidates

    # Build data dicts
    data_list = []
    for i in range(num_candidates):
        data_list.append({
            "filename": f"skill_candidate_{i}",
            "caption": args.caption,
            "content": content,
            "visual_intent": args.caption,
            "additional_info": build_additional_info(args),
            "max_critic_rounds": args.max_critic_rounds,
        })

    # Process (parallel when multiple candidates)
    results = []
    async for result_data in processor.process_queries_batch(
        data_list, max_concurrent=1 if args.cloud_pipe else num_candidates, do_eval=False
    ):
        if args.cloud_pipe and "candidate_error" in result_data:
            raise SystemExit("Cloud candidate failed. Do not retry automatically.")
        results.append(result_data)

    if not results:
        print("ERROR: Pipeline returned no results.", file=sys.stderr)
        sys.exit(1)

    # Save images
    from PIL import Image

    output_path = Path(args.output).resolve()
    output_path.parent.mkdir(parents=True, exist_ok=True)

    saved_paths = []
    saved_indexes = []
    for idx, result in enumerate(results):
        b64 = extract_final_image_b64(result, exp_mode, args.task)
        if not b64:
            print(f"WARNING: No image produced for candidate {idx}.", file=sys.stderr)
            continue

        if "," in b64:
            b64 = b64.split(",")[1]
        try:
            image_data = base64.b64decode(b64)
            img = Image.open(BytesIO(image_data))
            img.load()
        except (ValueError, OSError, Image.DecompressionBombError):
            print(f"Invalid image for candidate {idx}.", file=sys.stderr)
            continue

        if num_candidates == 1:
            save_path = output_path
        else:
            stem = output_path.stem
            suffix = output_path.suffix or ".png"
            save_path = output_path.parent / f"{stem}_{idx}{suffix}"

        with save_path.open("xb" if args.cloud_pipe else "wb") as output:
            img.save(output, format="PNG")
        saved_indexes.append(idx)
        saved_paths.append(str(save_path))

    if not saved_paths:
        print("ERROR: No candidate produced an image.", file=sys.stderr)
        sys.exit(1)

    if args.cloud_pipe:
        cloud.finish(saved_indexes)
    for p in saved_paths:
        print(p)


def build_parser() -> argparse.ArgumentParser:
    """The CLI surface, separated from main() so it can be exercised in tests."""
    parser = argparse.ArgumentParser(
        description="PaperBanana Skill: generate academic diagrams/plots from text"
    )
    parser.add_argument("--content", type=str, default="",
                        help="Method section text to visualize")
    parser.add_argument("--content-file", type=str, default="",
                        help="Path to a file containing the method section text")
    parser.add_argument("--cloud-pipe", action="store_true", help=argparse.SUPPRESS)
    caption = parser.add_mutually_exclusive_group()
    caption.add_argument("--caption", type=str, help="Figure caption / visual intent")
    caption.add_argument("--caption-file", type=str, help="UTF-8 file containing the caption")
    parser.add_argument("--allow-plot-code", action="store_true",
                        help="Allow local execution of generated plot code without a sandbox")
    parser.add_argument("--task", type=str, default="diagram",
                        choices=["diagram", "plot"],
                        help="Task type: diagram or plot")
    parser.add_argument("--output", type=str, default="output.png",
                        help="Output image path (default: output.png)")
    parser.add_argument("--aspect-ratio", type=str, default="21:9",
                        choices=["21:9", "16:9", "3:2"],
                        help="Aspect ratio (default: 21:9)")
    parser.add_argument("--figure-size", type=str, default=None,
                        choices=FIGURE_SIZE_CHOICES,
                        help="Target figure width. Selects the provider image-size "
                             "tier (see FIGURE_SIZE_TO_IMAGE_SIZE). Omitted, the "
                             "provider default applies, as before.")
    parser.add_argument("--max-critic-rounds", type=int, default=2,
                        help="Max critic refinement rounds (default: 2)")
    parser.add_argument("--num-candidates", type=int, default=1,
                        help="Number of candidates to generate (default: 1)")
    parser.add_argument("--retrieval-setting", type=str, default="auto",
                        choices=["auto", "manual", "random", "none"],
                        help="Retrieval mode: auto (VLM selects refs), manual, random, or none (default: auto)")
    parser.add_argument("--planner-metaphor", action="store_true",
                        help="Enable diagram-only Planner visual-metaphor discovery before detailed description output")
    parser.add_argument("--main-model-name", type=str, default="",
                        help="Main model name for VLM agents (default: from config)")
    parser.add_argument("--image-gen-model-name", type=str, default="",
                        help="Model name for image generation (default: from config)")
    parser.add_argument("--exp-mode", type=str, default="demo_full",
                        choices=["demo_full", "demo_planner_critic"],
                        help="Pipeline mode: demo_full (Retriever+Planner+Stylist+Visualizer+Critic) or demo_planner_critic (Retriever+Planner+Visualizer+Critic, no Stylist) (default: demo_full)")

    return parser


def main():
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    args = build_parser().parse_args()
    try:
        asyncio.run(run(args))
    except Exception as exc:
        # SDK and YAML exceptions can include request data, signed URLs or tokens.
        raise SystemExit(f"PaperBanana failed ({type(exc).__name__}).") from None


if __name__ == "__main__":
    main()
