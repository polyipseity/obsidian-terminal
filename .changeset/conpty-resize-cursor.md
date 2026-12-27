---
"obsidian-terminal": patch
---

In most cases, the next command after a resize no longer prints over earlier output on Windows with the ConPTY backend. When a pane was narrowed until long lines wrapped and then widened again, the next output landed rows above the prompt and overwrote the lines shown there. After widening, the prompt can now sit above blank rows, as in Windows Terminal. On the console host built into Windows, such a drag can lose some lines and show others more than once. ([GH#253](https://github.com/polyipseity/obsidian-terminal/pull/253) by [@janah01](https://github.com/janah01))
