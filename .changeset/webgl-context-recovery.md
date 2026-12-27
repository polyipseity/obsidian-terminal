---
"obsidian-terminal": patch
---

Opening many terminals no longer makes their WebGL renderers restart each other in a loop, which used CPU even while every terminal was idle. With more than 16 terminals open, the terminal in view keeps WebGL: the hidden terminal shown least recently switches to canvas and gets WebGL back when it is shown again. A terminal in view that had to fall back to canvas can return to WebGL once two minutes have passed without another terminal losing it. ([GH#252](https://github.com/polyipseity/obsidian-terminal/pull/252) by [@janah01](https://github.com/janah01))
