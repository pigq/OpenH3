# PaperBanana configuration

OpenH3 copies `model_config.template.yaml` into the writable engine on first setup. Enter credentials only in the user-data copy named `model_config.yaml`. Use the paths in the imported skill’s `engine-location.json`.

The text client uses `local_openai_api_key`. Diagram generation additionally needs `openai_api_key` for Images or `google_api_key` for Gemini. Verify the gateway addresses before supplying keys. Public reference downloads use anonymous access.

The template contains placeholders. Never put a populated configuration in the application resources or a workspace.
