#!/usr/bin/env python3
"""Manual CLI only. For account prices use openh3_paperbanana action=quote."""
import argparse
import re
import sys
from pathlib import Path

import httpx
import yaml


def tokens(value):
    """NewAPI returns endpoint/group arrays, including group names with spaces."""
    if isinstance(value, list) and all(isinstance(item, str) for item in value):
        return value
    raise ValueError("Expected an array of gateway groups/endpoints")


def model_rows(catalog, text_group, image_group):
    if catalog.get("success") is not True or not isinstance(catalog.get("data"), list):
        raise ValueError("Invalid pricing response")
    rows = []
    for item in catalog["data"]:
        name = item["model_name"]
        endpoints = tokens(item["supported_endpoint_types"])
        if "gemini" in endpoints and "image" in name:
            kind, route, group = "IMAGE", name, image_group
        elif "image-generation" in endpoints:
            kind, route, group = "IMAGE", f"images/{name}", image_group
        elif "openai" in endpoints and "openai-video" not in endpoints:
            kind, route, group = "TEXT", f"local/{name}", text_group
        else:
            continue
        if group not in tokens(item["enable_groups"]):
            continue
        multiplier = catalog.get("model_group_ratio", {}).get(name, {}).get(
            group, catalog.get("group_ratio", {}).get(group)
        )
        if not isinstance(multiplier, (int, float)):
            raise ValueError(f"Missing group multiplier: {group}")
        expr = item.get("billing_expr", "")
        fixed = re.fullmatch(r"\s*fixed\(([\d.]+)\)\s*", expr)
        if fixed:
            price = f"${float(fixed[1]) * multiplier:g}/image"
        elif expr:
            price = f"({expr}) x {multiplier:g} USD"
        elif item.get("quota_type") == 1:
            price = f"${item['model_price'] * multiplier:g}/image"
        else:
            price = (f"${item['model_ratio'] * 2 * multiplier:g}/M input tokens; "
                     f"${item['model_ratio'] * 2 * item['completion_ratio'] * multiplier:g}/M output tokens")
        rows.append((kind, route, group, price))
    return sorted(rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=Path(__file__).resolve().parent.parent / "configs/model_config.yaml")
    args = parser.parse_args()
    print("Manual gateway catalog only. Use OpenH3 Paper Figures for cloud-account availability and prices.", file=sys.stderr)
    try:
        config = yaml.safe_load(args.config.read_text(encoding="utf-8-sig"))
        gateway = config["gateway"]
        response = httpx.get(gateway["base_url"].rstrip("/") + "/api/pricing", timeout=30)
        response.raise_for_status()
        rows = model_rows(response.json(), gateway["text_group"], gateway["image_group"])
        if not rows:
            raise ValueError("No models available in the configured groups")
        print("TYPE\tENGINE MODEL NAME\tTOKEN GROUP\tPRICE")
        for row in rows:
            print("\t".join(row))
    except (OSError, ValueError, KeyError, TypeError, httpx.HTTPError, yaml.YAMLError) as exc:
        print(f"Cannot list gateway models ({type(exc).__name__}). Check config, groups and gateway availability.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8", errors="replace")
    sys.exit(main())
