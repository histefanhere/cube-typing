"""Local server for the cube keyboard.

By default the cube types into the web page only, exactly like the static site
(see build.py). With --system-keys the server presses the keys on this machine
instead, so the cube types into whatever window has focus.

    python app.py                  # type into the page
    python app.py --system-keys    # type system-wide (needs pynput and a desktop session)
"""
import argparse
import ipaddress
import logging
import os
import webbrowser

import yaml
from flask import Flask, jsonify, render_template, request

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_LAYOUT = os.path.join(HERE, "my-layout-v4.yaml")

# Must match SPECIAL_KEYS in static/keymap.js.
SPECIAL_KEYS = ("backspace", "space", "enter", "tab")


def load_layout(path):
    """Read a layout YAML file into the config the page loads as config.json."""
    with open(path, encoding="utf-8") as file:
        config = yaml.safe_load(file)
    if "initial_layer" not in config:
        raise ValueError(f"No initial_layer specified in {path}")
    return {"initial_layer": config["initial_layer"], "layers": config.get("layers", {})}


def layout_keys(config):
    """Every key the layout can press (mapped values that aren't layer names)."""
    layers = config["layers"]
    return {str(v) for layer in layers.values() for v in (layer or {}).values()
            if v is not None and v not in layers}


class SystemKeyboard:
    """Presses keys on this machine, in whichever window has focus."""

    def __init__(self):
        # Imported here so the default mode runs without pynput or a display.
        from pynput.keyboard import Controller, Key
        self._keyboard = Controller()
        self._key = Key

    def press(self, key_str):
        if key_str.startswith("Key."):
            name = key_str[4:]
            if name not in SPECIAL_KEYS:
                raise ValueError(f"Unknown special key: {name}")
            key = getattr(self._key, name)
        else:
            key = key_str
        self._keyboard.press(key)
        self._keyboard.release(key)


def create_app(layout_path=DEFAULT_LAYOUT, system_keys=False):
    app = Flask(__name__, static_folder="static", template_folder="templates")
    # keep the YAML's layer order (top, middle, bottom) instead of sorting keys alphabetically
    app.json.sort_keys = False
    keyboard = SystemKeyboard() if system_keys else None

    @app.get("/")
    def index():
        return render_template("index.html")

    @app.get("/config.json")
    def config_json():
        # Read on every request, so edits to the layout show up on reload.
        config = load_layout(layout_path)
        return jsonify({**config, "output": "system" if keyboard else "browser"})

    if keyboard:
        @app.post("/api/press")
        def api_press():
            # get_json only accepts application/json, which other sites can't send
            # here without a CORS preflight this server never approves.
            key = (request.get_json(silent=True) or {}).get("key")
            if not isinstance(key, str) or key not in layout_keys(load_layout(layout_path)):
                return jsonify({"ok": False, "error": f"Not a key in the layout: {key!r}"}), 400
            try:
                keyboard.press(key)
            except Exception as ex:
                print("Error pressing key:", ex)
                return jsonify({"ok": False, "error": str(ex)}), 500
            print(f"Pressed {key}")
            return jsonify({"ok": True})

    return app


def is_loopback(host):
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return host == "localhost"


def main():
    parser = argparse.ArgumentParser(description="Serve the cube keyboard web UI.")
    parser.add_argument("--system-keys", action="store_true",
                        help="press keys system-wide on this machine instead of typing into the page")
    parser.add_argument("--layout", default=DEFAULT_LAYOUT, help="layout YAML file (default: %(default)s)")
    parser.add_argument("--host", default="127.0.0.1", help="address to listen on (default: %(default)s)")
    parser.add_argument("--port", type=int, default=8000, help="port to listen on (default: %(default)s)")
    parser.add_argument("--no-browser", action="store_true", help="don't open the UI in a browser")
    parser.add_argument("--debug", action="store_true", help="run Flask in debug mode with auto-reload")
    args = parser.parse_args()

    load_layout(args.layout)  # fail fast on a bad layout
    if args.system_keys and not is_loopback(args.host):
        print(f"Warning: --system-keys on {args.host} lets anyone who can reach it type on this machine.")

    logging.getLogger("werkzeug").setLevel(logging.WARNING)
    app = create_app(args.layout, system_keys=args.system_keys)

    url = f"http://{'127.0.0.1' if args.host in ('0.0.0.0', '::') else args.host}:{args.port}/"
    print(f"Cube keyboard on {url} ({'system-wide keys' if args.system_keys else 'typing into the page'})")
    # Open the browser only on the initial run, not again from the reloader.
    if not args.no_browser and not os.environ.get("WERKZEUG_RUN_MAIN"):
        webbrowser.open_new(url)

    app.run(host=args.host, port=args.port, debug=args.debug)


if __name__ == "__main__":
    main()
