---
"obsidian-terminal": patch
---

The animated working indicator on terminal tabs no longer makes Obsidian lay out its dots again on every frame. With 20 working tabs and one terminal printing output, Obsidian ran about half as many CPU instructions. In a stacked tab group, a terminal tab's icon no longer shifts a little when a program starts working. ([GH#260](https://github.com/polyipseity/obsidian-terminal/pull/260) by [@janah01](https://github.com/janah01))
