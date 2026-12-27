---
"obsidian-terminal": patch
---

In a terminal's `PATH`, the folders of the system `PATH` now come first, in the system's order. Folders found only in Obsidian's own `PATH` come after them. Before, Obsidian's order was kept when its `PATH` already had every system folder. ([GH#244](https://github.com/polyipseity/obsidian-terminal/pull/244) by [@jaden2dev](https://github.com/jaden2dev))
