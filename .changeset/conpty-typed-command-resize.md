---
"obsidian-terminal": patch
---

On Windows with the ConPTY backend, a long command typed at the prompt of cmd or PowerShell stays whole when its pane gets narrower. The shell could draw the command again over the prompt and over the last lines of output. ([GH#264](https://github.com/polyipseity/obsidian-terminal/pull/264) by [@janah01](https://github.com/janah01))
