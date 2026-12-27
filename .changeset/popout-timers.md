---
"obsidian-terminal": patch
---

While a pop-out window had focus, the plugin could stop timers in the main window that belong to Obsidian or to other plugins. A notice could then stay on screen, for example. The plugin now stops only its own timers, and closing a pop-out window no longer cancels timers that a terminal in another window is waiting for. ([GH#254](https://github.com/polyipseity/obsidian-terminal/pull/254) by [@janah01](https://github.com/janah01))
