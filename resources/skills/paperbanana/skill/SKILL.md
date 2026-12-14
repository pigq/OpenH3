---
name: paperbanana
description: Generate paper method diagrams and statistical plots from method text or data using OpenH3 cloud models, reference retrieval and iterative review. Use for paper figures, flowcharts, architecture diagrams and data plots.
---

<!-- OpenH3 replacement instructions. Upstream engine copyright 2026 Google LLC, Apache-2.0. See engine/LICENSE and engine/README.md. -->

# Paper figures

Use the built-in **Paper Figures** desktop assistant and its `openh3_paperbanana` tool. It runs the bundled Python engine. A signed-in OpenH3 cloud account covers both text and images. Never ask for a key, open the credentials file, copy a token, inspect process secrets, or start a local server. No separate image-provider selection is needed.

## Before generating

1. Collect the methods text or raw numeric data and the caption or visual intent. Ask about missing information. Keep the requested label language. Never invent data.
2. Call `openh3_paperbanana` with `{"action":"quote","task":"diagram"}` or `{"action":"quote","task":"plot"}` **before** downloads or paid work. This reads account availability and prices without generating. Use quick mode on first use. For a requested subsequent full run include `"full":true`. Retrieval defaults to automatic. Set `"retrieve":false` only on explicit request.
3. On `CLOUD_AUTH_REQUIRED`, ask the user to sign in under OpenH3 cloud account settings, then stop. If the tool itself is absent, use the desktop Paper Figures assistant with a tools-capable conversation model and the enabled skill. Report a missing installation or outdated Core if necessary. Never silently switch to manual credentials or another tool.
4. Tell the user which models will run, the estimated cost and what is sent. The gateway receives the supplied text/data and selected reference material. The text route reviews descriptions and plot code, without seeing pixels. For diagrams the image model can use up to four visual style examples and the previous draft for revisions. Text-to-image-only models use text descriptions. The requested layout is approximate. Check actual output dimensions.
5. **Every plot run requires explicit permission** to execute generated Python locally with the user's permissions. Its separate worker is unsandboxed. Explain this and wait. If declined, stop.

## Prices and model selection

Default text is `gpt-6.1-sol`, image is `nano-banana-2`. Use exact catalog IDs in quote fields `text_model` and `image_model` for requested changes. Omit the image field for plots. A missing model returns available IDs without a quote ID. Report it and let the user choose. Never make a paid fallback call.

Use the returned `max_image_calls`, `max_text_calls`, `image.price` and `text.quotes`. Show USD per image or request, respect a starting price (`from`), and mark absent prices unknown. Token and request rates already include the group multiplier. Dynamic expressions use the specified group ratio and actual usage. Do not evaluate arbitrary expressions or invent a fixed total. Prices are estimates. The gateway settles actual usage, including any applicable surcharges.

- Quick mode uses one candidate and up to two revisions. At $0.08 per image, a diagram costs about $0.08–$0.24 for images plus up to five text calls. A plot uses up to eight text calls and no paid image calls.
- Full mode uses ten candidates and up to three revisions each. At the same rate the image portion is at most $3.20 plus text. Allow tens of minutes or longer. Before a full run or model switch, give the estimate and wait for confirmation unless the user already requested it.

## First use and execution

Read `engine-location.json` beside the loaded copy of this file for absolute `engine` and `venv` paths. If missing, report incomplete provisioning and restart the client. The writable engine and environment are outside the workspace. Do not guess paths. Explain the one-time downloads in advance. Python 3.12 and the listed dependencies are required. Automatic reference downloads use anonymous access (about 241 MB for diagrams or 51 MB for plots, plus cache and extraction). Never disable retrieval to hide a failure.

Check the venv interpreter first (`<venv>/Scripts/python.exe` on Windows, `<venv>/bin/python` elsewhere). If absent, locate Python 3.12 using `py -3.12`, `python3.12` or `uv python find --no-python-downloads 3.12`. Check its version, then create the environment with that interpreter and `-I -m venv "<venv>"`. If unavailable, explain how to install Python 3.12 and stop. Reuse installed dependencies. Check imports of google.genai, openai, anthropic, httpx, PIL, numpy, matplotlib, aiofiles, tqdm, json_repair, yaml, huggingface_hub and pyarrow. Install missing dependencies only in that environment via its Python with `-I -m pip install -r "<engine>/requirements.txt"`. Use literal paths and separate arguments, with PowerShell's call operator on Windows.

Write two new UTF-8 text files inside the current workspace. Never put paper data in command arguments. Call the tool with these workspace-relative paths and the latest quote ID, for example

```json
{
  "action": "run",
  "quote_id": "<from quote>",
  "content_file": "output/paper-figures/input-001/content.txt",
  "caption_file": "output/paper-figures/input-001/caption.txt"
}
```

Every run requires the user's one-time confirmation in the desktop dialog. Never click it, simulate consent or bypass it. On `PAPERBANANA_NOT_APPROVED`, stop. Add `"allow_plot_code":true` only for an approved plot. Quotes expire in 30 minutes and are single-use. If setup takes longer, get a fresh quote and check the price again **before** starting. A changed account requires a new user decision. Do not run `run.py` directly for cloud use.

## Results and failures

Return clickable paths from this run's `paths` after verifying the new PNGs exist and decode. When `partial` is true, return the recovered draft paths, explain the error, and stop. Report call counts only when supplied. Remind the user to verify numbers, labels and logic. Do not promise editable vectors or slides.

On failure or cancellation, stop. Report the stage and safe error code. Earlier calls may have been billed. Never automatically repeat a run, reuse an old result, or print requests, configs, environment variables or model responses. If uncertain, check account usage before the user decides to retry. For insufficient balance, report `CLOUD_MEDIA_QUOTA`. For setup or reference failures check the venv and download connectivity.

## Optional manual mode

Only when the user explicitly wants their own provider, refer to `<engine>/configs/README.md`. The standalone `skill/run.py` and `skill/list_models.py` use the manual gateway and its pricing. Keep private values out of chat, commands, environment assignments, logs and workspace files. Plot consent is still mandatory.
