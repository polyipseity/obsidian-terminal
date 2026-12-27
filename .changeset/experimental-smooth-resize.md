---
"obsidian-terminal": minor
---

Adds an experimental Smooth resize option, off by default. The terminal text follows the pane while you drag it, except on Windows and with the canvas renderer, where it still moves every 100 ms. With the option on, when only the width changes, a full-screen program such as an editor keeps its old, cut-off picture on macOS and Linux until the pane stops moving. In a pop-out window, the text may still change only after the drag. ([GH#255](https://github.com/polyipseity/obsidian-terminal/pull/255) by [@janah01](https://github.com/janah01))
