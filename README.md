<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" width="128" height="128" alt="The keerow ghost: a purple pixel ghost in black sunglasses">
</p>

<h1 align="center">keerow-terminal</h1>

<p align="center">A tidier, smarter terminal that makes <a href="https://kiro.dev/cli/">Kiro CLI</a> feel awesome and clean.</p>

<p align="center"><a href="https://github.com/JeronimohTV/keerow-terminal/releases/latest"><strong>Download</strong></a> · <a href="#install-on-windows">Windows</a> · <a href="#install-on-linux">Linux</a> · <a href="https://github.com/JeronimohTV/keerow-terminal/issues/new/choose">Report a bug or idea</a></p>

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
> keerow-terminal is an unofficial, custom, tidy terminal made by a Kiro user for other Kiro users. It is **not** made by, affiliated with, endorsed by, or sponsored by Amazon, AWS or the Kiro team. It's free, and it will never be sold.
> Kiro is a trademark of Amazon.com, Inc. or its affiliates. If anyone at AWS would like something changed or taken down, open an issue and it'll be sorted quickly.

## Screenshots

![keerow-terminal with a Kiro tab open next to PowerShell, Command Prompt and Git Bash tabs: the info panel on the left, the conversation in the middle, the activity panel on the right and the prompt along the bottom](docs/screenshots/keerow-terminal.png)

**Approvals.** Kiro asks before it edits a file. The card shows the change as a coloured diff, with numbered options.

![An approval card showing a coloured diff of a Python file, with the options Yes this time, Always allow in this folder and No](docs/screenshots/keerow-terminal-card.png)

**Slash commands.** Type `/` for a menu of Kiro's commands, your agents and your prompts.

![The slash command menu open above the prompt, listing /help, /model, /effort, /agent, /plan, /spec, /autopilot, /permissions, /cd and /clear](docs/screenshots/keerow-terminal-command-list.png)

**Splits.** A Kiro pane and two shell panes in one window, split right and down.

![A Kiro pane with a shell pane split to the right and another split below](docs/screenshots/keerow-terminal-splits.png)

## What it is

