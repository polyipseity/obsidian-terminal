---
"obsidian-terminal": patch
---

While a popout had focus, the plugin could cancel timers by number in the main window, stopping timers and intervals that belong to Obsidian or to other plugins. The plugin now cancels its timers in the window that holds them, and its timers still waiting in a popout when the popout closes move to another open window. ([GH#254](https://github.com/polyipseity/obsidian-terminal/pull/254) by [@janah01](https://github.com/janah01))
