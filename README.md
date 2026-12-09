<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" width="128" height="128" alt="The keerow ghost: a purple pixel ghost in black sunglasses">
</p>

<h1 align="center">keerow-terminal</h1>

<p align="center">A tidier, smarter terminal that makes <a href="https://kiro.dev/cli/">Kiro CLI</a> feel awesome and clean.</p>

```
                • • • • • • •
          • • • • • • • • • • • • •
      • • • • • • • • • • • • • • • • •
    • • • • • • • • • • • • • • • • • • •
  • • • • • • • • • • • • • • • • • • • • •
  • • • • • • • • • • • • • • • • • • • • •
• • • • • • • • • • • • • • • • • • • • • • •
• • • • • • • • • • • • • • • • • • • • • • •
•                                           •
•                     •                     •
• •                 • • •                 • •
• • •             • • • • •             • • •
• • • • •       • • • • • • •       • • • • •
• • • • • • • • • • • • • • • • • • • • • • •
• • • • • • • • • • • • • • • • • • • • • • •
• • • • • • • • • • • • • • •     • • • • • •
• • • • • • • • •             • • • • • • • •
• • • • • • • • • • • • • • • • • • • • • • •
• • • • • • • • • • • • • • • • • • • • • • •
• • • • • • • • • • • • • • • • • • • • • • •
• • • • • • • • • • • • • • • • • • • • • • •
• • • • • • • • • • • • • • • • • • • • • • •
• • • • •       • • • • • • •       • • • • •
  • • •           • • • • •           • • •
```

> **Heads up: this is a fan project.**
> keerow-terminal is an unofficial, for-fun project made by a Kiro user for other Kiro users. It is **not** made by, affiliated with, endorsed by, or sponsored by Amazon, AWS or the Kiro team. It's free, and it will never be sold.
> Kiro is a trademark of Amazon.com, Inc. or its affiliates. If anyone at AWS would like something changed or taken down, open an issue and it'll be sorted quickly.

## What it is

