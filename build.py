"""Build the cube keyboard as a static site.

The output folder holds index.html, static/ and config.json (the layout as
JSON) and can be served by any static file host. Web Bluetooth only works over
HTTPS (or on localhost), so host it somewhere that serves HTTPS.

    python build.py                                  # my-layout-v4.yaml -> dist/
    python build.py --layout layouts/colemak.yaml --out site
"""
import argparse
import json
import os
import shutil

from app import DEFAULT_LAYOUT, HERE, load_layout


def build(layout_path, out_dir):
    config = load_layout(layout_path)
    out_real, here_real = os.path.realpath(out_dir), os.path.realpath(HERE)
    if os.path.commonpath([out_real, here_real]) == out_real:
        raise SystemExit(f"Refusing to replace {out_dir}: it contains the project itself")
    if os.path.exists(out_dir):
        shutil.rmtree(out_dir)
    shutil.copytree(os.path.join(HERE, "static"), os.path.join(out_dir, "static"))
    shutil.copy(os.path.join(HERE, "templates", "index.html"), os.path.join(out_dir, "index.html"))
    with open(os.path.join(out_dir, "config.json"), "w", encoding="utf-8") as file:
        json.dump({**config, "output": "browser"}, file, ensure_ascii=False, indent=2)


def main():
    parser = argparse.ArgumentParser(description="Build the cube keyboard as a static site.")
    parser.add_argument("--layout", default=DEFAULT_LAYOUT, help="layout YAML file (default: %(default)s)")
    parser.add_argument("--out", default=os.path.join(HERE, "dist"), help="output folder, replaced if it exists (default: %(default)s)")
    args = parser.parse_args()
    build(args.layout, args.out)
    print(f"Built {args.out} from {args.layout}")


if __name__ == "__main__":
    main()