A lightweight, standalone terminal for Windows and Linux, built with [Tauri](https://tauri.app). It opens straight into Kiro CLI, drawn in its own clean layout, and it's still a proper terminal for everything else.

Instead of wrapping Kiro's own terminal interface, keerow-terminal talks to Kiro CLI over the [Agent Client Protocol](https://agentclientprotocol.com) (`kiro-cli acp`) and draws every reply, tool call and approval itself. That's what lets it look and behave differently from the stock CLI.

## Features

### Kiro CLI
- **Opens on launch:** a new window starts in a Kiro tab, with the keerow ghost, the welcome text and Kiro's own welcome lines at the top.
- **Streaming replies:** answers stream in as clean formatted text, with code blocks, lists, headings and inline code.
- **Thinking:** Kiro's thinking shows as a dim, collapsible block that folds away once the answer starts.
- **Activity panel:** Kiro's reasoning and tool calls sit in a panel on the right, beside the conversation, so the conversation stays clean. Each shows as a collapsed `Thinking >` or `Tool name >` entry with a live status for tools (pending ○, running ◌, done ✓, failed ✗). Click one to expand it: reasoning shows the full text, and a tool shows its input, the files it touched, the change as a diff and what it returned. Each turn ends with its credits and time, then a thin divider before the next turn. The bottom of the panel shows the session's credit total and, under a divider, your plan's usage (for example `1,881.65 / 5,000 credits`), refreshed after every turn. Themes can move the panel to the left or hide it (`layout.activity`), which puts the entries back inline.
- **Links:** web links in Kiro's replies open in your browser with a click. In shell tabs, Ctrl+click a link, as in Windows Terminal. Only `http` and `https` links open.
- **Approvals:** when Kiro asks for permission, you get a card with its options. Click one or press its number key. keerow-terminal never answers for you. Each card shows what the tool will actually do: the shell command, the files it touches, and the change as a coloured diff. Whether Kiro asks at all depends on your Kiro settings: with **Autopilot** on, or the **Approve for me** policy, Kiro runs some tools without asking. The policy is always shown above the input, and you can change it with `/autopilot` and `/permissions`.
- **Info panel:** the left panel shows the time and date, today's weather where you are, and the folder Kiro works in with its subfolders. Click a subfolder (or `../`) to work there, or **Browse…** to pick any folder. If you're mid-conversation, it asks first, because changing folder starts a new conversation. Under the folders it lists the files Kiro changed this session, newest first, with the lines added and removed (click one to open the tool call that changed it). Below that are the MCP servers Kiro has loaded, with a status dot and tool count, and any skills it can use. Each list only shows when there's something in it. Themes can move or hide it, or turn the weather off (`layout.info`).
- **Working folder:** you can also type `/cd` to pick another folder. `/cd F:\Code\my-project` and relative paths like `/cd ..` work too. In a shell tab (PowerShell, Command Prompt and Git Bash on Windows; bash, zsh and fish on Linux), typing `kiro-cli` turns that tab into Kiro, working in the tab's current folder. `/quit` takes you back to a shell in the same folder. `kiro-cli --classic` still runs Kiro's own interface in the shell.
- **Session HUD:** the model, effort, allow policy and context used are always visible above the input. Click any of them to change it.
- **Slash commands:** type `/` for a menu with your custom agents, steering docs and prompts, plus Kiro CLI's built-ins: `/model`, `/effort`, `/agent`, `/plan`, `/spec`, `/autopilot`, `/permissions`, `/cd`, `/clear`, `/chat`, `/sessions`, `/compact`, `/context`, `/recap`, `/copy`, `/history clear`, `/title`, `/tools`, `/mcp`, `/help` and `/quit`. The few that need Kiro's own interface (like `/fullscreen` or `/checkpoint`) are marked in the menu. Run `kiro-cli chat` in a shell tab to use them.
- **Prompt box:** Enter sends and Shift+Enter adds a line. Up on the first line and Down on the last line step through your earlier prompts, which are kept between sessions. Brackets and quotes close themselves and wrap a selection, and Tab and Shift+Tab indent.
- **Turn stats:** credits and time show after each turn, and context usage shows in the status bar.
- **Tab titles:** the tab is named after Kiro's session title.
- **Drop to a shell:** `/quit`, or Ctrl+D on an empty input, turns the Kiro pane into a shell right where it is. If Kiro exits or can't start, you also land in a shell, with a note saying why.
- **Engines:** type `kiro-cli --v2` to switch to the previous Kiro experience, and `kiro-cli --v3` to switch back.

### Terminal
- **Shells:** your installed shells are picked up automatically. On Windows: PowerShell 7, Windows PowerShell, Command Prompt, Git Bash and WSL. On Linux: your `$SHELL` first, then bash, zsh, fish and PowerShell (`pwsh`) if installed.
- **Real terminal:** shells run over a real pseudo-terminal (ConPTY on Windows, a Unix pty on Linux), so colours, full-screen apps and resizing all work.
- **Tabs and splits:** split right or down, drag the divider to resize, and move between panes with the keyboard.
- **Familiar shortcuts:** copy, paste and the other shortcuts work like Windows Terminal, on both platforms.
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
| Go to tab *n* | Ctrl+Alt+1…9, and Alt+1…9 on Linux |
| Split right / split down | Alt+Shift+= / Alt+Shift+- |
| Move between panes | Alt+Arrow keys |
| Copy | Ctrl+C with text selected, or Ctrl+Shift+C |
| Paste | Ctrl+V or Ctrl+Shift+V |
| Right-click | Copy the selection, or paste if nothing is selected |

On Windows, Ctrl+Alt is also AltGr. On keyboard layouts where AltGr plus a digit types a character (German, Polish, Czech, French AZERTY and others), Ctrl+Alt+that digit types the character instead of switching tabs. Use Ctrl+Tab there.

On Linux, many desktops keep Ctrl+Alt+digit for switching workspaces, so it may never reach the app (on GNOME it doesn't). Use Alt+1…9 instead. If you have more than one keyboard layout, Alt+Shift (the split shortcuts) may also switch layouts on your desktop.

In a Kiro pane:

| Action | Keys |
|---|---|
| Send | Enter |
| New line | Shift+Enter |
| Cancel the current turn | Esc, or Ctrl+C with nothing selected |
| Pick an approval option | The number key (1…9), or the arrow keys then Enter |
| Drop to a shell | `/quit`, or Ctrl+D on an empty input |

## Requirements

- **Windows:** Windows 10 or 11. WebView2 comes with Windows.
- **Linux:** a recent distro with GTK 3 and WebKitGTK 4.1 (`libwebkit2gtk-4.1-0` and `libgtk-3-0` on Debian and Ubuntu). `xdg-utils` is used to open links, files and folders. It has been tried on Zorin OS 18 (Ubuntu 24.04 base) with GNOME, on both Wayland and X11. Other desktops and other distros haven't been tried yet.
- [Kiro CLI](https://kiro.dev/cli/), installed and signed in with `kiro-cli login`. keerow-terminal never sees or stores your credentials. It runs your own `kiro-cli`, which handles sign-in itself.

## Install on Windows

Download `keerow-terminal_<version>_x64-setup.exe` from the [latest release](https://github.com/JeronimohTV/keerow-terminal/releases/latest) and run it. It installs for your user only and needs no admin rights.

**The installer isn't code-signed.** Windows SmartScreen may show "Windows protected your PC". Click **More info**, then **Run anyway**. Code signing costs money, and this is a free hobby project.

## Install on Linux

Download the package for your system from the [latest release](https://github.com/JeronimohTV/keerow-terminal/releases/latest), or build it yourself (see below). `npm run tauri build` makes three:

- **`.deb`** (about 2.5 MB), in `src-tauri/target/release/bundle/deb/`. Install it with `sudo apt install ./keerow-terminal_<version>_amd64.deb`. Remove it with `sudo apt remove keerow-terminal`.
- **`.rpm`** (about 2.5 MB), in `src-tauri/target/release/bundle/rpm/`. Install it with `sudo dnf install ./keerow-terminal-<version>-1.x86_64.rpm`. It depends on `webkit2gtk4.1` and `gtk3`, the Fedora package names. **Untested:** it has been built and its contents checked, but not installed on Fedora or any other rpm-based distro. It is built on Ubuntu 24.04, so it needs glibc 2.39 or newer (Fedora 40 or later). On openSUSE the dependency names differ and it may not install.
- **AppImage** (about 77 MB, because it carries its own copy of the web view libraries), in `src-tauri/target/release/bundle/appimage/`. Make it executable and run it. The first time it runs, it adds a menu entry and its icon under `~/.local/share`. If you move or delete the AppImage, the entry points at the old path until the next launch.

If you start the app from the menu, it has a bare `PATH`. When it can't find `kiro-cli`, it asks your login shell for its `PATH` once and uses that.

On Linux, typing `kiro-cli` in a shell tab is handled by a shell function that bash, zsh and fish load at startup. Unlike on Windows, the open-Kiro secret never sits in the environment of programs you start. In fish, your own `config.fish` runs first and could see it.

## Build from source

### Windows

You'll need:
- [Rust](https://rustup.rs) with the MSVC toolchain, plus the [Visual Studio C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)
- [Node.js](https://nodejs.org) 20 or newer

```powershell
npm install
npm run tauri dev     # run in dev mode
npm run tauri build   # build the NSIS installer (about 1.75 MB) into src-tauri/target/release/bundle/nsis
```

### Linux

You'll need:
- The system packages Tauri 2 needs. On Debian and Ubuntu: `build-essential curl wget file libssl-dev libxdo-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev`. For other distros, see the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/#linux).
- [Rust](https://rustup.rs) (a recent stable toolchain)
- [Node.js](https://nodejs.org) 20 or newer

```bash
npm install
npm run tauri dev     # run in dev mode
npm run tauri build   # build the .deb, .rpm and AppImage (about 3 minutes; downloads linuxdeploy from GitHub)
```

Prebuilt installers are on the [Releases page](https://github.com/JeronimohTV/keerow-terminal/releases). Build from source if you want to change something.

## Customising

- **Theme:** colours, fonts, spacing, the welcome text and the ghost's size and position are all in [`src/themes/keerow-dark.json`](src/themes/keerow-dark.json). In dev mode, saving the file reloads the window. In welcome text, `**bold**` uses the light accent colour and `==text==` uses the yellow `callout` colour.
- **Ghost:** the art is [`src/themes/keerow-ghost.txt`](src/themes/keerow-ghost.txt), drawn with block characters (`█ ▀ ▄`). The app turns every half-block into a dot.
- **App icon:** generated from the same ghost art. To recolour it on Windows, run:
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts\make-icon.ps1 -Purple '#8B3290'
  ```

## Safety

- The app only ever starts your shells and `kiro-cli acp`. The window can't ask it to run anything else.
- Kiro's replies are fully escaped before they're shown, so a reply can't inject anything into the app.
- No telemetry, accounts or tracking. The weather widget is the only thing that calls out: it looks up a rough location from your IP address ([geojs.io](https://www.geojs.io)) and the forecast from [Open-Meteo](https://open-meteo.com), every 30 minutes. Set `layout.info.weather` to `false` to switch it off. Your prompt history is stored only on this PC, in the app's own storage.
- **Known limitation (Windows only):** typing `kiro-cli` in a Command Prompt tab opens a Kiro pane through a private message that carries a per-tab secret. In PowerShell and Git Bash tabs that secret is kept out of the environment. Command Prompt has no way to hide a variable from the programs it starts, so there the secret stays in the tab's environment and programs you start there can read it. It still stops text that a file, an ssh session or a build log prints from faking the request. A program you run in the tab could fake it, and the most that does is open a Kiro pane in a folder of its choosing. This is a known and accepted limitation.

## Coming next

- A clickable session list you can always see (resuming and renaming already work through `/sessions`)
- A full code-editor input (CodeMirror): multiple cursors, find and replace, and syntax highlighting for pasted code
- Git status in the info panel (branch, changed files, ahead or behind), shown only when you're working in a code project
- A handover doc link in the prompt area: one click writes up where the session is (what was done, what's next, open questions) so you or another session can pick it up later
- A settings screen, hot-reloading themes, and shareable theme packs
- Testing the `.rpm` on Fedora

## Contributing

Bug reports and ideas are welcome as [issues](https://github.com/JeronimohTV/keerow-terminal/issues/new/choose). Pull requests aren't open yet. See [CONTRIBUTING.md](CONTRIBUTING.md) for what's welcome and what will be turned down, and [SECURITY.md](SECURITY.md) to report a vulnerability privately.

## Credits

- [Space Mono](https://fonts.google.com/specimen/Space+Mono) by Colophon Foundry, used under the [SIL Open Font License](src/assets/fonts/SpaceMono/OFL.txt)
- Built with [Tauri](https://tauri.app), [xterm.js](https://xtermjs.org) and [portable-pty](https://github.com/wez/wezterm/tree/main/pty)

## Licence

[MIT](LICENSE). Do what you like with it.

## Download

**[Get the latest release](https://github.com/JeronimohTV/keerow-terminal/releases/latest)** for the Windows installer, `.deb`, `.rpm` or AppImage. [All releases](https://github.com/JeronimohTV/keerow-terminal/releases) · [Report a bug or idea](https://github.com/JeronimohTV/keerow-terminal/issues/new/choose)