A lightweight, standalone Windows terminal built with [Tauri](https://tauri.app). It opens straight into Kiro CLI, drawn in its own clean layout, and it's still a proper terminal for everything else.

Instead of wrapping Kiro's own terminal interface, keerow-terminal talks to Kiro CLI over the [Agent Client Protocol](https://agentclientprotocol.com) (`kiro-cli acp`) and draws every reply, tool call and approval itself. That's what lets it look and behave differently from the stock CLI.

## Features

### Kiro CLI
- **Opens on launch:** a new window starts in a Kiro tab, with the keerow ghost, the welcome text and Kiro's own welcome lines at the top.
- **Streaming replies:** answers stream in as clean formatted text, with code blocks, lists, headings and inline code.
- **Thinking:** Kiro's thinking shows as a dim, collapsible block that folds away once the answer starts.
- **Tool calls:** each one shows inline with a live status: pending ○, running ◌, done ✓, failed ✗.
- **Approvals:** when Kiro wants permission, you get a card with its options. Click one or press its number key. **Nothing is ever auto-approved.**
- **Turn stats:** credits and time show after each turn, and context usage shows in the status bar.
- **Tab titles:** the tab is named after Kiro's session title.
- **Drop to a shell:** `/quit`, or Ctrl+D on an empty input, turns the Kiro pane into a shell right where it is. If Kiro exits or can't start, you also land in a shell, with a note saying why.
- **Engines:** type `kiro-cli --v2` to switch to the previous Kiro experience, and `kiro-cli --v3` to switch back.

### Terminal
- **Shells:** your installed shells are picked up automatically: PowerShell 7, Windows PowerShell, Command Prompt, Git Bash and WSL.
- **Real terminal:** shells run over ConPTY, the same Windows console layer Windows Terminal uses, so colours, full-screen apps and resizing all work.
- **Tabs and splits:** split right or down, drag the divider to resize, and move between panes with the keyboard.
- **Familiar shortcuts:** copy, paste and the other shortcuts work like Windows Terminal.
- **Tidy prompt:** the default PowerShell prompt drops the `PS` prefix. A custom prompt from your profile is left alone.
- **Never vanishes:** `exit` closes a pane, but the last pane in the window stays open and offers a restart.

### Look
- Keerow Dark theme, in its own purple palette with Space Mono throughout.
- The keerow ghost is drawn as real text in dots, with sunglasses and a smirk cut out as negative space.
- A custom title bar, and scrollbars flush with the window edge.

## Shortcuts

| Action | Keys |
|---|---|
| New tab (default shell) | Ctrl+Shift+T |
| New tab from the picker (1 = Kiro CLI) | Ctrl+Shift+1…9 |
| Close pane | Ctrl+Shift+W |
| Next / previous tab | Ctrl+Tab / Ctrl+Shift+Tab |
| Go to tab *n* | Ctrl+Alt+1…9 |
| Split right / split down | Alt+Shift+= / Alt+Shift+- |
| Move between panes | Alt+Arrow keys |
| Copy | Ctrl+C with text selected, or Ctrl+Shift+C |
| Paste | Ctrl+V, Ctrl+Shift+V, or right-click |

In a Kiro pane:

| Action | Keys |
|---|---|
| Send | Enter |
| New line | Shift+Enter |
| Cancel the current turn | Esc, or Ctrl+C with nothing selected |
| Pick an approval option | 1…9 |
| Drop to a shell | `/quit`, or Ctrl+D on an empty input |

## Requirements

- Windows 10 or 11. WebView2 comes with Windows.
- [Kiro CLI](https://kiro.dev/cli/), installed and signed in with `kiro-cli login`. keerow-terminal never sees or stores your credentials. It runs your own `kiro-cli`, which handles sign-in itself.

## Build from source

You'll need:
- [Rust](https://rustup.rs) with the MSVC toolchain, plus the [Visual Studio C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)
- [Node.js](https://nodejs.org) 20 or newer

```powershell
npm install
npm run tauri dev     # run in dev mode
npm run tauri build   # build an installer into src-tauri/target/release/bundle
```

There aren't any published installers yet, so building from source is the way to try it for now.

## Customising

- **Theme:** colours, fonts, spacing, the welcome text and the ghost's size and position are all in [`src/themes/keerow-dark.json`](src/themes/keerow-dark.json). In dev mode, saving the file reloads the window. In welcome text, `**bold**` uses the light accent colour and `==text==` uses the yellow `callout` colour.
- **Ghost:** the art is [`src/themes/keerow-ghost.txt`](src/themes/keerow-ghost.txt), drawn with block characters (`█ ▀ ▄`). The app turns every half-block into a dot.
- **App icon:** generated from the same ghost art. To recolour it, run:
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts\make-icon.ps1 -Purple '#8B3290'
  ```

## Safety

- The app only ever starts your shells and `kiro-cli acp`. The window can't ask it to run anything else.
- Kiro's replies are fully escaped before they're shown, so a reply can't inject anything into the app.
- No telemetry, accounts or tracking.

## Coming next

- Kiro slash commands such as `/model` and `/agent`, with autocomplete
- Tool call details: inputs, outputs and file diffs
- Session list, with resume and rename
- A full code-editor input: multi-line editing, multiple cursors and prompt history
- Clickable links that open in your browser
- Opening Kiro by typing `kiro-cli` in a shell tab
- A settings screen, hot-reloading themes, and shareable theme packs
- Published Windows installers

## Credits

- [Space Mono](https://fonts.google.com/specimen/Space+Mono) by Colophon Foundry, used under the [SIL Open Font License](src/assets/fonts/SpaceMono/OFL.txt)
- Built with [Tauri](https://tauri.app), [xterm.js](https://xtermjs.org) and [portable-pty](https://github.com/wez/wezterm/tree/main/pty)

## Licence

[MIT](LICENSE). Do what you like with it.
