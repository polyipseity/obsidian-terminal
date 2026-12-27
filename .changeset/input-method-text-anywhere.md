---
"obsidian-terminal": patch
---

Fix text from an input method, such as Korean, losing characters or bringing back older text. This happened after a copy by right-click, after `Command`+`↑`, `Command`+`A` or `Command`+`Z` on macOS, and after a key you mapped yourself, such as `Ctrl`+`A`. It also happened in screen reader mode with the cursor inside the line. On macOS, the syllable you are typing no longer arrives twice when you press `Command`. On every system, it is no longer lost when you click into another app or pane or right-click in the terminal. On macOS and Windows, it is also kept when you drop a file there. On Linux, a right-click could also type the selected text into the shell instead. ([GH#265](https://github.com/polyipseity/obsidian-terminal/pull/265) by [@janah01](https://github.com/janah01), includes [GH#263](https://github.com/polyipseity/obsidian-terminal/pull/263))
