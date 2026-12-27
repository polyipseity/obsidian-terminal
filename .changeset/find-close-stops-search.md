---
"obsidian-terminal": patch
---

After Find is closed, the terminal no longer searches again each time output pauses. That search replaced the selection with a match and used more CPU the longer the scrollback was. On Windows with the ConPTY backend, restarting a terminal with Find open now clears the old results from the bar at once. ([GH#257](https://github.com/polyipseity/obsidian-terminal/pull/257) by [@janah01](https://github.com/janah01))
