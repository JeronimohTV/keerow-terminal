# keerow-terminal

```
                  ██████████████
            ██████████████████████████
        ██████████████████████████████████
      ██████████████████████████████████████
    ██████████████████████████████████████████
    ██████████████████████████████████████████
  ██████████████████████████████████████████████
  ██████████████████████████████████████████████
  ██                                          ██
  ██                    ██                    ██
  ████                ██████                ████
  ██████            ██████████            ██████
  ██████████      ██████████████      ██████████
  ██████████████████████████████████████████████
  ██████████████████████████████████████████████
  ██████████████████████████████    ████████████
  ██████████████████            ████████████████
  ██████████████████████████████████████████████
  ██████████████████████████████████████████████
  ██████████████████████████████████████████████
  ██████████████████████████████████████████████
  ██████████████████████████████████████████████
  ██████████      ██████████████      ██████████
    ██████          ██████████          ██████
```

A lightweight, fully themeable terminal for [Kiro CLI](https://kiro.dev/cli/), made for fun.

> **Heads up: this is a fan project.**
> keerow-terminal is an unofficial, for-fun project made by a Kiro user for other Kiro users. It is **not** made by, affiliated with, endorsed by, or sponsored by Amazon, AWS or the Kiro team. It's free, and it will never be sold.
> Kiro is a trademark of Amazon.com, Inc. or its affiliates. If anyone at AWS would like something changed or taken down, open an issue and it'll be sorted quickly.

## What it is

A standalone Windows terminal app, built with [Tauri](https://tauri.app), that:

- runs your normal shells (PowerShell, cmd, Git Bash, WSL)
- runs Kiro CLI in its own view, where you choose where tool calls go, how thinking is shown, where the ghost sits and what the welcome message says
- lets you restyle everything, including fonts, colours and layout, from one theme file you can share with friends

The full plan is in [SPEC.md](SPEC.md).

## Status

Early days. **M0**: the app opens a themed window. That's it so far.

## Requirements

- Windows 10 or 11 (WebView2 is built in)
- [Kiro CLI](https://kiro.dev/cli/), installed and signed in (`kiro-cli login`). keerow-terminal never touches your credentials.

## Build from source

You'll need [Rust](https://rustup.rs) and [Node.js](https://nodejs.org) 20+.

```powershell
npm install
npm run tauri dev     # run in dev mode
npm run tauri build   # build the installer into src-tauri/target/release/bundle
```

## Licence

[MIT](LICENSE). Do what you like with it.
