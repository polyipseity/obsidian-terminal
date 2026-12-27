---
"obsidian-terminal": patch
---

With Restore history on, saving the workspace now reuses the history of terminals that have not changed. With a long scrollback, typing is more responsive next to several terminals that are idle or run a full-screen program, such as Vim. Terminals that keep printing lines, such as a build log, can still slow typing down. ([GH#250](https://github.com/polyipseity/obsidian-terminal/pull/250) by [@janah01](https://github.com/janah01))
