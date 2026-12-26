---
"obsidian-terminal": patch
---

After Find is closed, the terminal no longer searches again each time output pauses. That search replaced the selection with a match and slowed long scrollback. Restarting a terminal with Find open no longer shows the old terminal's results in the bar. ([GH#257](https://github.com/polyipseity/obsidian-terminal/pull/257) by [@janah01](https://github.com/janah01))
