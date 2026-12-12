---
name: paperbanana
description: Generate paper method diagrams and statistical plots from method text or data with reference retrieval, multiple candidates and iterative visual review. Use for paper figures, flowcharts, architecture diagrams and data plots.
---

<!-- OpenH3 replacement instructions. Upstream engine copyright 2026 Google LLC, Apache-2.0. See engine/LICENSE and engine/README.md. -->

# Paper figures

Run the bundled upstream PaperBanana engine. Inputs and reference images are sent to the configured model gateway. Before sending a paper or data, explain the gateway transfer. Ask for explicit consent before each plot run. It executes model-generated Python with local user permissions and has no security sandbox. Never claim editable SVG/PPT output.

## Locate the installation

Read `engine-location.json` next to the **loaded copy of this SKILL.md**. It supplies absolute `engine`, `venv` and `config` paths. Do not derive the engine from this imported skill's parent, guess an installation path, or run the adjacent upstream script. If the JSON or engine entry point is missing, stop and report that provisioning needs a retry/restart.

The entry point is `<engine>/skill/run.py`; its project root is `<engine>`. Configuration is `<config>` (`<engine>/configs/model_config.yaml`). Use the virtual environment's Python: `<venv>/Scripts/python.exe` on Windows, `<venv>/bin/python` elsewhere.

## First use

1. Check the venv interpreter's `--version`; Python 3.12 is required. If absent, check `py -3.12 --version` (Windows) or `python3.12 --version`. A Windows `python` command may be a Store alias; do not assume it works. If 3.12 is installed, use that interpreter to run `-m venv "<venv>"`. Otherwise give the Python 3.12 installation instructions and stop. Do not install another global Python automatically.
2. Reuse the environment when dependencies are available. Only if missing, install into this venv using its Python with `-I -m pip install -r "<engine>/requirements.txt"`. No global pip installs, web UI or service is needed. Check dependencies by importing google.genai, openai, anthropic, httpx, PIL, numpy, matplotlib, aiofiles, tqdm, json_repair, yaml, huggingface_hub and pyarrow.
3. Never open or display the credentials file in chat. The CLI checks the required fields locally before downloading reference data or calling models. `local_openai_api_key` needs the text token (default group); `openai_api_key` and `google_api_key` need the same image token (主流生图 group). Plots only use the text token. Ask the user to fill the required fields locally if missing. Never ask for tokens in chat, put them in commands/environment assignments, write them in the workspace/repository, or include config contents in logs.
4. The config base URLs must point to the user's gateway. Default: `https://hhapi.site.bhhaihuan.com` (`/v1` for both OpenAI clients). Keep unrelated provider keys empty. The CLI ignores inherited provider API-key/base-URL environment overrides so this config is authoritative; it does not alter system/user environment settings.
5. Explain the first-use downloads in advance. The reference set downloads once per task (about 241 MB for diagrams or 51 MB for plots, plus local extraction and the separate venv) using `data.hf_endpoint`, default `https://hf-mirror.com`. Leave it empty for direct Hugging Face access. If download fails, report the error and retry after fixing connectivity. Never silently disable retrieval.

## Inputs and execution

Collect method text or numeric data **and** a caption/visual intent. Ask one concise question if the intended caption is missing. Preserve the user's language for figure labels; include that requirement in the content file. Do not invent values.

Write UTF-8 content and caption files in the current workspace. Use `--content-file` and `--caption-file`. Never insert paper text or captions into a shell command. Pass arguments as separate values. On PowerShell use the call operator `&` with literal paths. Give every run a new directory, e.g. `<workspace>/output/paper-figures/<timestamp>/`. Quote paths, including Chinese paths.

Quick run (default):

```text
"<venv-python>" -I -X utf8 "<engine>/skill/run.py" --content-file "<workspace>/output/paper-figures/<timestamp>/content.txt" --caption-file "<workspace>/output/paper-figures/<timestamp>/caption.txt" --task diagram --output "<workspace>/output/paper-figures/<timestamp>/figure.png" --num-candidates 1 --max-critic-rounds 2 --figure-size 7-9cm
```

For numeric plots, use `--task plot --allow-plot-code` only after explicit permission to run the generated code. If the user declines, stop. Full mode, when the user requests finished/multiple/10 candidates: `--num-candidates 10 --max-critic-rounds 3`. First use starts with one candidate. Allow a long-running foreground process; do not launch a resident service. If cancelled, terminate the process tree and report cancellation; do not present partial output as a finished run.

Supported options:

- `--task diagram|plot`
- `--aspect-ratio 21:9|16:9|3:2` (Gemini native preserves the ratio; other Images models approximate landscape/portrait/square)
- `--figure-size 7-9cm` selects the 2K tier; smaller/larger choices are listed by `--help`.
- `--num-candidates`, `--max-critic-rounds`, `--exp-mode demo_full|demo_planner_critic`
- `--main-model-name`, `--image-gen-model-name`
- `--retrieval-setting auto` is the default. Use `none` only when explicitly requested, never to hide download/retrieval failures.

## Models and cost

Defaults: text `local/gpt-6.1-sol`; image `images/nano-banana-3`. Backups: `images/gpt-image-2.6-flare`, or Gemini native `gemini-3.1-flash-image`.

Before changing models, run:

```text
"<venv-python>" -I -X utf8 "<engine>/skill/list_models.py"
```

The live list reports model names, correct prefixes, configured token groups and current prices. `gateway.text_group` and `gateway.image_group` filter the corresponding lists. A listed model still needs permission on its route's token. Do not substitute a different model when a requested name is missing.

Text always uses `local/<gateway-model>` (the local prefix means OpenAI-compatible, not necessarily localhost). Images endpoints use `images/<gateway-model>`. Gemini native image models use their unprefixed names, preserving system instruction, aspect ratio and uppercase 1K/2K/4K parameters.

For **nano-banana-3**, figure size maps to lowercase `size` tiers (1k/2k/4k); default invocation above sends **2k**. The image API chooses its output aspect ratio; exact 21:9 is not guaranteed. Other Images models use 1536x1024 / 1024x1536 / 1024x1024 approximations and ignore figure-size tiers. Only gpt-image models receive quality/background/output_format parameters. Choose Gemini native when exact ratio and resolution controls are needed.

For a full `demo_full` run, estimate up to `N*(2+R)` image requests and `1+N*(2+R)` text requests, before retries/early stopping. Plots use text plus local rendering instead of image calls. For example, at $0.10/image, quick 1/2 is up to **$0.40 plus text**, full 10/3 up to **$5 plus text**. Read live pricing before stating a total. Before full mode or an expensive model, tell the user the estimate and that it may take tens of minutes; a request already specifying full mode authorizes it.

## Results and failures

Success requires exit code 0 **and** new absolute image paths printed by this run. Verify every reported file exists, decodes as an image and belongs to this run's output directory; then provide clickable paths so the user can open them in OpenH3 file preview. With multiple candidates, files use `_0`, `_1`, etc.; some candidates may fail independently. Report the number actually produced.

A nonzero exit code, no new paths, invalid images or a reported retrieval count of zero in an automatic retrieval run is a failure. Show the exit code and a concise, redacted stderr/error summary. Never use an older image as the new result. Do not print complete paper text, requests, config or credentials while diagnosing. The engine includes the checked-in OpenH3 patches; keep pipeline, prompts, guides and references intact.
