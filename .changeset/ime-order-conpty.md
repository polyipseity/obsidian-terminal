---
"obsidian-terminal": patch
---

Text typed with an input method such as the Korean IME arrives in the order it was typed. Before, on Windows with the ConPTY backend, the Space or Enter that finishes a syllable could arrive before that syllable, so Enter sent the line without its last syllable. On every platform, Shift+Enter and other keys that a keymapping turns into text could do the same, and could add a line break to the syllable. ([GH#237](https://github.com/polyipseity/obsidian-terminal/pull/237) by [@janah01](https://github.com/janah01))
