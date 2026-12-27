# obsidian-terminal <!-- markdownlint-disable-file MD024 -->

## 3.31.0

### Minor Changes

- 7b3c56d: Adds an experimental Smooth resize option, off by default. The terminal text follows the pane while you drag it, except on Windows and with the canvas renderer, where it still moves every 100 ms. With the option on, when only the width changes, a full-screen program such as an editor keeps its old, cut-off picture on macOS and Linux until the pane stops moving. In a pop-out window, the text may still change only after the drag. ([GH#255](https://github.com/polyipseity/obsidian-terminal/pull/255) by [@janah01](https://github.com/janah01))

### Patch Changes

- 5a97ad1: In most cases, the next command after a resize no longer prints over earlier output on Windows with the ConPTY backend. When a pane was narrowed until long lines wrapped and then widened again, the next output landed rows above the prompt and overwrote the lines shown there. After widening, the prompt can now sit above blank rows, as in Windows Terminal. On the console host built into Windows, such a drag can lose some lines and show others more than once. ([GH#253](https://github.com/polyipseity/obsidian-terminal/pull/253) by [@janah01](https://github.com/janah01))
- c69a06d: On Windows with the ConPTY backend, a long command typed at the prompt of cmd or PowerShell now stays whole in most cases when its pane gets narrower. The shell could draw the command again over the prompt and over the last lines of output. PowerShell can still draw it in the wrong place when the pane gets narrower than its prompt. ([GH#264](https://github.com/polyipseity/obsidian-terminal/pull/264) by [@janah01](https://github.com/janah01))
- 873343f: After Find is closed, the terminal no longer searches again each time output pauses. That search replaced the selection with a match and used more CPU the longer the scrollback was. On Windows with the ConPTY backend, restarting a terminal with Find open now clears the old results from the bar at once. ([GH#257](https://github.com/polyipseity/obsidian-terminal/pull/257) by [@janah01](https://github.com/janah01))
- 083a5d9: Fix a terminal with Follow theme in a pop-out window keeping the previous theme's colours after you switch between light and dark mode, change the theme or change the accent colour. It now changes together with the window it is in. ([GH#256](https://github.com/polyipseity/obsidian-terminal/pull/256) by [@janah01](https://github.com/janah01))
- dcfaaed: Fix text from an input method, such as Korean, losing characters or bringing back older text. This happened after a copy by right-click, after `Command`+`↑`, `Command`+`A` or `Command`+`Z` on macOS, and after some keys you mapped yourself, such as `Ctrl`+`A`. It also happened in screen reader mode with the cursor inside the line. The syllable you are typing is no longer lost when you click into another app on macOS or Linux, into another pane on Windows, or right-click in the terminal on Linux. With text selected, that right-click could type the selected text into the shell instead. On macOS, the syllable no longer arrives twice when you press `Command`, and dropping a file no longer loses it or puts it behind the path. ([GH#265](https://github.com/polyipseity/obsidian-terminal/pull/265) by [@janah01](https://github.com/janah01), includes [GH#263](https://github.com/polyipseity/obsidian-terminal/pull/263))
- 1e4ca1f: Fix the code and styles that Obsidian's scan of community plugins warned about. Update the bundled libraries DOMPurify, es-toolkit and semver, which had security advisories. These changes do not alter how the terminal looks or works. ([GH#241](https://github.com/polyipseity/obsidian-terminal/pull/241) and [GH#266](https://github.com/polyipseity/obsidian-terminal/pull/266) by [@janah01](https://github.com/janah01))
- 9c6ee04: While a pop-out window had focus, the plugin could stop timers in the main window that belong to Obsidian or to other plugins. A notice could then stay on screen, for example. The plugin now stops only its own timers, and closing a pop-out window no longer cancels timers that a terminal in another window is waiting for. ([GH#254](https://github.com/polyipseity/obsidian-terminal/pull/254) by [@janah01](https://github.com/janah01))
- 5260981: The reset button of a profile's executable no longer empties the field of a profile added before 3.30.0. For such a profile, it restores the default program of the profile's platform, such as zsh on macOS and cmd on Windows. Opening a profile whose executable is empty now shows a notice that says so on every system, not only on Windows with the ConPTY backend. The notice names the profile if it has a name. ([GH#258](https://github.com/polyipseity/obsidian-terminal/pull/258) by [@janah01](https://github.com/janah01))
- d8db169: With Restore history on, saving the workspace now reuses the history of terminals that have not changed. With a long scrollback, typing is more responsive next to several terminals that are idle or run a full-screen program, such as Vim. Terminals that keep printing lines, such as a build log, can still slow typing down. ([GH#250](https://github.com/polyipseity/obsidian-terminal/pull/250) by [@janah01](https://github.com/janah01))
- 78aff4e: Right-click no longer pastes twice in programs that use the mouse, such as Claude Code on Windows. While a program uses the mouse, right-click goes to that program, and the plugin no longer copies or pastes. Hold Shift while right-clicking to copy or paste anyway. ([GH#259](https://github.com/polyipseity/obsidian-terminal/pull/259) by [@janah01](https://github.com/janah01))
- 27e483f: With Restore history off, which is the default, typing in a terminal is now more responsive when several terminals with a long scrollback are open. So is typing in a note while terminals print output. ([GH#249](https://github.com/polyipseity/obsidian-terminal/pull/249) by [@janah01](https://github.com/janah01))
- 930de9a: Fix IME text, such as Korean, being replaced by fragments of earlier text after a mapped caret key such as `Command`+`←` or `Option`+`←` on macOS, or `Home` on Windows and Linux. ([GH#248](https://github.com/polyipseity/obsidian-terminal/pull/248) by [@Ali-Karaki](https://github.com/Ali-Karaki))
- 95d556f: Obsidian has less to draw while the dots of working terminal tabs move. On a Mac with 20 working tabs in a left-to-right interface, it ran about 15% fewer CPU instructions while no terminal printed and about 10% fewer while one did. This comes on top of the saving from [GH#260](https://github.com/polyipseity/obsidian-terminal/pull/260). ([GH#262](https://github.com/polyipseity/obsidian-terminal/pull/262) by [@janah01](https://github.com/janah01))
- a0fb749: In a right-to-left interface, the animated dots of a working terminal tab and the ring that flashes when a tab finishes or needs you now sit on the mirrored icon. The dots light up in turn from the right, and the icon no longer covers half of their pulses. ([GH#261](https://github.com/polyipseity/obsidian-terminal/pull/261) by [@janah01](https://github.com/janah01))
- 18b9041: The animated working indicator on terminal tabs no longer makes Obsidian lay out its dots again each time something else in the window changes, such as new terminal output. On a Mac with 20 working tabs and one terminal printing output, Obsidian ran about half as many CPU instructions, but its CPU time did not fall. In a stacked tab group, a terminal tab's icon no longer shifts a little when a program starts working. ([GH#260](https://github.com/polyipseity/obsidian-terminal/pull/260) by [@janah01](https://github.com/janah01))
- 14b4f3f: Programs that keep changing the terminal title, such as coding agents with a spinner, no longer make Obsidian lay out its whole workspace again for every change. ([GH#251](https://github.com/polyipseity/obsidian-terminal/pull/251) by [@janah01](https://github.com/janah01))
- 91f96d9: On macOS and Windows, the folders of the system `PATH` now come first in a terminal's `PATH`, in the system's order. Folders found only in Obsidian's own `PATH` come after them. Before, Obsidian's order was usually kept when its `PATH` already had every system folder. A system folder could also be missing when Obsidian's `PATH` listed another folder twice. Nothing changes on Linux. ([GH#244](https://github.com/polyipseity/obsidian-terminal/pull/244) by [@jaden2dev](https://github.com/jaden2dev))
- 06e201f: Update dependencies. ([GH#242](https://github.com/polyipseity/obsidian-terminal/pull/242) by [@janah01](https://github.com/janah01))
- b5134ad: Opening many terminals no longer makes their WebGL renderers restart each other in a loop, which used CPU even while every terminal was idle. With more than 16 terminals open, the terminal in view keeps WebGL: the hidden terminal shown least recently switches to canvas and gets WebGL back when it is shown again. A terminal in view that had to fall back to canvas can return to WebGL once two minutes have passed without another terminal losing it. ([GH#252](https://github.com/polyipseity/obsidian-terminal/pull/252) by [@janah01](https://github.com/janah01))
- 1596478: In Simplified Chinese, the profile editor on Windows now shows the results of its Python check in Chinese instead of English. ([GH#240](https://github.com/polyipseity/obsidian-terminal/pull/240) by [@felix-windsor](https://github.com/felix-windsor))

## 3.30.1

### Patch Changes

- 4b3ae9f: Text typed with an input method such as the Korean IME now reaches the shell in the order it was typed. Before, with the ConPTY terminal backend on Windows, the Space or Enter that finishes a syllable could arrive first, so Enter sent the line without its last syllable. On every platform, Shift+Enter and other keys that a keymapping turns into text could also arrive before the syllable, and could add an extra line break to it. ([GH#237](https://github.com/polyipseity/obsidian-terminal/pull/237) by [@janah01](https://github.com/janah01))
- 1a88902: A terminal profile with a broken platform list in the settings file no longer stops the plugin from loading. When Obsidian starts with such a profile, the settings are reported as malformed, with a recovery copy and the Recover button highlighted. The profile then shows as incompatible on every device. To use it again, edit it from the Profiles list and turn on the platforms it should run on. ([GH#236](https://github.com/polyipseity/obsidian-terminal/pull/236) by [@janah01](https://github.com/janah01))
- 76fb527: When settings changed on another device sync in while Obsidian is open on this device, the plugin now uses them instead of overwriting them with your next change here. Editing the Profiles list keeps profiles that another device added or edited. If you changed or deleted the same profile on this device, your change is kept. All of this needs Obsidian 1.5.7 or newer. ([GH#238](https://github.com/polyipseity/obsidian-terminal/pull/238) by [@janah01](https://github.com/janah01))

## 3.30.0

### Minor Changes

- 6d1012e: Double-click a terminal tab's title to rename it. The Rename terminal dialog now selects the current name, uses Rename and Cancel buttons, and no longer shows a stray line under the name field. ([GH#223](https://github.com/polyipseity/obsidian-terminal/pull/223) by [@janah01](https://github.com/janah01))
- 6aa2239: A terminal tab now shows the logo of the program running in it, such as Claude Code, Codex, lazygit or Node.js, and the terminal icon again when the program exits. On macOS and Linux the program is detected; on every platform a program can name itself with OSC 7501 while Program status is Still or Animated. Turn it off with the new Program icon setting. ([GH#224](https://github.com/polyipseity/obsidian-terminal/pull/224) by [@janah01](https://github.com/janah01))

### Patch Changes

- 7dea6a1: On Windows, pressing Caps Lock, Num Lock, Scroll Lock or the menu key while dropped files are being looked up no longer discards the drop. ([GH#225](https://github.com/polyipseity/obsidian-terminal/pull/225) by [@janah01](https://github.com/janah01))
- 71b03ee: Opening Find in a terminal now puts the cursor in the search box the first time. ([GH#221](https://github.com/polyipseity/obsidian-terminal/pull/221) by [@janah01](https://github.com/janah01))
- 32db18a: Fix a terminal with Follow theme showing as a box of a different shade in a sidebar. It now takes the background of the pane it sits in, and updates when the tab moves between the main area, a sidebar and a pop-out window. ([GH#227](https://github.com/polyipseity/obsidian-terminal/pull/227), [GH#228](https://github.com/polyipseity/obsidian-terminal/pull/228) by [@janah01](https://github.com/janah01))
- cb70b87: A profile with no type in the settings file is reported as malformed again, with a recovery copy and the Recover button highlighted. ([GH#222](https://github.com/polyipseity/obsidian-terminal/pull/222) by [@janah01](https://github.com/janah01))
- f7a1bf2: The reset button of a profile's executable restores the command of the preset the profile was made from, such as cmd for the Windows default profiles. A Bash profile used on Windows resets to `bash`. ([GH#226](https://github.com/polyipseity/obsidian-terminal/pull/226) by [@janah01](https://github.com/janah01))
- 3b6a216: Fix dropdowns in the plugin's settings, such as Program status, sometimes being too narrow and cutting off their text. ([GH#230](https://github.com/polyipseity/obsidian-terminal/pull/230) by [@janah01](https://github.com/janah01))
- b5bc63d: On Windows, a hotkey that Obsidian handles while a terminal has focus no longer sends the release of its key to the shell. ([GH#229](https://github.com/polyipseity/obsidian-terminal/pull/229) by [@janah01](https://github.com/janah01))

## 3.29.2

### Patch Changes

- 3fb08b2: Deleting the default profile no longer makes the next start report malformed settings and highlight Recover. The same goes for pressing Reset on Profiles while one of your own profiles is the default. ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))
- d0516e1: Windows: the ConHost backend now starts programs such as cmd, PowerShell and Python with the same arguments as ConPTY. This also applies when a ConPTY profile falls back to ConHost. A cmd profile with `/d /k "prompt CMD$G$S"` now opens with its own prompt instead of an error. Arguments with `^`, a trailing backslash or letters such as `ü` now arrive unchanged. After you press Ctrl+C in a ConHost terminal, exiting the shell no longer stops at "Terminate batch job (Y/N)?". ConHost terminals now also open when the Windows user name contains `^`, `&` or parentheses. ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))
- d11c9ce: Commands and menu items for one profile type now open your default profile when it has that type and runs on this platform. This includes "Open current directory in terminal: Integrated" and its default hotkey `Ctrl`+`Shift`+`H` (`Command`+`Shift`+`H` on Apple devices). Before, they always opened the first profile of that type. ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))
- c861aa4: Update the bundled DOMPurify to 3.4.17, which fixes three security advisories. ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))
- b7e6676: Opening an external terminal no longer changes the tab you see. Before, the tab group switched to another terminal tab, or a split or window opened and closed again. Reopening a closed tab also no longer starts the external terminal a second time. ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))
- 671ab0d: Holding a hotkey in a focused terminal no longer sends the key to the shell once per key repeat. On Windows, holding `Ctrl`+`Shift`+`H` opened a terminal. If that terminal ran PowerShell, each repeat typed `^H` into it. ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))
- 0dc22ee: The keymapping editor saves the argument you type after you change the action. Before, the mapping kept its old argument, such as a number after a change from Scroll lines to Send text, and did not save what you typed, so the key sent the old argument. The scroll amount field no longer puts the old number back while you type, so you can empty it or type a minus sign first. ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))
- 7848f40: If you gave one key to two commands, the key runs the same command as it does without the plugin. Updating the plugin no longer logs "Malformed data" or highlights Recover in the settings when the new version only adds settings. Import from clipboard now accepts settings and profiles exported by 3.28.0 or later. What they lack gets its default. The data editor of the settings and of a profile now says why it refused data. The warning under the data field shows the reason, such as "Malformed data". It showed `{}` before. "Export settings to current file" now writes the settings into the note's properties, so "Import settings from current file" can read them back. Number fields in the settings keep what you type, so a font size of 14.5 or a notice timeout of 5.5 can be typed from left to right. ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))
- 6c43ec4: The default hotkey `Ctrl`+`Shift`+`H` (`Command`+`Shift`+`H` on Apple devices) now runs "Open current directory in terminal: Integrated" instead of the root command. "Open current directory in terminal" now works when no file is active, for example in a focused terminal, on an empty tab or in the graph view. It opens a terminal in the folder of the file you looked at last, or in the vault root when no file is open or was opened recently. Before, it showed a notice and opened nothing. The command palette now lists these commands while a terminal is the active tab. If you changed this hotkey in 3.29.0, check it under Settings → Hotkeys. A key you removed from the root command is back, on "Open current directory in terminal: Integrated". If you gave that command a key of your own, `Ctrl`+`Shift`+`H` no longer opens a terminal until you add it there. ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))
- 5cde6ff: With "Add to command" off, a hotkey of a command that opens a terminal reaches the shell again when you press it in a focused terminal, as in 3.28.0. Before, the key did nothing. This also applies to the default `Ctrl`+`Shift`+`H` (`Command`+`Shift`+`H` on Apple devices). ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))
- 3d710a9: The default profile and the order of the profile list now belong to each device. Choosing a default or moving a profile on one computer no longer changes them on your other computers. A default chosen on another platform no longer shows up as incompatible. The profiles themselves still sync. After the update, each device keeps the default it had. On a new device, choose the default profile again. ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))
- 8ef402f: Keymappings have a new action, Send to Obsidian. While a terminal has the focus, a key with this action runs its Obsidian hotkey, and the shell does not get the key. Two such keymappings come built in: `Ctrl`+`P` on Windows and `Command`+`P` on macOS, so the command palette opens from a focused terminal. Linux has none, because bash and zsh use `Ctrl`+`P`. On Windows, programs in the terminal no longer get `Ctrl`+`P`. This includes bash in WSL, Git Bash and SSH sessions, and vim and nano. To give the key back, delete the keymapping under Settings → Keymappings. ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))
- c2fbaa0: Clear terminal, Close terminal and Find in terminal now show in the command palette when you open it from the ribbon while the terminal you used last is the active tab. They act on that terminal. Their hotkeys now also work in a terminal you type in after another terminal opened behind it. From a note, their hotkeys still do what they did before, except that they no longer clear, close or search a terminal in another window. Toggle focus on last terminal and Focus on last terminal now go from a note to the terminal you used last when it is in another window. Before, they stayed in the note. ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))
- e58c441: On Windows, closing a ConPTY terminal or quitting Obsidian now also ends the console programs the shell left running in a console of their own, such as hidden helpers. A console window opened from the terminal, for example with `start cmd`, closes with it too. Such a console program keeps running if a program with a window is running under it when the terminal closes, for example a Python app with a window that you started in that `start cmd`. Apps that hand their window to another process, such as `code .` and `explorer .`, do not count. Programs with a window keep running, such as an editor, a browser or a Python app that shows one, and so do programs started without a console and whatever runs under them. A program still running in the terminal is closed by the console host, as before. ([GH#217](https://github.com/polyipseity/obsidian-terminal/pull/217) by [@janah01](https://github.com/janah01))

## 3.29.1

### Patch Changes

- 427ff0e: The WebGL and Canvas renderers draw text at the set font and size again in Obsidian 1.15. Before, Obsidian 1.15 drew every character as small 10px sans-serif text spaced across its full cell. (by [@janah01](https://github.com/janah01))

## 3.29.0

### Minor Changes

- 8720952: Prepare the plugin settings for experimental features: each one will be off until you turn it on, and an update will never turn one on. This release has none, so the settings look the same. ([GH#209](https://github.com/polyipseity/obsidian-terminal/pull/209) by [@janah01](https://github.com/janah01))
- c489eee: "Open root directory in terminal: Integrated" now has a default hotkey: `Ctrl`+`Shift`+`H`, or `Command`+`Shift`+`H` on Apple devices. It opens a terminal from anywhere, also from inside a terminal. You can change it under Settings → Hotkeys. Hotkeys you assign to the current-directory commands no longer reach the shell when pressed in a focused terminal. With no active file, these commands show a notice. ([GH#207](https://github.com/polyipseity/obsidian-terminal/pull/207) by [@janah01](https://github.com/janah01))
- e3d93bb: Terminal tabs and the "Open terminal" ribbon button have new icons. A new "Program status" setting under "Interface" shows on a terminal tab what its program reports with OSC 7501: idle, working, needs input, finished or error. Choose "None" (nothing shown), "Still" or "Animated" (the default). With "Still" or "Animated" the tab icon becomes a square with a raised border. Its dark screen lights up faintly green while the pointer is on the tab. "Animated" also moves the working dots, slides a changed tab title up and pops in a new finished, needs-input or error mark. Nothing moves where the system asks for reduced motion. ([GH#210](https://github.com/polyipseity/obsidian-terminal/pull/210) by [@janah01](https://github.com/janah01))
- 5e82daf: Dragging files or folders out of the vault onto a terminal now inserts their paths. This works from the file explorer, search, backlinks, bookmarks, links and embedded images in notes, and Bases cards. Files dragged from other apps, such as Finder, Explorer or VS Code, are inserted the same way. Paths are written for the terminal's shell, escaped or quoted, and pasted so that Claude Code attaches dropped images. A name with spaces, quotes or `$` arrives as one argument and is no longer pasted as typed. A WSL terminal gets the Linux path of a dropped file, such as `/mnt/c/Users/me/photo.png`. A drop with nothing to insert, or with items left out, shows a notice. Dragging a tab or selected text over a terminal is left to Obsidian again, so a tab can be docked there. ([GH#205](https://github.com/polyipseity/obsidian-terminal/pull/205) by [@janah01](https://github.com/janah01))
- 576223e: On Windows, ConPTY terminals run on the console host that ships with Windows Terminal 1.22 or newer when it is installed, which passes more terminal replies to programs, such as the reply that lets a program show its status on the tab. Otherwise they use the console host built into Windows. Turn off "Windows Terminal console host" in the settings to always use the built-in one. ([GH#211](https://github.com/polyipseity/obsidian-terminal/pull/211) by [@janah01](https://github.com/janah01))

### Patch Changes

- f2a40fa: A terminal's tab no longer flashes a highlight when the terminal is opened, or when the "Focus on last terminal" or "Toggle focus on last terminal" command shows it. In the main area that highlight was drawn with notched corners. The highlight is also gone from terminal tabs in the sidebars. The tab of a note opened from a file link in the terminal no longer shows the highlight either. ([GH#204](https://github.com/polyipseity/obsidian-terminal/pull/204) by [@janah01](https://github.com/janah01))
- d4d03b6: The "Focus on last terminal" and "Toggle focus on last terminal" commands work again on Obsidian versions before 1.7.2. ([GH#203](https://github.com/polyipseity/obsidian-terminal/pull/203) by [@janah01](https://github.com/janah01))
- e606a81: The profile editor no longer shows the Windows terminal backend setting on macOS and Linux. ([GH#201](https://github.com/polyipseity/obsidian-terminal/pull/201) by [@janah01](https://github.com/janah01))
- 1b0007b: Typing, deleting or pasting in the middle of a text field in settings or an editor dialog no longer moves the caret to the end. The terminal options font family field now explains its CSS font-family list syntax, e.g. `'0xProto Nerd Font Mono', monospace`. ([GH#198](https://github.com/polyipseity/obsidian-terminal/pull/198) by [@janah01](https://github.com/janah01))
- 21e057c: The keymapping editor now records keys that are bound to Obsidian hotkeys instead of running the hotkey. Pressing Escape while recording cancels the recording and keeps the previous key. ([GH#199](https://github.com/polyipseity/obsidian-terminal/pull/199) by [@janah01](https://github.com/janah01))
- 6ade0da: A hotkey assigned to "Open root directory in terminal" or "Open developer console" now works while a terminal has focus. Before, it only worked after leaving the terminal. When a hotkey runs a command while a terminal has focus, the pressed key no longer reaches the shell as well. ([GH#206](https://github.com/polyipseity/obsidian-terminal/pull/206) by [@janah01](https://github.com/janah01))
- cf1748e: Update the bundled DOMPurify to 3.4.16, fixing two low-severity advisories. The README's Security section explains the plugin's environment and filesystem access. ([GH#196](https://github.com/polyipseity/obsidian-terminal/pull/196) by [@janah01](https://github.com/janah01))
- eeca805: The "Expose internal modules" setting shows its description again when Obsidian opens settings in a window of their own, instead of the text "[object DocumentFragment]". ([GH#208](https://github.com/polyipseity/obsidian-terminal/pull/208) by [@janah01](https://github.com/janah01))
- 021d911: A large paste into a program that prints its input, or many pastes at once, no longer freezes a terminal on macOS and Linux. A terminal that still has input waiting can be closed. ([GH#197](https://github.com/polyipseity/obsidian-terminal/pull/197) by [@janah01](https://github.com/janah01))
- 091dbf9: Clicking a vault file path in terminal output no longer replaces an unpinned terminal tab and ends its session. The file opens in the last active note of the terminal's window, unless that note is pinned. Without such a note it opens in a note or an empty tab shown in another pane, or else in a new tab. Pinned terminals choose the tab the same way. Only a left click opens the file. ([GH#202](https://github.com/polyipseity/obsidian-terminal/pull/202) by [@janah01](https://github.com/janah01))

## 3.28.0

### Minor Changes

- 2589b4b: Windows integrated terminals now use ConPTY by default. ConPTY needs Python 3.9 or newer and no pip packages.

  The "Use Windows conhost.exe" toggle and its pipe mode are removed. Every Windows integrated profile upgraded from 3.27.x now selects ConPTY, whatever the old toggle said; choose **ConHost** in the new **Windows terminal backend** profile setting to keep it. Without a working Python, terminals fall back to ConHost and the profile stays unchanged. An empty profile **Python executable** on Windows now inherits the plugin-level setting and auto-detects, so ConHost profiles left empty to skip the resizer get it whenever a usable Python has the resizer packages. No setting turns the resizer off.

  - GUI apps and detached processes started from a ConPTY terminal keep running after the terminal closes.
  - Windows-only profiles still on the old `python3` default now inherit the plugin-level Python setting.
  - The new Windows **Python executable** setting shows interpreter status and auto-detects: profile interpreter, plugin interpreter, then `python`, `python3`, and `py -3`.
  - **Prewarm ConPTY terminal host**, on by default, keeps a spare Python process ready so terminals open faster, once an integrated terminal has worked.
  - Automatic Python checks run only bare command names and drive-absolute paths. Settings checks run when a field is committed or with **Check** / **Recheck**, not while typing.
  - Python status names an unusable configured interpreter and the working fallback; ConHost fallback notices add install guidance.
  - Closing a tab cancels pending ConPTY startup without a fallback shell or error notice, and intentional closes and restarts show no exit notice. The UI is disposed before waiting for process exit, even when a child ignores termination.
  - Resize throttling drops from 0.5 to 0.1 seconds, and terminals start at the fitted pane size.

  Fixes [GH#104](https://github.com/polyipseity/obsidian-terminal/issues/104); addresses [GH#77](https://github.com/polyipseity/obsidian-terminal/issues/77), [GH#79](https://github.com/polyipseity/obsidian-terminal/issues/79), [GH#115](https://github.com/polyipseity/obsidian-terminal/issues/115), [GH#142](https://github.com/polyipseity/obsidian-terminal/issues/142), [GH#145](https://github.com/polyipseity/obsidian-terminal/issues/145), [GH#153](https://github.com/polyipseity/obsidian-terminal/issues/153), and [GH#168](https://github.com/polyipseity/obsidian-terminal/issues/168). ([GH#183](https://github.com/polyipseity/obsidian-terminal/pull/183) by [@janah01](https://github.com/janah01))

### Patch Changes

- 7ae2cff: Reveal newly opened terminals and select their tabs, including in collapsed sidebars. Place new instances near terminals opened or focused during the current session. Copying a terminal now follows the "Focus on new instance" setting. Fixes [GH#190](https://github.com/polyipseity/obsidian-terminal/issues/190). ([GH#192](https://github.com/polyipseity/obsidian-terminal/pull/192) by [@janah01](https://github.com/janah01))
- 31aa414: Fix clicking HTTP(S) OSC 8 hyperlinks in integrated terminals, which failed with `Opening link blocked as opener could not be cleared`. Terminals now use a default link handler that opens these links through Obsidian. ([GH#187](https://github.com/polyipseity/obsidian-terminal/pull/187) by [@GerbenJavado](https://github.com/GerbenJavado))
- bdd09f5: Remove vulnerable AnyIO and unused asynchronous test dependencies while preserving Python 3.9 support. ([GH#189](https://github.com/polyipseity/obsidian-terminal/pull/189) by [@janah01](https://github.com/janah01))

## 3.27.2

### Patch Changes

- 47a7f42: Address most issues raised in the community plugin review (<https://community.obsidian.md/plugins/terminal>).
- 6dc5804: Fix `Terminal exited: 1` and a Python `PermissionError` traceback when closing an integrated terminal pane on macOS (since 3.26.0). The terminal proxy now closes the pseudo-terminal first and stops as soon as no process in the shell's process group is left running. A shell that exits on hangup closes its pane in well under a second. The shell and any program it started in its process group that ignore the hangup are sent `SIGTERM` after one second, then `SIGKILL` after another second if still running. (TES-128; GH #162)

## 3.27.1

### Patch Changes

- acace18: Fix terminal crash on macOS/Linux due to unconditional `typing_extensions` import in `unix_pseudoterminal.py`. The `@override` decorator is now conditionally imported via a `TYPE_CHECKING` guard with a runtime no-op fallback, avoiding an unnecessary runtime dependency on platforms where the package is not installed. Fixes [GH#178](https://github.com/polyipseity/obsidian-terminal/issues/178).

## 3.27.0

### Minor Changes

- a4cda3b: Add global right-click action setting to Inputs section. Fixes [GH#174](https://github.com/polyipseity/obsidian-terminal/issues/174).
- f7aa920: Add setting to show the "Terminal:" prefix in tab titles. When disabled, terminal tabs show only the session name (e.g., "bash") instead of "Terminal: bash". Defaults to disabled for brevity. ([GH#170](https://github.com/polyipseity/obsidian-terminal/pull/170) by [@soehme](https://github.com/soehme))
- 3d47223: Add clickable vault-relative Markdown file links in terminal output. `.md` paths (parenthesized or bare) open in Obsidian's built-in Markdown viewer on click instead of the system default. Uses `get-east-asian-width` for CJK column range calculation in xterm.js. ([GH#171](https://github.com/polyipseity/obsidian-terminal/pull/171) by [@jaden2dev](https://github.com/jaden2dev))

### Patch Changes

- e105d6a: Fix PATH merge order: system PATH entries from `path_helper` (macOS), `/etc/environment` (Linux), and registry (Windows) now take priority over inherited GUI-launch entries. This fixes a common issue on macOS where `/usr/bin/python3` (an xcrun shim) shadowed real Python installations in `/usr/local/bin` or other system-defined directories.

## 3.26.0

### Minor Changes

- 8852382: Add setting to toggle key interception when terminal is focused, allowing Obsidian hotkeys to work normally while the terminal has focus. Defaults to enabled to preserve existing behavior. ([GH#146](https://github.com/polyipseity/obsidian-terminal/pull/146) by [@ahalekelly](https://github.com/ahalekelly))
- 5f70efd: Add a per-profile setting to define environment variables for external and integrated terminal profiles. Each entry is a `[key, value]` pair and is merged into the spawned shell's environment. On Windows, existing variables whose names match an entry's key case-insensitively are removed before the entries are applied. Fixes [GH#93](https://github.com/polyipseity/obsidian-terminal/issues/93). ([GH#161](https://github.com/polyipseity/obsidian-terminal/pull/161) by [@SAY-5](https://github.com/SAY-5))

### Patch Changes

- 8f9e2d3: Fix file drop handling by using Electron's webUtils.getPathForFile API with proper error handling. Fixes [GH#113](https://github.com/polyipseity/obsidian-terminal/issues/113). ([GH#152](https://github.com/polyipseity/obsidian-terminal/pull/152) by [@erickpinos](https://github.com/erickpinos))
- 28ef330: Fix integrated Unix PTY proxy shutdown so child shells/processes do not remain orphaned when the host disconnects (for example, when closing a pane or quitting Obsidian). The proxy now exits when host pipes close, handles shutdown signals gracefully, and tears down the child process group before final wait. Fixes [GH#162](https://github.com/polyipseity/obsidian-terminal/issues/162). Thanks [@bfeeny](https://github.com/bfeeny) for the report.
- 9457001: Reorganize keyboard settings into a dedicated "Keyboard" section. Moves intercept keys, keymappings, and macOS Option key passthrough settings to a new section between Profile defaults and Instancing, improving settings organization and discoverability.

## 3.25.0

### Minor Changes

- 21bc805: Add custom keymappings system for iTerm2-style key remapping. Users can define key combos and what the terminal sends when pressed (ignore, passthrough, escape sequence, hex code, or text), with optional per-platform targeting (macOS, Linux, Windows, or all platforms). Ships with built-in default mappings: standard scroll keys (Page Up/Down, Home/End for viewport navigation) on all platforms, macOS Natural Text Editing bindings (Option+Arrow word navigation, Option+Backspace word deletion, etc.), and a Shift+Enter → ESC CR mapping for all platforms (useful for TUI apps such as Claude Code). The reset button restores these factory defaults rather than clearing all mappings. Also fixes a bug where two `attachCustomKeyEventHandler` calls silently overwrote each other, and a bug where the passthrough action did not suppress the corresponding keyup event. ([GH#118](https://github.com/polyipseity/obsidian-terminal/pull/118) by [@ryanbbrown](https://github.com/ryanbbrown))
- 7f8be34: Add Ukrainian localization. ([GH#160](https://github.com/polyipseity/obsidian-terminal/pull/160) by [@Xarakternuk](https://github.com/Xarakternuk))
- d671acd: Refactor profile list modal to use base ListModal class ([GH#109](https://github.com/polyipseity/obsidian-terminal/pull/109) by [@taisau](https://github.com/taisau))

  Refactored ProfileListModal to extend the base ListModal class instead of
  reimplementing list UI logic, reducing code duplication and improving
  maintainability. The modal now integrates seamlessly with the library's
  generic list modal framework while preserving profile-specific UI features
  like preset selection and default profile management.

- 63dd9e1: Add scroll action keybindings (scrollLines, scrollPages, scrollToTop, scrollToBottom)
- 0f61c86: Add manual tab rename via pane context menu and command palette.

  Terminal tabs previously showed only the static profile name, making
  multiple sessions indistinguishable. Users can now right-click a
  terminal tab and choose "Rename", or invoke the "Rename Terminal"
  command, to set a custom title that persists across sessions. Clearing
  the title restores the automatic name (profile name, executable, or
  shell-set title). Fixes [GH#94](https://github.com/polyipseity/obsidian-terminal/issues/94). ([GH#141](https://github.com/polyipseity/obsidian-terminal/pull/141) by [@niwo-gh](https://github.com/niwo-gh))

- 2096c16: Add AltScreenExitAddon to auto-scroll when exiting alt-screen mode

### Patch Changes

- 272e8b8: Ensure all executable spawn calls use consistent environment variable handling for better PATH inheritance. Fixes external terminal emulator spawning (was completely missing environment), improves system PATH discovery commands (`getconf`, `reg`) which were passed empty environment, and unifies environment handling across all spawn contexts. Renames `sanitizedEnv()` → `sanitizeEnv()`, `applyFixedPtyEnv()` → `applyFixedEnv()`, and `FIXED_PTY_ENV` → `FIXED_ENV` for clarity and consistency since these apply to all spawned processes, not just PTY.
- 850db0a: Add translations for scroll action keybindings in all languages
- 83a0f6b: Fix the donate button and "open documentation (donate)" command failing with an error on Obsidian 1.12.7+ due to a private API change. The plugin now finds the donation button directly from the community plugins list and falls back to opening the donation URL when that is not possible. ([GH#157](https://github.com/polyipseity/obsidian-terminal/issues/157) by [@janah01](https://github.com/janah01))
- 30caf9d: Resolve system PATH and sanitize inherited environment variables for embedded terminals. Fixes missing user-installed tools (in `/usr/local/bin`, `/opt/homebrew/bin`, Windows user Python, etc.) that fail with "command not found" inside the integrated terminal when Obsidian is launched via Finder, Start Menu, or desktop launcher. Also prevents terminal misdetection by tools like Claude Code that triggered scroll-to-top issues during streaming. ([#144](https://github.com/polyipseity/obsidian-terminal/pull/144) by [@ahmadelafify](https://github.com/ahmadelafify))

  On first PTY spawn, queries the canonical system PATH from the OS (`/usr/libexec/path_helper` on macOS, `/etc/environment` with `getconf` fallback on Linux, registry `HKLM`+`HKCU` on Windows) and merges missing entries into the PTY environment. Strips parent-app variables (`TMUX`, `STY`, `TERM_PROGRAM`, `VSCODE_*`, `ZED_*`) that cause misdetection, and sets `TERM_PROGRAM=obsidian-terminal` on all spawn contexts (Unix PTY, Windows shell, Windows resizer).

- dcac2c2: Fix scroll viewport reset during AI coding agent streaming output. Fixes [GH#70](https://github.com/polyipseity/obsidian-terminal/issues/70). (Hopefully?)

  Adds `SynchronizedOutputScrollAddon` to address the scroll yank caused by AI
  coding agents (pi, Claude Code) that use DEC 2026 synchronized output blocks
  with `\x1b[2J` (clear-screen) inside each redraw frame.

  xterm.js 6.x buffers row renders during a synchronized output block but does
  not guard `ydisp`. When the terminal buffer is full and the user is scrolled
  up, `Buffer.scroll()` decrements `ydisp` on every scroll call during content
  writes — the render at block-end sees this drifted value and paints "topmost
  content" for one frame (scroll yank).

  The addon saves `viewportY` and `baseY` at block entry (`\x1b[?2026h`) and
  restores the equivalent position at block exit (`\x1b[?2026l`) via
  `queueMicrotask`. Microtasks run after all synchronous processing in the
  current task but before the next animation frame, so the ydisp correction
  lands before xterm's buffered render fires and no visible flash occurs.

  Workaround for xterm.js [#5801](https://github.com/xtermjs/xterm.js/issues/5801)
  (partially addressed in xterm.js [#5770](https://github.com/xtermjs/xterm.js/pull/5770)
  targeting 7.x, not yet available in the 6.x release line used by this plugin).

- 706d22e: Reload ribbon icon when default profile changes

## 3.24.0

### Minor Changes

- 1d94d0f: Consolidate terminal command and menu registration: add "default" to PROFILE_TYPES
  for unified handling of default profiles alongside other profile types. Extract
  helper functions (`openSelectProfile`, `openDefaultOrSelectProfile`,
  `openDefaultProfileOfType`) to reduce duplication and improve code clarity.
  Remove separate `defaultContextMenu` function and deduplicate profile lookup
  logic into `getDefaultProfile` and `getDefaultProfileOfType`.
- e09b3b1: Simplify CWD command types: remove empty string from CWD_TYPES and EXCLUDED_TYPES filter. Removes the `open-terminal-` translation key for the empty working directory option.
- 15e8bfd: Restore standalone "Default profile" dropdown setting in the settings tab for
  direct profile selection. Provides an alternative to managing default profiles
  through the profile list modal, allowing users to quickly set or clear the
  default profile without opening the profile management dialog.
- 689b9fb: Enhance ribbon icon and context menus with default profile and modifier-key support. Ribbon tooltip now displays the default profile name when configured. Holding Ctrl or Meta while clicking the ribbon opens the profile selector instead of the default profile. File and editor context menus now include a direct 'Open in Terminal: Default' option when a default profile exists.
  ([GH#108](https://github.com/polyipseity/obsidian-terminal/pull/108) by [@taisau](https://github.com/taisau))
- 83ff482: Override WebLinksAddon's default regex so `obsidian://` URIs (in addition to
  `https?://`) are recognized as clickable links in the terminal view.

  The addon's built-in pattern from v0.12.0 only covered http(s), which meant
  custom-protocol links were ignored. This wider regex keeps existing behavior
  for standard URLs while fixing #88. ([GH#114](https://github.com/polyipseity/obsidian-terminal/pull/114) by [@joe-king-sh](https://github.com/joe-king-sh))

### Patch Changes

- 4abb2c9: Fix terminal theme not updating on existing terminals when the Obsidian
  theme or accent color changes (#124, #135). Threads `profileSourceId`
  through terminal state so the `onMutate` watcher can react to live
  profile changes and trigger `FollowThemeAddon.refresh()`.
  ([GH#136](https://github.com/polyipseity/obsidian-terminal/pull/136) by [@janah01](https://github.com/janah01))

## 3.23.0

### Minor Changes

- b66f9d4: Document and require Python 3.9 or above; use 3.9 for development (macOS ships 3.9 by default).
  - Update README badge and install instructions to state Python 3.9 or above.
  - Lower minimum Python version in plugin requirements (magic.ts) from 3.10 to 3.9 so
    the settings UI and checks reflect the same minimum.
  - Use Python 3.9 for development: `.python-version`, Pyright `pythonVersion` in
    `pyproject.toml`; runtime and `requires-python` remain 3.9 or above.
  - Add Python version sync notes in AGENTS.md and comments in pyproject.toml.

### Patch Changes

- e023673: Complete macOS Option key handling and migrate to public xterm.js API.
  - Add Option+Arrow word navigation
  - Add Option+Backspace/Delete word deletion
  - Replace internal `_core.coreService.triggerDataEvent()` with public `terminal.input()`
  - Fix Shift+Enter regression caused by `attachCustomKeyEventHandler` conflict
  - Consolidate all custom key handlers into `MacOSOptionKeyPassthroughAddon`

  ([GH#106](https://github.com/polyipseity/obsidian-terminal/pull/106) by [@janah01](https://github.com/janah01))

- 58bda3d: Use Python 3.9-compatible type annotations in unix_pseudoterminal.py.

  Commit ab83e53 introduced `from typing import Self` (Python 3.11) and
  `type[X] | None` (Python 3.10) in a refactor. The plugin runs on the user's
  system Python, which on macOS defaults to 3.9.6 (Command Line Tools).
  Both Python 3.9 and 3.10 crash with ImportError at startup.

  Replace with `from __future__ import annotations` and forward-reference
  class name. Three lines changed, zero behavioral impact.

  ([GH#107](https://github.com/polyipseity/obsidian-terminal/pull/107) by [@janah01](https://github.com/janah01))

- 3785050: Rename `MacOSOptionKeyPassthroughAddon` to `CustomKeyEventHandlerAddon`.

  The addon handles multiple custom key behaviors (macOS Option key passthrough,
  Shift+Enter, Option+Arrow/Backspace/Delete); the new name reflects its role as
  the single custom key event handler addon. The addon slot is renamed from
  `macOptionKeyPassthrough` to `customKeyEventHandler`. The `macOSOptionKeyPassthrough`
  setting (and its behavior) is unchanged.

## 3.22.0

### Minor Changes

- 7dd4079: Add Python packaging (`pyproject.toml`, `uv.lock`) and Python tests.
  - Provide a reproducible Python environment for tests and tools.
  - Add unit tests: `tests/test_docstrings.py` and
    `tests/test_module_exports.py`.
  - Ensure CI runs the new Python tests and update related files.

- 64a2f23: Fix Option key for Scandinavian/German keyboards on macOS by adding macOptionKeyPassthrough setting. ([GH#92](https://github.com/polyipseity/obsidian-terminal/pull/92) by [@jsade](https://github.com/jsade))
- 25a8a10: Introduce a new **global Font Family** setting that acts as a fallback for
  all terminal profiles. Per‑profile `terminalOptions.fontFamily` still
  overrides this value. Changes propagate immediately to any open terminal
  instances. ([GH#102](https://github.com/polyipseity/obsidian-terminal/pull/102) by [@ChornyiDev](https://github.com/ChornyiDev))
- 939b1bd: Add a new "Profile defaults" settings section and store global
  `terminalOptions` that apply to every terminal instance unless a
  profile overrides them. A modal is used for editing options, and real-time
  updates propagate to open terminals. The previous single `fontFamily` setting
  has been removed in favor of this more flexible system.
- ab83e53: Refactor `src/terminal/unix_pseudoterminal.py` to replace ad-hoc selector callbacks
  with small, well-documented context-manager handler classes and tighten type
  annotations.
  - Introduce `_SelectorHandler`, `_PipePty`, `_PipeStdin`, and `_ProcessCmdIO` to
    centralize FD registration/unregistration and improve EOF handling.
  - Add type hints, docstrings, and safer unregister logic — improves maintainability
    and robustness without changing public behavior.

- ee93ddb: Restore focus to previous non-terminal pane when unfocusing terminal.

  When using the toggle focus hotkey or unfocus command, focus now returns to the last active non-terminal pane (e.g., your note) instead of just blurring the terminal. This improves the workflow when using the terminal in a side panel. ([GH#85](https://github.com/polyipseity/obsidian-terminal/pull/85) by [@Mendi23](https://github.com/Mendi23))

- 54f5990: Add a default profile setting and command to open a selected profile directly from the ribbon button or command palette. ([GH#83](https://github.com/polyipseity/obsidian-terminal/pull/83) by [@archedark](https://github.com/archedark))

### Patch Changes

- c922f59: Fix profile name display in profile list

  Updated `profile-name-formats` and `profile-list.namer-` in all translation files to use `{{info.nameOrID}}` for proper fallback to profile ID when name is empty. Improved format to "Type: Name" style for better readability. Resolves [GH#63](https://github.com/polyipseity/obsidian-terminal/issues/63).

- 89eea3e: Added helper to apply shallow diffs to xterm options and wire live
  updates when terminal options change. Includes tests.
- 2d95186: Emit ESC+CR when the user presses Shift+Enter in the terminal emulator. This
  matches the behavior expected by Claude Code and other TUI applications and
  prevents modified enters from being interpreted as plain CR. ([GH#89](https://github.com/polyipseity/obsidian-terminal/pull/89) by [@davidszp](https://github.com/davidszp))

## 3.21.0

### Minor Changes

- 51872cb: Add a new "Follow theme" option that makes the terminal automatically match Obsidian's colors and update when switching themes. ([GH#74](https://github.com/polyipseity/obsidian-terminal/pull/74) by [@davidszp](https://github.com/davidszp))
- 7fe1a14: Start integrated `zsh`, `bash`, and Git Bash sessions as login shells so user config files load properly and PATH behaves as expected. ([GH#75](https://github.com/polyipseity/obsidian-terminal/pull/75) by [@liuhedev](https://github.com/liuhedev))
- 7fe1a14: Improve the profile picker by showing only terminal profiles compatible with your current OS, reducing clutter and avoiding unusable options. ([GH#75](https://github.com/polyipseity/obsidian-terminal/pull/75) by [@liuhedev](https://github.com/liuhedev))
- 5486c6a: Preserve terminal scroll position across state saves and tab switches by adding a single `scrollLine` field with a bottom sentinel. ([GH#71](https://github.com/polyipseity/obsidian-terminal/pull/71) by [@mokasz](https://github.com/mokasz))

### Patch Changes

- 6a6dbd8: Add Japanese translation ([GH#68](https://github.com/polyipseity/obsidian-terminal/pull/68) by [@oimus1976](https://github.com/oimus1976))

  Added Japanese translation file and updated locales configuration.

- 39f6fd5: Fix invalid JSON in translation files: ([GH#66](https://github.com/polyipseity/obsidian-terminal/pull/66) by [@HNIdesu](https://github.com/HNIdesu))
  - `assets/locales/zh-Hans/translation.json`
  - `assets/locales/zh-Hant/translation.json`

  The entry `components.select-profile.item-text-temporary` contained unmatched brackets, which caused parsing errors and broke localization loading. This patch corrects the brackets so the JSON validates properly.

- eae27fd: Widen modals to ensure they are usable on all themes by disabling `dynamicWidth`. This makes the profile editor and list modals have a width that can be set by theme CSS. ([GH#60](https://github.com/polyipseity/obsidian-terminal/pull/60) by [@haydenholligan](https://github.com/haydenholligan))

## 3.20.0

### Minor Changes

- abd992c: Add Korean translation support for the terminal plugin. ([GH#55](https://github.com/polyipseity/obsidian-terminal/pull/55) by [@BongSangKim](https://github.com/BongSangKim))
- 2824807: Add `$.history` and `$.results` in `DeveloperConsoleContext`.
- 8438d3a: Add right click to copy or paste.
- 5a8d545: Allow customizing right click action.

### Patch Changes

- c5c31ee: Fix escaping on Windows once and for all. Fixes [GH#41](https://github.com/polyipseity/obsidian-terminal/issues/41).
- d8b26e5: Fix terminal disappearing after moving to a new window.

## 3.19.0

### Minor Changes

- 2eb93aa: Add temporary profile to select profile modal.
- 384c2d8: Add "Copy" to pane menu to copy the terminal tab.

### Patch Changes

- e9bd36e: Update `translation.json`. ([GH#49](https://github.com/polyipseity/obsidian-terminal/pull/49) by [@cuberwu](https://github.com/cuberwu))
- 99313ca: Fix broken section links in builtin documentation.

## 3.18.0

### Minor Changes

- 5fe79df: Make terminal hotkeys customizable. Default keyboard shortcuts have changed.
- 680139b: Press "Ctrl" to edit before use in select profile modal.

### Patch Changes

- 612d42f: Add instructions in select profile modal.

## 3.17.1

### Patch Changes

- 83328b6: Re-release of v3.17.0 to fix plugin loading error.

## 3.17.0

### Minor Changes

- 38188e8: Do not save terminal history by default. Fixes [GH#48](https://github.com/polyipseity/obsidian-terminal/issues/48).
- f783af0: Do not save terminal history if restore history is disabled. Fixes [GH#48](https://github.com/polyipseity/obsidian-terminal/issues/48).

### Patch Changes

- 58324a0: Fix terminal history not being restored across Obsidian restarts.

## 3.16.0

### Minor Changes

- 8e35613: Update template, and Obsidian API to 1.4.11.

### Patch Changes

- 0869147: Use a script to launch the terminal instead of via the command line. This may help with escaping arguments. (Escaping quotes on Windows is a clusterfuck...) Partially fixes [GH#41](https://github.com/polyipseity/obsidian-terminal/issues/41).
- f17338f: Update dependencies.

## 3.15.1

### Patch Changes

- 82ec350: Fix default terminal options not setting `documentOverride` to `null`.

## 3.15.0

### Minor Changes

- d6c3203: Add keyboard shortcut for closing the terminal. Fixes [GH#37](https://github.com/polyipseity/obsidian-terminal/issues/37).
- 66177c1: Add option `Intercept logging`. Fixes [GH#38](https://github.com/polyipseity/obsidian-terminal/issues/38).

### Patch Changes

- 88f22cf: (63711193053ae1b850d816b84244f9152b53a407) Fix requiring `@capacitor`.

## 3.14.0

### Minor Changes

- 20cd669: Check Python and package versions as well after pressing the "Check" button in the "Python executable" settings. Resolves [GH#22](https://github.com/polyipseity/obsidian-terminal/issues/22).
- 9a2a89b: Change focus and defocus hotkey to `Ctrl`+`Shift`+`` ` `` for macOS as well. Fixes [GH#31](https://github.com/polyipseity/obsidian-terminal/issues/31).

### Patch Changes

- 959915a: Add profile preset `iTerm2: External`. Helps with [GH#32](https://github.com/polyipseity/obsidian-terminal/issues/32).
- 30198e0: Fix the macOS terminal profiles not setting the cwd properly. To fix your macOS terminal profiles, add `"$PWD"` (including `"`) as the only argument of the profile.
- a619365: Fix terminal finder broken when its width is small. (34e11eaf89813215290a25daf76c680be53dff1f)

## 3.13.0

Debloating `data.json` and bugfixes.

### Minor Changes

- 9afd2d0: Move settings `recovery` and `lastReadChangelogVersion` to `localStorage`. (6d612c570926387ee6b5991475cb993517a39d45)

### Patch Changes

- 0879e6d: Fix `layout-change` loop freezing Obsidian if another plugin calls `getViewState` in a `layout-change` listener. An example is `obsidian-image-toolkit` (<https://github.com/sissilab/obsidian-image-toolkit/blob/c59bfa18c5cdb267a5f5a62637ff8e3b663cbb0f/src/main.ts#L39-L55>). Fixes [GH#26](https://github.com/polyipseity/obsidian-terminal/issues/26).
- e0b40c0: Fix caret scrolling the editor to make itself visible every second. (0879e6d0a8a6c1eebef730376bd7df58fdfba4a5)
- 14bfcb1: Remove debug statements. (+f9fc1874e2c0b0b6c486ae6a13e52bf09cef588d)

## 3.12.3

### Patch Changes

- 01942f8: Fix Python resizer not working with the latest Python packages.

## 3.12.2

### Patch Changes

- 7981fe3: Prefix source map location with plugin ID.
- 8452b18: Respect existing source maps when source mapping.
- 9751bc9: Limit console history to 1024 entries.

## 3.12.1

### Patch Changes

- 9441f4b: Fix plugin potentially failing to load. This may happen if `Community plugins > Debug startup time` is disabled. When it is disabled, Obsidian removes source maps, which erraneously removes JavaScript strings intentionally containinig source map-like content.

## 3.12.0

### Minor Changes

- eab5420: Implement source mapping. Inputs are mapped to `<stdin>`.

## 3.11.1

### Patch Changes

- 8bdd430: Make the `require` patch more compatible with other `require` patches.
- 7155fd4: Simplify `DeveloperConsolePseudoterminal#eval` even further.
- 0a3e545: Fixes significant regression of plugin loading performance.
- d7918a9: Simplify code for evaluating code inputted via the developer console pseudoterminal.

## 3.11.0

### Minor Changes

- 289ec4e: Add command "Open developer console".
- d22f7bf: Add setting `Expose internal modules`.

### Patch Changes

- 53e76ca: Add settings sections.

### Pre-changesets Changelog

- Upgrade minimum Obsidian version to v1.2.8. (`85d498d7cecf28b07e0562c4d9c1c793bf0344c0`)

#### Fixes

- Fix the command to export settings to clipboard. (`993dff6c94b7e70e53c42afdad3fa8e56324a3aa`)
- Fix lifecycle management. (`993dff6c94b7e70e53c42afdad3fa8e56324a3aa`, `46771b52d6db6c1523a959d8204bc921bd7121ca`, `30377ac69a596a1e38fab881510f840fe66a5afc`)
- Fix terminal throttling. (`993dff6c94b7e70e53c42afdad3fa8e56324a3aa`, `279c7ff8ca187e4efdb583cbac4a1d931c93713e`..`bcd569e156a7637a90e7cfbd8cba3610ef6752d6`)
- Fix `updateView` not updating the inner title. (`45603f33109f10be0bc7c040fa1addc42153d92f`)
- Fix failing to load the plugin if settings are malformed. (`45603f33109f10be0bc7c040fa1addc42153d92f`)

**Full changelog**: [`3.10.0...3.11.0`](https://github.com/polyipseity/obsidian-terminal/compare/3.10.0...3.11.0)

## 3.10.0 (2023-07-10)

### Features

- Add font terminal options. Closes [GH#20](https://github.com/polyipseity/obsidian-terminal/issues/20). (`ed9077348755cc863958a39a5cf45d4b55720d0d`..`f3145847ff37a438e090e33d399943e4461ad381`)

### Fixes

- Fix typing into the find textbox not working. (`629143c952181524a886b07b4602290a207bf1fa`)
- Fix wrong find results when no matches. (`691f1a2aa8dc759486f610ea3e7a7f83bc7e865a`)

### Improvements

- Show when the profile is invalid in the `Type` setting. (`46c8598cb2e14dafd1e6266366e6479cb10e036c`)

**Full changelog**: [`3.9.2...3.10.0`](https://github.com/polyipseity/obsidian-terminal/compare/3.9.2...3.10.0)

## 3.9.2 (2023-07-01)

### Improvements

- Improve Python code. (`977dd978b3acb3ae272407d9112f1c88433f0c4a`, `1757d54dee038cb35f8aca4e3e44b601d3ac6c4e`, `5d7c6a92aee1a7c07c88da611d457ec6bd00becd`)
- Update npm packages to remove vulnerabilities. (`5d7c6a92aee1a7c07c88da611d457ec6bd00becd`..`aa2e327b6abdf91f93f8bb7c9db7e00d52a829b7`)

**Full changelog**: [`3.9.1...3.9.2`](https://github.com/polyipseity/obsidian-terminal/compare/3.9.1...3.9.2)

## 3.9.1 (2023-05-25)

### Improvements

- Large refactoring of the code base. There may (or may not) be new bugs. (`8f910b554e97d2bb819575b59f9af3b85c8ac7b0`..`1a6476a9b67beb1083b7cabaf4a9d0782c7f49e2`)
- Add support for `pnpm`. (`ed08a97ee2f50bd1869580f8b9f46e945be80093`..`621e8b56b91c5570fa7f628a27b6a7a6834c2b50`)
- Remove confusing "Malformed data" notice. Fixes [GH#19](https://github.com/polyipseity/obsidian-terminal/issues/19). (`4d8a0fa459c5d982160bdfedc5e09ac9f9dd19f3`)

**Full changelog**: [`3.9.0...3.9.1`](https://github.com/polyipseity/obsidian-terminal/compare/3.9.0...3.9.1)

## 3.9.0 (2023-05-10)

- The minimum Obsidian version has been increased to v1.2.5. (`dbc26a396f3d97cb625e577d10ebc537f5548493`)
- Add donation options. (`15ef8207a3df00b23fc54d1a75ec842925f602ef`..`58df51d64977e93cd98b44f58f0f246e37953214`, `b59e915611f2ce6de83f5eab68165ac06726bcdc`, `420ee154c526298387fb52fb4c40b432486793b3`)

### Features

- Implement top-level `await` in the developer console. (`7d2219e9bceef8459504c820099ff3c61bd737bd`)
- Inject context variable `$$` into the developer console. It can be used to dynamically change terminal options. The API is available in [`sources/@types/obsidian-terminal.d.ts#DeveloperConsoleContext`](sources/%40types/obsidian-terminal.d.ts). (`557fd14fc31f0da351d1690852d387f2fd600fac`)
- Add setting `Open changelog on update`. (`881f39889974a543bac876f933e1e330bfff6f27`)

### Improvements

- Cleanup documentation view. Extra useless functions are removed. (`7c3e4dae5112f6d95780c610219a3c5dd4098364`)

**Full changelog**: [`3.8.0...3.9.0`](https://github.com/polyipseity/obsidian-terminal/compare/3.8.0...3.9.0)

## 3.8.0 (2023-04-29)

### Features

- Patch `require` so that `require("obsidian")` works in the developer console. (`89cf2cc34a64f8cd373c8e3dd8da1e7b3f020f5c`)
- Add internal support for custom terminal options. (`80df07f698450947b04ef2f5b69e11ce52f5d9dc`)
- Add raw data editing for profiles like the one for settings. You can use this to configure terminal options (refer to [`xterm.js` documentation](https://github.com/xtermjs/xterm.js/blob/2fdb46919ce7a329afe65fe69bcf948d310a2b8a/typings/xterm.d.ts#L26)). An UI for terminal options will be added shortly. Address [GH#11](https://github.com/polyipseity/obsidian-terminal/issues/11) and [GH#16](https://github.com/polyipseity/obsidian-terminal/issues/16). (`fbe2de717c5e46436c929240c8450839139ce7c1`)

### Fixes

- Fix re-enabling plugin overwriting history due to unloaded CSS. (`e02e43918c82dcb8f9641dc2ca2be208e23a3caa`)

### Improvements

- Improve the icon for `whole words` in find in terminal. (`dfb3da51878bd8b7e9004afffc9097e3e01c79a8`)
- Decrease loading time by ~20%. (`c4ea4912e5f9b412d31df70b3881570a47faebae`)

**Full changelog**: [`3.7.0...3.8.0`](https://github.com/polyipseity/obsidian-terminal/compare/3.7.0...3.8.0)

## 3.7.0 (2023-04-11)

### Features

- Add 3 profile presets: 'powershell: External', 'powershell: Integrated', and 'pwsh: External'. `powershell` stands for Windows PowerShell while `pwsh` stands for PowerShell Core. (`1767d2d9f80a269ba24eecd0c45fd8bf0ed9050c`)
- Color messages in developer console. (`107826a45b255367f336e00e0cb518f1851a8306`)

### Improvements

- Speed up (re)starting a new developer console significantly. (`5a407cc9ed9b3e985f63d56aa7aed4a3b17e33ae`)
- Improve developer console messages significantly. (`e6b5ae83c448398105ec11444722852a6a1b11b4`)

**Full changelog**: [`3.6.0...3.7.0`](https://github.com/polyipseity/obsidian-terminal/compare/3.6.0...3.7.0)

## 3.6.0 (2023-04-04)

### Features

- Add 'root directory' button next to working directory when editing a terminal view. (`4991ccb8548b3034f8f753924f1fbd95523259be`)
- Add 'focus on new instance' setting. (`c7db57e1328da5883a3587d0d812905bc30f58e1`)
- Add 'restore history' profile setting. (`c1b3a69dbd71d7fecc080e5b6791b81260dc6ccf`)
- Add 'success exit codes' profile setting. (`3d9aaca914837df324200307e634d1f7f4cd42da`)

### Improvements

- Developer console history can be kept now. (`7ced419b9762ff92a28cadf0355a54f0200b6209`)

**Full changelog**: [`3.5.1...3.6.0`](https://github.com/polyipseity/obsidian-terminal/compare/3.5.1...3.6.0)

## 3.5.1 (2023-03-28)

### Fixes

- mobile: Fix 'Save to HTML'. It no longer does nothing on Android and soft locks Obsidian on iOS. (`b1201a089a3f3447e09249651434995b11bb283b`)

### Features

- The latest commit for the plugin can now be installed using [Obsidian42 - BRAT](https://obsidian.md/plugins?id=obsidian42-brat). (`5f263690e80d6298eb02ffade41a10beedd4ce1f`..`bda61d4ee1a82c7b9694912ae0353e178f0f0756`)

### Improvements

- Use CSS to hide the status bar, making the hiding customizable. (`84c55993db3d3e8a86d283e83df0c58dfa4d8eaf`)

**Full changelog**: [`3.5.0...3.5.1`](https://github.com/polyipseity/obsidian-terminal/compare/3.5.0...3.5.1)

## 3.5.0 (2023-03-20)

### Features

- Add 6 external profile presets. Helps with [GH#16](https://github.com/polyipseity/obsidian-terminal/issues/16). (`c9a51249d35fe429d5cc4eb8a307612177de896e`)
- Automatically pin new terminal tabs to avoid accidentally terminating terminals. Configurable in settings. (`beb24cc25802750b1681358e42fd74ccbe51f83a`)
- Add support for dragging and dropping files into the terminal to paste their filepaths. See [GH#16](https://github.com/polyipseity/obsidian-terminal/issues/16). (`7c5e4617072d1b77a7d9f11b0e886c8e9d051f91`)

### Fixes

- Fix invalid regex crashing find in terminal. (`9da6bb9494fa0079fb1b60a8140277e1dbff9860`)

**Full changelog**: [`3.4.1...3.5.0`](https://github.com/polyipseity/obsidian-terminal/compare/3.4.1...3.5.0)

## 3.4.1 (2023-03-14)

### Fixes

- Fix error opening documentation. (`df085f2a505983592f7d50e31bdc3d52a89f29f3`)

**Full changelog**: [`3.4.0...3.4.1`](https://github.com/polyipseity/obsidian-terminal/compare/3.4.0...3.4.1)

## 3.4.0 (2023-03-14)

This update focuses on performance of plugin loading. The loading time has been decreased significantly, making it more viable for slow platforms (like mobile).

### Features

- Add Git Bash preset. Helps with [GH#15](https://github.com/polyipseity/obsidian-terminal/issues/15). (`4b2b63cf2ab0477a4dcd22e78db7e4103c6b0d8c`..`d9543e88c407b19180a3f25371de7391f0160857`)

### Improvements

- Throttle terminal resizing to reduce flickering. (`04899b5f6ae3eef1a4561ba022db5ebbab9f785f`..`f947c780c7c38f8bb4e2f02c163de0b72024dfe8`)
- Compress JSON and text files, decreasing bundle size from ~1.8 MB to ~1.45 MB. (`ed2e4b671518ec79c6de8f11e3889cae574ea9cb`, `1e98d9429e788e472dc83caa61824a1338e54586`)
- Reduce startup time by ~80%. (`fe93210ffd44ccf1b1e48d625963140f008fea83`, `a199af9baf212a419d3ff503878bd6b835e762f4`..`ddd3f3a16e67d29b4ba3a07beeeae05cfcb36fc4`)

### Miscellaneous

- Add npm commands to install the plugin. (`854e1338072f325b6e450817b568244f89693dce`)

### Internals

- Make monkey patches more resilient to errors. (`af35b0176e1f11e32be5764ff17f93a2a01e8f7f`)

**Full changelog**: [`3.3.0...3.4.0`](https://github.com/polyipseity/obsidian-terminal/compare/3.3.0...3.4.0)

## 3.3.0 (2023-03-06)

Just a small release to push out the unpublished changes.

### Features

- Add Windows Subsystem for Linux preset as suggested in [GH#14](https://github.com/polyipseity/obsidian-terminal/issues/14). (`7a787996ddf96403ee29dfb13c0f9a9961853474`..`720388c0fdf0833137df479e43f24524939252c2`)

### Improvements

- Improve startup time significantly by initializing developer console on demand. (`c023f15e48c04cda8ecd3e4a4cf9f258e86f4a5e`)
- Stablize CSS class names for custom Svelte components. This should make it way easier to maintain custom CSS for them. (`d9e306563c8b8396c79c4b57e69287af45b604b3`)
- Rewrite developer console paging algorithm. It should fix most (if not all) bugs with it, including resizing. (`8a94ef19610e2d4b689dde4ae5bc5843d55b264f`)

### Fixes

- Fix creating instances near existing ones in left and right leaves. (`f055a3b8e77e0349eacbf66a55a21f7784280061`)

**Full changelog**: [`3.2.0...3.3.0`](https://github.com/polyipseity/obsidian-terminal/compare/3.2.0...3.3.0)

## 3.2.0 (2023-02-27)

Emulating a text area in a terminal is insane...

### Notices

- The minimum API version has been bumped to v1.1.13. Please update your app to the latest version. (`e2733c5c36003db5556819088b50bad29671d4e0`)

### Features

- Developer console terminal is now interactive. You can evaluate code like the normal developer console now. (Spent too much time on this.) (`bcdd8dbff0d652c8eb9a389f734db2c3a5891323`...`e2d8690767f81958b1a0d95ac412a12ac3ab0c33`)
- You can set custom title of the terminal from the shell (if your shell supports it). (`3718829159b1c5960dec430df78ed5d70c4a9abb`)
- Four new options for 'New instance behavior'. They are 'New left tab', 'New left split', 'New right tab', and 'New right split'. (`bcdd8dbff0d652c8eb9a389f734db2c3a5891323`)

### Improvements

- All settings should have an icon representing it. (`eb1a647d0336041a7f705a3476f18bd5ed738913`)
- Improve find in terminal.
  - Autofocus on the find input when you activate it. (`7d0c857e9bd68e4b15028dc0e5e9cc5e187ac5f5`)
  - Pressing `Esc` when focused on find in terminal closes it. (`2ce8bdcd182c3abaf20bddacf925a84693cb8e50`, `7f13dd47fd5dab814bf9028a12f5e91c2bbdf67d`)
  - Add ARIA labels. (`c747a490a158c7891effb24642d790ca58699de9`)
- Improve working directory handling to reduce confusion like in [GH#12](https://github.com/polyipseity/obsidian-terminal/issues/12). (`55b917052b371eb566976af7d13b6345c64554ef`, `985b6100ef14e9f0933de0859dd0e8872e217490`)
- Add double confirm dialog hint. (`0f043376fb6f2528b826066128666baa855c774d`)
- Make terminal resizing extremely responsive. (`73a7836522d56e92b064a76a09bf18fc87d7ec42`)
- Find in terminal now has intro and outro transitions. (`bcdd8dbff0d652c8eb9a389f734db2c3a5891323`...`ef39cb1177af6cc108f8e61d179eff89056b48f8`)
- Add 'Clear' button to terminal context menu. (`1a2f3104b6034065b1f7e1a0e5cd410254eef52c`)

### Fixes

- Fix some translation strings. (`88cbcf603ff0429d26f1616b7af67bf4cf27f3f9`, `2a4a4cfe45f4ffd787feb134ef0545af7a832fb5`)
- Unfocusing terminal also works when find in terminal is focused. (`f7cde90970128bd4bbf1578fb2e1d3249451a628`)
- Improve compatibility with pop-out windows. (`798b2988875e0688f7602efb20fbd6702edf00f9`..`59955f4ee1e9102dd956537464e53b88cc1a6d12`, `f38d0082a0fc9cccbb75c7383aa6c35810b1e9b8`..`7b8364086873ebeee11fd506c2f139708be6e740`)

### Internals

- Load translations on demand. (`268c684ec97f858d5a6ef030130b834eda305442`)
- Delay removing exit code temp file to print less warnings to the console. (`6923553979451e1da6200c7ac01e637f2f2563ae`)
- Avoid using non-standard functions. (`44dcfaf89f7638e77e7e0c0306c12c14ac613e00`, `8de1c59e2e6ca6afebf4c7f0fd676077d1a07502`)
- Only create one `ConsolePseudoterminal`. (`bd97d08b1186584d607a8530b116c1aad1d9a761`)
- Use reference-counted `RefPseudoterminal` in preparation for duplicating terminals. (`02249373db897a683628cd8363199ba512d55686`)

**Full changelog**: [`3.1.0...3.2.0`](https://github.com/polyipseity/obsidian-terminal/compare/3.1.0...3.2.0)

## 3.1.0 (2023-02-20)

This update focuses on quality of life improvements.

### Notices

- You can actually download the plugin on mobile now. Somehow this has not been caught for a long time.
- Settings will probably be broken again. The plugin will attempt to fix it without changing it as much as possible. In case it goes wrong, you can recover the previous setting from the plugin itself now.

### Features

- Add settings recovery. It can recover settings that are valid JSON but not completely valid for plugin settings (like settings from a previous version). (`a8d702240730e4a50c22787b718409a948dd0bca`)
- Add importing settings and exporting settings from the command palette. Using a file requires navigating to a markdown file first. (`e76949eb6694fcc4655a3b0d269116e199dc17b1`)
- Add raw editing of settings. You can import and export settings there as well. (`6b8314252451d42c4de5a0d0e9218a9617e3cca8`)
- Make history navigation buttons of the terminal view work. Using the `Edit` context menu item will add history. (`69c49596b289b9de8d91f4315ed1d719c8a5a189`)
- Read readme and changelog (this very file you are reading now) from the plugin itself. They can be accessed from the command palette or the settings UI. (`3d0c514231585a40bea5f8baf2a6e246d6ab9e35`)
- Open changelog on plugin update. (`29baeb4914ace485c6f3f3d4b489f1fdd876af87`)
- Intercept all key when the terminal is focused. (`4e18bdc49320b8230dec5ad155e67692cd79b40d`)
- Add keys to clear terminal (&lt;Ctrl+Shift+K&gt;; macOS: &lt;Cmd+K&gt;), start find in terminal (&lt;Ctrl+Shift+F&gt;; macOS: &lt;Cmd+F&gt;), and toggle focus of terminal (&lt;Ctrl+Shift+\`&gt;; macOS: &lt;Cmd+\`&gt;). Closes GH#7. (`9a384ff055709300069386258ff447fd27affbe9`)
- Add 2 settings to control where to open terminal. Closes GH#3. (`ba871ff161d536ea8d6576d8f7467f4425797370`)
- Add Python executable checking button in profile settings. It checks and prints the version in a notice. Could help with GH#9. (`dce6ead590417c2df470f327388f8f67bae2f5a5`..`1521bd5fd5d59012f94ca35aeb21e48c0c9b9929`)
- Open readme on first install of the plugin. (`0e89d05b0269f9e912094f3364a33f6a1f65b3e6`)

### Improvements

- Improve typing negative numbers in settings. (`e89f36a8f957524b685452d4c7cd1221e1595839`)
- Make settings UI &lt;Tab&gt;-friendly. (`196f1230e0e3e8a2411318d822fbf2f94880a81e`..`19c3fa8cc3f34e00fc874bcbbafe96ab1466c4ea`)
- Various minor improvements to UIs.
- Ribbons translate automatically. (`22a299013504439aecd78db4456a6866c47ebd67`..`f58cbff9ff941b67072f64eae9ed2674bd4400fe`)
- No more empty terminal tab name (`Terminal:`). (`535aa52a46fe67ffed93cd84d7903bfe1442c493`)
- More information about profiles are displayed. (`eb73553fb53e8292b9e73088567bc1dfcc61f322`, `8b45a6e420a1b3130351c964f3240c5cbecd398c`..`5f59ab6d60d51635214f54123e34d61b7aa87cc3`)

### Fixes

- Fix a setting reset button. (`555001371e16562bb34a92291571d1d2f82d5b7e`)
- Mobile: Fix unclickable modal close button. (`e9fc80f68a353bb1c60d29c45ccd5f5baaf058ac`)
- Fix spawning terminal notice spam. (`d8a69103629340970589a23e2d71120ef2111052`)
- Make plugin downloadable on mobile by downgrading minimum app version. (`165b414e68e26027bcf677795bdc5d2d01380680`)
- Fix empty Python executable not disabling Python. Fixes GH#8. (`09f2b3d1b0ae23867827977f2dbbba6b6f4f6460`)
- Windows: Fix pressing &lt;Ctrl+C&gt; exiting the terminal resizer. (`5bff3f0749f16be80bfeb8a3ba903b0f8c6f79c4`)
- Mobile: Fix bottom of terminal view covered by navbar. (`3230ca61defe56429358fcf368fade77abb6991d`, `dc875923e67300e2a0826d4e9332c51c2f42c19b`)

### Internals

- Improve UI code using `UpdatableUI`.
- Potentially invalid data are validated. If invalid, they are fixed and logged. (`ad9e9bf0c2def5e4bcb999fdff05b776e988d11b`, `1d4cc6abd5ab0bba1a74d9c7aa1854d5e949aecf`, `d6c1b5b298114cd267e2d7101a053e2dfb60a1e1`)
- Rewrite translation files to use vocabularies. (`c5ba24d8707fc814a3d5d87f0e9ace97124ffd2e`)
- Handle missing translation keys and interpolation. (`575cbfeb4293f7d602124f6470f5fb95ccf3b99c`)
- Improve plugin loading. (`71f2e948c8dcee77ced2f772aeac204ab7f8dcf5`)

### Miscellaneous

- Change license from "MIT" to "AGPL-3.0-or-later". (`77d9d9477b0dc1d56ab3b0cd36d3ba53ef5e52ff`)
- Improve documentation. Closes GH#4 and GH#6. (`57a85254e1fd7bf9ed5a6feab08784b26d983090`, `25df148d992056b8378ff42d459120f4c48b52f3`)

**Full changelog**: [`3.0.0...3.1.0`](https://github.com/polyipseity/obsidian-terminal/compare/3.0.0...3.1.0)

## 3.0.0 (2023-02-12)

A major version bump as there are many shiny new features this time! ✨

### Notices

- Please reconfigure your settings. Old settings will likely be overwritten.
- Now usable and useful on mobile! (You can only open developer console, however...)

### Features

- Implement terminal profiles! Comes with several presets. (`dda444885bd032fc4c85e9d9b95ace90be706d68`)
- Implement editing arguments. (`dda444885bd032fc4c85e9d9b95ace90be706d68`)
- Allowing specifying Python executable per profile. (`dda444885bd032fc4c85e9d9b95ace90be706d68`)
- Add buttons to undo and reload all settings. (`d12898142b16a3daed0b1e4826b5f759fecaffc2`)
- Add commands and context menus to select terminal profile. (`804a3448f58d44a6bea9cccfde579fb1fc7ed4cd`)
- Add a ribbon to select terminal profile. (`9ea5c140102342e6916c596257ce32c16c440b87`)
- New terminal type: Console. It prints messages from the developer console. Works on mobile. (`3619f5865d054269819095cbad912184377e66e8`)
- Implement editing terminal. You can change terminal profile and working directory. (`c9909513604d5b2b2f15cbe9dbeb9936a7c85018`)

### Fixes

- Fix unable to find after terminal restart. (`5586baa16320da28acb6c3a64f4b73c58e760013`)
- Fix escaping arguments. (`a4fd03d737fe86b1d2ccd9bb59aa0429445a4fb0`)
- Make context menu usable on mobile by keeping `contentEl`. (`0ec66b4e632a272e199b7c506189ef303a5b5b97`)
- Fix updating terminal tab name. (`1e7adcc23abeef98fb96ac587aaf4912209af10d`)
- Fix find in terminal styling on mobile. (`7de6c2a69715882e076fae5b42940daa7c28add6`..`35e8e5f6fdeb90986b193a4bfcab952788faa1ff`)

### Internals

- Improve code, as always.
- Improve build scripts.
- Settings are validated and fixed on loading. (`5b78d4d10f1dff36abfc30c6695ac2755eb8045d`)
- Freeze `as const`-ed objects. (`5023e90fd54a9457d1182526e4d5d18e22311049`)
- Update npm packages.

**Full changelog**: [`2.11.0...3.0.0`](https://github.com/polyipseity/obsidian-terminal/compare/2.11.0...3.0.0)

## 2.11.0 (2023-01-28)

### Features

- Add GPU acceleration! Now scrolling the terminal is super smooth. (`078c36818bfbb038501bd4302e5c45ead53f12ba`)
- Improve settings UI. (`e3790ae02a7839aca2ef8659a16fcacebbc02d52`)
- Add setting to specify terminal renderer. (related to GPU acceleration) (`e029c710f3cda5b9dd209c517702ad1360754f20`)
- Add find in terminal function! Right-click terminal tab header to access it. (`925328b32c11470ae195b5061afe05b84d0f0d1b`)

### Fixes

- Fix unable to unfocus from terminal. (`22cd684673b69860f442d86cac5d2ae9546c85a2`)
- Fix reset all settings not resetting all settings. Again... (`270530dde452ef0db5a0bf5ee813dc6d7072fa79`)
- Decrease the chance that the terminal resizer fails to initialize. (`ba9c34f4be014d641670ba1b01d53ec6d1723c18`, `781a4ec764628439aca519d7cc31e69f84e7f00e`)
- Improve accuracy of terminal resizer. (`76c85dffda284e95a1deb234198bbf4db2e7fb8a`)

### Internals

- Housekeeping.
- Handle more uncaught errors.
- Add several minor terminal addons. (`9d3e38acf096517f5425fd2dd7c53a45ed5bbfaf`..`6ab523fbe7f328e758c7e6d88e149ba95b769d7a`)
- Log discarded errors. (`ab836e6bc692cd3806ee0ab77aa78a01d2211f4b`)
- Fix encoding of Python stdios. (`8fbb087d6f00798434118bc86c46a4f15ad6b37b`)
- Make `win32_resizer.py` report inability to find the correct window. (`028cde8159a12e7f346db74a472bdcb8c0fed907`)

**Full changelog**: [`2.10.0...2.11.0`](https://github.com/polyipseity/obsidian-terminal/compare/2.10.0...2.11.0)

## 2.10.0 (2023-01-23)

### Notices

- Updating the plugin starting from this version to a newer version will no longer close all active terminal views. (Does not include updating from a previous version to this version.)
- Please reset your settings and reconfigure it.
- Linux, macOS: Please specify a terminal emulator (not a shell) for external terminal, and a shell (not a terminal emulator) for internal terminal.
- macOS: This is not necessary if you have only used the release versions. But just in case, you might need to reset settings to apply the external terminal cwd fix.
- macOS: The external terminal cwd fix is implemented by passing `$PWD` as the first argument to the external terminal. This might cause issues with non-default terminals. You may need to edit `executables.darwin.extArgs` in `.obsidian/plugins/terminal/data.json` to remove the first argument. Also see the hint.
- mobile: You can only change settings on mobile for now.
- Hint: There are hidden settings to set the launching arguments in `.obsidian/plugins/terminal/data.json`. Search for `intArgs` and `extArgs`. I still need to figure out how to present the hidden settings in the settings UI well.

### Features

- Terminal view no longer closes when the underlying process terminates. (`934eb24e2c7106e1122c8c29e4160ca5d55749ef`)
- Add terminal restoration message in the format of `* Restored history at (time)`. (`5dd1efb5709af6d5f7dae7ee5d4b813fc4156612`)
- Add menu to restart terminal and resizer. Access by right-clicking terminal tab header. (`313b4b8f0c2ec2f71d79fd519925aab71cfff910`)
- Add settings to disable annoying notices. (`602954ee0ee619368ffb770310262656ee1a1551`)
- Add settings to specify external terminal separately. (`a80466f309483f6971c29b85d5825449ab93c448`)

### Fixes

- Terminal view persists when updating the plugin. (`934eb24e2c7106e1122c8c29e4160ca5d55749ef`)
- Windows: Pressing `Ctrl-C` will no longer close the resizer sometimes. (`fc95167374d3174ce94ce47ecc8bb41709b2c535`)
- Fix "reset all" not resetting all settings. (`133a141e10b09f9bf29c59ed5ffaa6cde5594b72`)
- (See notices) Mobile: Fix plugin not loading. (`3b55de2c48bb5bbcb35f7a4d5a533b58d520670d`..`63c99375fbf29ef9fa6cbf27dd527071987a13fd`)
- (See notices) Linux, macOS: Fix external terminal not opening by separating external and internal terminal executable. (`a80466f309483f6971c29b85d5825449ab93c448`)
- (See notices) macOS: Fix external terminal not starting in the specified cwd. Might not work with non-default terminals. (`0b66970f065160e713067bb930bedf97f7f71793`)

### Internals

- Housekeeping.
- Refactor terminal files.
- Handle more uncaught errors. Less errors in the developer console!
- Update npm packages. (`02f455b7c8b196116d45d98dd8fe51f750671b59`)
- Improve build scripts. (`02b0174ec8b6252dcd98fbc1925069db41d5ab23`)

**Full changelog**: [`2.9.0...2.10.0`](https://github.com/polyipseity/obsidian-terminal/compare/2.9.0...2.10.0)

## 2.9.0 (2023-01-21)

After lots of hard work, v2.9.0 is finally ready! 😅

### Fixes

- Fix integrated terminals on Linux and macOS (more generally, Unix). Python 3.10/+ is required but Python packages `psutil` and `pywinctl` are no longer required on Unix platforms. This should address the problem with integrated terminals of [GH#2](https://github.com/polyipseity/obsidian-terminal/issues/2). (`7812e8f148a0f52c2f576dded17266de07e3cebc`..`5dbea610f75dbadce28d54b90c8549fb6c24fc6e`)
- Change default Python executable to `python3` to avoid starting Python 2. (`ba931427b1e5e2dd4a716ff90946e7a855eb5aea`)
- Fix error handling. (`905d52e06eb83c6f915c9bb4fa4fcb2afece7327`..`8ac982e97ab32249135ffe36cc7ffc03548af059`)

### Internals

- Validate language files. (`e919a7cf4fa165a92dc9c91f40f448ef9ae999c5`..`29fdad08527e7b798277d0aed4b231aedf77105e`)
- Housekeeping.

### Miscellaneous

- Allow plugin to be enabled on mobile. It does nothing though. (`cb40072e533b1dc20d441485817bced1b49b55ea`..`b400a4412f29fda901e579b7b2968305579ac4f1`)
- Add all languages available in Obsidian (untranslated except for 2). (`29fdad08527e7b798277d0aed4b231aedf77105e`)
- Update translations.
- Update `README.md`.

### Known bugs

- Opening external terminals is still broken on Linux and macOS.

**Full changelog**: [`2.8.1...2.9.0`](https://github.com/polyipseity/obsidian-terminal/compare/2.8.1...2.9.0)

## 2.8.1 (2023-01-14)

### Fixes

- Fix failing to load plugin. (`fc07030d02699323f103b9609590ca5f6d6245ef`)
- Housekeeping.

**Full changelog**: [`2.8.0...2.8.1`](https://github.com/polyipseity/obsidian-terminal/compare/2.8.0...2.8.1)

## 2.8.0 (2023-01-14)

### Features

- Add 2 new plugin settings.
  - Hide status bar (`86c6602bd2b6b2e93f13e182ae11daa413a28cf3`)
  - Enable Windows 'conhost.exe' workaround (`e2710eca0e38570e812cd7beb467b71223a4696c`)

### Improvements

- Log error and notify user if terminal resizer fails to start. (`5be0367243ad9a4655f9b09575d6a17ee317a707`)

### Fixes

- Fix terminal not starting if terminal resizer fails to start. (`459ac226e08bc8898885731a41de6406af10c322`)
- Fix text escaping unnecessarily in notice messages. (`0dc8152517d29f896021beeafd355c4f2b8d2907`)

**Full changelog**: [`2.7.0...2.8.0`](https://github.com/polyipseity/obsidian-terminal/compare/2.7.0...2.8.0)

## 2.7.0 🥳 (2023-01-12)

The plugin has just been [accepted](https://github.com/obsidianmd/obsidian-releases/pull/1472) into community plugins! 🥳

You can now get the plugin here instead: <https://obsidian.md/plugins?id=terminal>

No, there is no celebration for this. 😞

### Features

- Add setting to configure or disable Python terminal resizer.

### Fixes

- Fix integrated terminal not resizing when the terminal is not focused.
- Fix integrated terminal window not hidden when Python terminal resizer is unavailable.
- Fix potential issues with `cmd.exe` argument escaping.
- Housekeeping.

### Others

- The view type of terminal is changed from `terminal:terminal-view` to `terminal:terminal`. Existing views will break unless you know how to modify `.obsidian/workspace.json` to fix it.
- Improve `README.md` significantly.
- Create `CHANGELOG.md` (the file you are viewing now).

**Full changelog**: [`2.6.1...2.7.0`](https://github.com/polyipseity/obsidian-terminal/compare/2.6.1...2.7.0)

## 2.6.1 (2023-01-06)

- Fix 2 bugs.
- Housekeeping.

**Full Changelog**: [`2.6.0...2.6.1`](https://github.com/polyipseity/obsidian-terminal/compare/2.6.0...2.6.1)

## 2.6.0 (2023-01-05)

- Add the `Save as HTML` functioin to the tab context menu.

**Full Changelog**: [`2.5.1...2.6.0`](https://github.com/polyipseity/obsidian-terminal/compare/2.5.1...2.6.0)

## 2.5.1 (2023-01-02)

- No user-facing changes.
- Fix tiny memory leak sources.
- Less errors in the developer console.
- Housekeeping.

**Full Changelog**: [`2.5.0...2.5.1`](https://github.com/polyipseity/obsidian-terminal/compare/2.5.0...2.5.1)

## 2.5.0 (2023-01-02)

- Implement terminal history restoration.
- Change default Linux terminal executable to `xterm-256color`.
- Housekeeping.

**Full Changelog**: [`2.4.2...2.5.0`](https://github.com/polyipseity/obsidian-terminal/compare/2.4.2...2.5.0)

## 2.4.2 (2023-01-01)

- Change icons of reset buttons to icons that represent the corresponding settings.
- Improve a setting translation.
- Housekeeping.

**Full Changelog**: [`2.4.1...2.4.2`](https://github.com/polyipseity/obsidian-terminal/compare/2.4.1...2.4.2)

## 2.4.1 (2023-01-01)

- No user-facing changes.
- Various minor code improvements.

**Full Changelog**: [`2.4.0...2.4.1`](https://github.com/polyipseity/obsidian-terminal/compare/2.4.0...2.4.1)

## 2.4.0 (2023-01-01)

- Add language settings.
  - Translated text are dynamically updated when language is changed.
- Add support for 2 locales: `简体中文` (`zh-Hans`), `繁體中文` (`zh-Hant`)
- Fix various bugs.
- Improve code.

**Full Changelog**: [`2.3.3...2.4.0`](https://github.com/polyipseity/obsidian-terminal/compare/2.3.3...2.4.0)

## 2.3.3 (2022-12-31)

- Fix terminal persistence across Obsidian restarts.

**Full Changelog**: [`2.3.2...2.3.3`](https://github.com/polyipseity/obsidian-terminal/compare/2.3.2...2.3.3)

## 2.3.2 (2022-12-31)

- No user-facing changes.
- Improve code.

**Full Changelog**: [`2.3.1...2.3.2`](https://github.com/polyipseity/obsidian-terminal/compare/2.3.1...2.3.2)

## 2.3.1 (2022-12-31)

- Configure esbuild to build an even smaller `main.js`.
- Fix status bar hiding and error ignoring.
- Improve code.

**Full Changelog**: [`2.3.0...2.3.1`](https://github.com/polyipseity/obsidian-terminal/compare/2.3.0...2.3.1)

## 2.3.0 (2022-12-30)

- Hide status bar when the terminal is focused to avoid obstruction.
- Improve terminal resizing.
- Change internal structure of settings data. (You may need to reset or delete settings.)
- Potentially reduce plugin loading time.
- Code improvement.

**Full Changelog**: [`2.2.0...2.3.0`](https://github.com/polyipseity/obsidian-terminal/compare/2.2.0...2.3.0)

## 2.2.0 (2022-12-29)

- Commands now work outside of editing mode (i.e. reading mode).
- Improve reporting exit code of terminals.
- Fix web links in terminal view not opening.
- The backing terminal is automatically resized with Python 3.
  - Makes the terminal more usable generally, especially TUIs.
  - Tested on Windows only.
  - Python 3 is only required for this enhancement, otherwise it remains optional.
  - Run `pip install psutil pywinctl` before using.
- Code improvement.

**Full Changelog**: [`2.1.0...2.2.0`](https://github.com/polyipseity/obsidian-terminal/compare/2.1.0...2.2.0)

## 2.1.0 (2022-12-27)

- Add `Notice timeout` setting.
- Various minor quality-of-life changes.
- Implement internationalization and localization.
- Fix various bugs.
- Optimize code.

**Full Changelog**: [`2.0.0...2.1.0`](https://github.com/polyipseity/obsidian-terminal/compare/2.0.0...2.1.0)

## 2.0.0 (2022-12-27)

- Add functionality to embed terminals inside Obsidian.

**Full Changelog**: [`1.0.0...2.0.0`](https://github.com/polyipseity/obsidian-terminal/compare/1.0.0...2.0.0)

## 1.0.0 (2022-12-26)

Initial release.

**Full Changelog**: [`0.0.1...1.0.0`](https://github.com/polyipseity/obsidian-terminal/compare/0.0.1...1.0.0)

## 0.0.1 (2022-12-26)

**Full Changelog**: [`0.0.0...0.0.1`](https://github.com/polyipseity/obsidian-terminal/compare/0.0.0...0.0.1)

## 0.0.0 (2022-12-26)

**Full Changelog**: [`717c0adec4eca8744da20e9d10a504f5edd95a3a...0.0.0`](https://github.com/polyipseity/obsidian-terminal/compare/717c0adec4eca8744da20e9d10a504f5edd95a3a...0.0.0)
