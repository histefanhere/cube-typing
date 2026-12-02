// Types layout keys into the page, the way a real keyboard would.
//
// Keys go to the focused text field, or to `fallback` when nothing typeable has
// focus. Each key first fires a keydown on the field, so the page's own key
// handlers (Tab restarts the test, Enter submits, ...) run; if none of them
// calls preventDefault, the key's text is inserted. Insertion uses execCommand
// so the field gets real `input` events (with inputType and data) and keeps its
// undo history.

const KEY_NAMES = { backspace: "Backspace", space: " ", enter: "Enter", tab: "Tab" };
const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "email", "tel", "password"]);

function isTypeable(el) {
  if (el instanceof HTMLTextAreaElement) return !el.disabled;
  return el instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(el.type) && !el.disabled;
}

function insert(el, text) {
  if (document.execCommand("insertText", false, text)) return;
  // Fallback for browsers without execCommand support on form fields.
  el.setRangeText(text, el.selectionStart, el.selectionEnd, "end");
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
}

function deleteBackward(el) {
  if (document.execCommand("delete")) return;
  let start = el.selectionStart, end = el.selectionEnd;
  if (start === end) {
    if (start === 0) return;
    start--;
  }
  el.setRangeText("", start, end, "end");
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
}

/**
 * Type one layout key ("a", "Key.space", ...) into the page.
 * @param {string} keyStr
 * @param {HTMLInputElement | HTMLTextAreaElement} fallback field to type into when no text field has focus
 */
export function typeKey(keyStr, fallback) {
  const key = keyStr.startsWith("Key.") ? KEY_NAMES[keyStr.slice(4)] : keyStr;
  if (key == null) throw new Error(`Unknown special key: ${keyStr.slice(4)}`);

  let el = document.activeElement;
  if (!isTypeable(el)) {
    el = fallback;
    el.focus();
  }

  const keydown = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  if (!el.dispatchEvent(keydown)) return; // a handler took over
  if (document.activeElement !== el || el.readOnly) return;

  const multiline = el instanceof HTMLTextAreaElement;
  if (key === "Backspace") deleteBackward(el);
  else if (key === "Enter") { if (multiline) insert(el, "\n"); }
  else if (key === "Tab") { if (multiline) insert(el, "\t"); }
  else insert(el, key);
}
