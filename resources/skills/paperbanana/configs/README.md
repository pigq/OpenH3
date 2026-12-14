# PaperBanana configuration

OpenH3's desktop Paper Figures assistant uses the signed-in cloud account for text and images. It reads the live account catalog and prices through `openh3_paperbanana`. No key, endpoint or media-provider selection is needed. The only local setting used in cloud mode is the optional public benchmark mirror `data.hf_endpoint`. An empty value selects Hugging Face directly.

## Optional manual provider

For standalone use outside the cloud tool, OpenH3 copies the template to the writable engine on first setup. Follow the paths in the imported skill's `engine-location.json`. Verify the gateway addresses and configure only the user-data copy of `configs/model_config.yaml`. Never send keys in chat or put them in the workspace, command line, environment assignments or application resources.

- Set `local_openai_api_key` for the text group. Use `local/<model>` for text.
- For diagrams choose `images/<model>` and set `openai_api_key` for the image group, or select a supported Gemini native image model and set `google_api_key`. Plots only need text.
- Check group membership and manual gateway prices with the venv interpreter and `-I -X utf8 <engine>/skill/list_models.py`. Use the same interpreter with `-I -X utf8 <engine>/skill/run.py --help` for standalone arguments. Pass content and caption via UTF-8 files. Use `--task plot --allow-plot-code` only after consent to run unsandboxed generated code.

Manual mode keeps the upstream multimodal workflow and its own billing. Cloud failures never switch to these settings automatically.
