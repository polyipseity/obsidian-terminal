---
"obsidian-terminal": patch
---

On Windows with the ConPTY backend, a long command typed at the prompt of cmd or PowerShell stays whole when its pane gets narrower. The shell could draw the command again over the prompt and over the last lines of output.
