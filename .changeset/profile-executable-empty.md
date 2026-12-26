---
"obsidian-terminal": patch
---

The reset button of a profile's executable no longer empties the field of a profile added before 3.30.0. It restores the default program of the platform the profile is for, such as zsh on macOS and cmd on Windows. Opening a profile whose executable is empty now shows a notice. The notice names the profile if it has a name. ([GH#258](https://github.com/polyipseity/obsidian-terminal/pull/258) by [@janah01](https://github.com/janah01))
