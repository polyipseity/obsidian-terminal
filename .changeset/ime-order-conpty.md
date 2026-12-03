---
"obsidian-terminal": patch
---

On Windows with the ConPTY backend, text typed with an input method such as the Korean IME arrives in the order it was typed. Before, the Space or Enter that finishes a syllable could arrive before that syllable, so Enter sent the line without its last syllable. (by [@janah01](https://github.com/janah01))
