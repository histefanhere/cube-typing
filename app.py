from flask import Flask, request, jsonify, render_template, send_from_directory
from pynput.keyboard import Key, Controller
import re
import logging
import webbrowser
import os
import yaml

logging.getLogger("werkzeug").setLevel(logging.WARNING)

app = Flask(__name__, static_folder="static", template_folder="templates")
# keep the YAML's layer order (top, middle, bottom) instead of sorting keys alphabetically
app.json.sort_keys = False

keyboard = Controller()

def press(button):
    keyboard.press(button)
    keyboard.release(button)


class Session:
    def __init__(self):
        config_path = os.path.join(os.path.dirname(__file__), 'my-layout-v4.yaml')
        with open(config_path, 'r') as file:
            self.config = yaml.safe_load(file)

        if 'initial_layer' not in self.config:
            raise ValueError("No initial_layer specified in config file")
        self.current_layer = self.config['initial_layer']
    
    def get_move_mapping(self, move):
        layers = self.config.get('layers', {})
        current_layer_config = layers.get(self.current_layer, {})
        return current_layer_config.get(move)
    
    def is_special_key(self, key_str):
        return key_str.startswith('Key.')
    
    def is_layer_switch(self, mapping):
        layers = self.config.get('layers', {})
        return mapping in layers
    
    def press_key(self, key_str):
        if self.is_special_key(key_str):
            # Handle special keys like Key.backspace, Key.space, Key.enter
            special_keys = {
                'backspace': Key.backspace,
                'space': Key.space,
                'enter': Key.enter,
                'tab': Key.tab
            }
            key_name = key_str.split('.')[1]
            if key_name in special_keys:
                press(special_keys[key_name])
            else:
                print(f"Unknown special key: {key_name}")
                return
        else:
            # Handle regular character keys
            press(key_str)

        self.current_layer = self.config['initial_layer']

    """
    Handle a move based on the current state.
    Returns a dict describing what happened, for display in the UI.
    """
    def handle_move(self, move: str):
        result = {"move": move, "layer_before": self.current_layer, "action": "none", "value": None}
        try:
            mapping = self.get_move_mapping(move)

            if mapping is None:
                print(f"No mapping found for move {move} on layer {self.current_layer}")
            elif self.is_layer_switch(mapping):
                # Switch to the new layer
                print(f"Switching from layer {self.current_layer} to layer {mapping}")
                self.current_layer = mapping
                result.update(action="layer", value=mapping)
            else:
                # Press the mapped key
                print(f"Pressing key: {mapping} for move {move} on layer {self.current_layer}")
                self.press_key(mapping)
                result.update(action="key", value=mapping)

        except Exception as ex:
            print("something didn't work", ex)
            result.update(action="error", value=str(ex))

        result["layer"] = self.current_layer
        return result

session = Session()


@app.get("/")
def index():
    return render_template("index.html")

@app.get("/api/config")
def api_config():
    return jsonify({
        "initial_layer": session.config["initial_layer"],
        "current_layer": session.current_layer,
        "layers": session.config.get("layers", {}),
    })

@app.post("/api/move")
def api_move():
    data = request.get_json(silent=True) or {}
    move = data.get("move", "")
    try:
        result = session.handle_move(move)
        return jsonify({"ok": True, **result})
    except Exception as ex:
        print("Error handling move:", ex)
        return jsonify({"ok": False, "error": str(ex)}), 500

if __name__ == "__main__":
    # Open in browser only on the initial run, not on the reloader
    if not os.environ.get("WERKZEUG_RUN_MAIN"):
        webbrowser.open_new('http://127.0.0.1:8000/')
        
    # Run the dev server
    app.run(host="127.0.0.1", port=8000, debug=True)