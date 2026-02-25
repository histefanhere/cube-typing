import {
  connectSmartPuzzle,
  debugKeyboardConnect,
} from "https://cdn.cubing.net/v0/js/cubing/bluetooth";

const debug = new URL(location.href).searchParams.get("debug-keyboard") === "true";

const status = document.getElementById("status");
const logBox = document.getElementById("log");
const connectButton = document.getElementById("connect");
const player = document.getElementById("player");
const testInput = document.getElementById("testInput");

function log(line, cls = "") {
  const p = document.createElement("div");
  if (cls) p.className = cls;
  p.textContent = line;
  logBox.appendChild(p);
  logBox.scrollTop = logBox.scrollHeight;
}

async function postMove(moveStr) {
  try {
    await fetch("/api/move", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ move: moveStr }),
    });
  } catch (e) {
    log("POST failed: " + (e && e.message ? e.message : e), "warn");
  }
}

async function connect() {
  connectButton.disabled = true;
  status.textContent = "Connecting…";
  try {
    const puzzle = debug ? await debugKeyboardConnect() : await connectSmartPuzzle();
    status.textContent = "Connected ✔";
    status.className = "ok";
    connectButton.textContent = "Connected";
    log("Connected to puzzle.");
        testInput.focus();

    // Receive individual “leaf” moves
    puzzle.addAlgLeafListener((e) => {
      const leaf = e.latestAlgLeaf;
      const s = (leaf && typeof leaf.toString === "function") ? leaf.toString() : String(leaf);
      log("Move: " + s);
      postMove(s);
      
      player.experimentalAddAlgLeaf(leaf, { animate: true, cancel: true });
    });
  } catch (err) {
    status.textContent = "Failed to connect. Try again.";
    status.className = "warn";
    connectButton.disabled = false;
    log("Connect error: " + (err && err.message ? err.message : err), "warn");
  }
}

document.getElementById("connect").addEventListener("click", connect);