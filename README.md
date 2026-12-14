<div align="center">

<img width="1280" height="580" alt="senu: keep watch." src="https://github.com/user-attachments/assets/64b599a8-1b6f-4a70-8333-700c93e8a144" />

[![Version](https://img.shields.io/github/v/release/MamuzaD/senu?logo=github)](https://github.com/MamuzaD/senu/releases)
[![Downloads](https://img.shields.io/github/downloads/MamuzaD/senu/total?logo=github)](https://github.com/MamuzaD/senu/releases)
[![Build](https://img.shields.io/github/actions/workflow/status/MamuzaD/senu/release.yml?label=build&logo=github)](https://github.com/MamuzaD/senu/actions/workflows/release.yml)
[![License](https://img.shields.io/github/license/MamuzaD/senu)](LICENSE)

Watches coding agents in your existing terminal. No wrapper, proxy, or account.

[Features](#features) · [Installation](#installation) · [Setup](#setup) · [Usage](#usage)

</div>

## Features

- Tmux status bar state for Claude Code, Codex, OpenCode, and Antigravity panes, plus chimes when a background agent finishes or needs input
- Thread picker in `senu threads` to jump to live tmux or Rex panes and resume saved sessions
- Text search over saved threads and messages, including compressed Codex history
- Thread handoff with `senu read`, packing whole turns into a character budget
- MCP server in `senu mcp` so Claude and Codex can search past threads, message each other, and launch new sessions
- Usage limits, burn pace, and spend charts for today, 7 days, and 30 days in `senu vision`
- Tmux pane state debugger in `senu scout`, backed by [herdr](https://github.com/herdrdev/herdr)'s detection manifests

<details>
<summary>Supported agents</summary>

| Agent       | Watch & alerts | Threads & resume | Search & read | Usage & cost | MCP & messaging |
| ----------- | :------------: | :--------------: | :-----------: | :----------: | :-------------: |
| Claude Code |       ✓        |        ✓         |       ✓       |      ✓       |        ✓        |
| Codex       |       ✓        |        ✓         |       ✓       |      ✓       |        ✓        |
| Antigravity |       ✓        |        ✓         |       ✓       |      ✓       |                 |
| OpenCode    |       ✓        |        ✓         |               |              |                 |

</details>

## Installation

```sh
curl -fsSL https://raw.githubusercontent.com/MamuzaD/senu/main/install.sh | sh
```

Downloads a SHA256-verified binary to `~/.local/bin/senu` without touching your shell or tmux config, so keep `~/.local/bin` on your `PATH`. Needs [tmux](https://github.com/tmux/tmux) on macOS or Linux, or [Rex](https://www.superlogical.com/rex). Run `senu update` to update. `senu` also checks for new releases once a day.

You can run `senu threads` or `senu vision` right away without editing any config. `senu` finds each agent's default folder on its own.

<details>
<summary>Other ways to install & uninstall</summary>

### Build from source

```sh
git clone https://github.com/MamuzaD/senu.git
cd senu
bun install
bun run build
./dist/senu --help
```

`bun test` and `bun run typecheck` to check changes, `bun run dev` to run from source.

### Install from releases

[Grab a build for your machine here](https://github.com/MamuzaD/senu/releases). On macOS, a browser download needs `xattr -d com.apple.quarantine senu && chmod +x senu` first.

### Uninstall

Run `senu mcp uninstall` if you ran `senu mcp install`, then delete `~/.local/bin/senu`, `~/.config/senu`, `~/.cache/senu`, and `~/.local/state/senu`, and remove the snippet from your tmux or Rex config.

</details>

## Setup

- **tmux:** Add [`examples/tmux.conf`](examples/tmux.conf) to your `tmux.conf`, reload, and run `senu watch once` to verify it sees your panes. With a custom status bar, add `#{E:@senu_status}` to your window format instead.
- **Rex:** Add [`examples/rex.lua`](examples/rex.lua) to `init.lua`, bind `senu_threads` and `senu_vision` with `rex.bind`, and enable Remote Control in Settings > Server > Client Info. Status-bar watching, chimes, and `senu scout` are tmux-only. On Windows, run senu inside WSL in a Rex WSL tab: it drives the Windows `rex.exe` and starts the agents it launches in the same distro, and the popups run it through `wsl.exe`.
- **Config:** Optional, at `~/.config/senu/config.toml`. See [`examples/config.toml`](examples/config.toml) or run `senu config --defaults` for `[[profiles]]` and `[privacy] restricted`.
- **MCP:** Run `senu mcp install` and restart sessions to register `senu` with your Claude and Codex profiles. Set `[privacy] restricted` first if you mix work and personal profiles. Launched agents inherit the caller's permissions and run unsandboxed. Run `senu mcp uninstall` to remove it.

## Usage

```sh
# browse threads or jump to a running agent
senu threads
senu threads --live
senu threads resume <session>

# search saved threads or dump one for handoff
senu search "auth bug"
senu search --list-profiles
senu read <session>

# usage limits and today's cost
senu vision
senu vision today

# message another running Claude or Codex session (from inside an agent session)
senu send <profile:session> "check the failing test"

# debug pane detection, test chimes, or toggle chimes
senu watch once
senu watch test
senu scout
senu scout explain %8
senu sound toggle
```

Pass repeatable `--profile <name|key>` to `search`, `read`, `threads`, or `vision`. A name like `work` matches every profile named `work`, while a key like `codex-work` picks one. For agent callers, `[privacy] restricted` still applies to `search` and `read`, while your own shell sees all profiles.

<details>
<summary>Keybindings</summary>

- **tmux** (from `examples/tmux.conf`): `prefix a` live agent picker, `prefix u` usage popup
- **Rex** (from `examples/rex.lua`): bind `senu_threads` and `senu_vision` with `rex.bind`
- **`senu threads`:** `j`/`k` move, `/` search, `Enter` jump or resume, `tab` toggle live/all, `p` preview, `m` pin, `x` kill pane, `y`/`Y` copy session ID or path, `r` refresh, `q` quit
- **`senu vision`:** `c` or `tab` switch between limits and cost, `h`/`l` switch range, `j`/`k` select a profile in limits view or switch breakdown in cost view, `m` toggle cost/tokens in cost view, `r` refresh, `q` quit

</details>

<details>
<summary>Troubleshooting</summary>

- **Pane state looks wrong:** run `senu scout explain %<pane>` to see which detection rules matched, and `senu scout manifest refresh` to pull updated manifests.
- **tmux doesn't find `senu`:** tmux `run-shell` may not include `~/.local/bin` on `PATH`; `examples/tmux.conf` uses the full path `~/.local/bin/senu`. If you set `SENU_INSTALL_DIR`, update those paths in your `tmux.conf`.
- **macOS Ghostty tab switching:** jumping to a session open in another Ghostty tab prompts once for Automation permission. Set `raise_ghostty_tab = false` under `[threads]` in `config.toml` to turn it off.

</details>

## Built with

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=fff)
![Bun](https://img.shields.io/badge/Bun-000?style=for-the-badge&logo=bun&logoColor=fff)
![React](https://img.shields.io/badge/React-20232A?style=for-the-badge&logo=react&logoColor=61DAFB)
![OpenTUI](https://img.shields.io/badge/OpenTUI-000?style=for-the-badge&logo=opentui&logoColor=fff)

## License

[MIT](LICENSE)
