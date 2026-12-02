// Turns cube moves into key presses using a layout's layers.
//
// A layout has an initial layer and a set of named layers, each mapping moves
// ("R", "U'", ...) to either the name of another layer (switch to it) or a key
// to press ("a", "Key.space", ...). After a key is pressed the layout falls back
// to the initial layer.

/** Special keys a layout can name as "Key.<name>". */
export const SPECIAL_KEYS = ["backspace", "space", "enter", "tab"];

export class KeyMap {
  /** @param {{ initial_layer: string, layers: Record<string, Record<string, string>> }} config */
  constructor(config) {
    if (!config?.initial_layer) throw new Error("No initial_layer specified in the layout");
    this.config = config;
    this.layer = config.initial_layer;
  }

  isLayer(value) {
    return value != null && Object.hasOwn(this.config.layers ?? {}, value);
  }

  /**
   * Handle one move. Returns what happened:
   * { move, layer_before, action: "none" | "layer" | "key" | "error", value, layer }
   * For a "key" action the caller presses `value`.
   */
  handleMove(move) {
    const result = { move, layer_before: this.layer, action: "none", value: null };
    const value = this.config.layers?.[this.layer]?.[move];

    if (value == null) {
      // unmapped on this layer: nothing happens
    } else if (this.isLayer(value)) {
      this.layer = value;
      result.action = "layer";
      result.value = value;
    } else {
      const key = String(value);
      if (key.startsWith("Key.") && !SPECIAL_KEYS.includes(key.slice(4))) {
        result.action = "error";
        result.value = `Unknown special key: ${key.slice(4)}`;
      } else {
        this.layer = this.config.initial_layer;
        result.action = "key";
        result.value = key;
      }
    }

    result.layer = this.layer;
    return result;
  }
}
