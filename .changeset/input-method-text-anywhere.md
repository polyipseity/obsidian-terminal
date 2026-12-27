---
"obsidian-terminal": patch
---

Fix text from an input method, such as Korean, losing characters or bringing back older text. This happened after a copy by right-click, after `Command`+`↑`, `Command`+`A` or `Command`+`Z` on macOS, and after some keys you mapped yourself, such as `Ctrl`+`A`. It also happened in screen reader mode with the cursor inside the line. The syllable you are typing is no longer lost when you click into another app on macOS or Linux, into another pane on Windows, or right-click in the terminal on Linux. With text selected, that right-click could type the selected text into the shell instead. On macOS, the syllable no longer arrives twice when you press `Command`, and dropping a file no longer loses it or puts it behind the path. ([GH#265](https://github.com/polyipseity/obsidian-terminal/pull/265) by [@janah01](https://github.com/janah01), includes [GH#263](https://github.com/polyipseity/obsidian-terminal/pull/263))
