---
"obsidian-terminal": patch
---

On Windows with the ConPTY backend, a long command typed at the prompt of cmd or PowerShell now stays whole in most cases when its pane gets narrower. The shell could draw the command again over the prompt and over the last lines of output. PowerShell can still draw it in the wrong place when the pane gets narrower than its prompt. ([GH#264](https://github.com/polyipseity/obsidian-terminal/pull/264) by [@janah01](https://github.com/janah01))
