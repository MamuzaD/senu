# senu

### AI agent dashboard for the terminal

<img width="1280" height="580" alt="senu-keep-watch-no-top-band" src="https://github.com/user-attachments/assets/64b599a8-1b6f-4a70-8333-700c93e8a144" />

## Built With

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=fff)
![Bun](https://img.shields.io/badge/Bun-000?style=for-the-badge&logo=bun&logoColor=fff)
![React](https://img.shields.io/badge/React-20232A?style=for-the-badge&logo=react&logoColor=61DAFB)
![OpenTUI](https://img.shields.io/badge/OpenTUI-000?style=for-the-badge)

## Features

- Monitor Claude Code, Codex, and OpenCode panes across tmux and Rex sessions
- See whether agents are working, blocked, idle, or finished
- Get an alert when a background agent finishes or needs input
- Browse Claude Code, Codex, and OpenCode threads, then jump to a live pane or resume a saved session
- Search saved Claude and Codex threads and messages, including compressed Codex history
- Print a saved thread within a character budget to hand its context to another agent
- Connect agents through a stdio MCP server, send cross-provider messages, and launch new sessions
- Check Claude and Codex usage limits and today's cost
- Inspect agent detection rules and refresh [herdr](https://github.com/herdrdev/herdr)'s detection manifests

## Installation

```sh
curl -fsSL https://raw.githubusercontent.com/MamuzaD/senu/main/install.sh | sh
```

`senu` lands in `~/.local/bin`, so keep that on your `PATH`. Run `senu update` to update; senu also
checks for new releases in the background once a day. Requires tmux on macOS or Linux, or Rex.

Add the lines from [`examples/tmux.conf`](examples/tmux.conf) to your tmux.conf, then reload tmux
(`tmux source-file <your tmux.conf>`); `senu watch once` shows what it sees.

In [Rex](https://www.superlogical.com/rex), add the lines from [`examples/rex.lua`](examples/rex.lua)
to your `init.lua` instead, and turn on Remote Control in Rex Settings > Server > Client Info.

Run `senu mcp install` to let your agents find, message, and launch each other, then restart running
sessions. A launched agent gets its caller's permissions at most; that's matched settings, not isolation.

Configuration lives at `~/.config/senu/config.toml`; see [`examples/config.toml`](examples/config.toml).

<details>
<summary>Other ways to install</summary>

### Build from Source

```sh
git clone https://github.com/MamuzaD/senu.git
cd senu
bun install
bun run build
./dist/senu --help
```

Run `bun test` and `bun run typecheck` to check changes, or `bun run dev` to run from source.

### Install from releases

[Grab a build for your machine here](https://github.com/MamuzaD/senu/releases). On macOS, a
browser download needs `xattr -d com.apple.quarantine senu && chmod +x senu` first.

</details>

### Selecting profiles

Use repeatable `--profile <name|key>` with `search`, `read`, `threads`, and `vision`.
A name such as `work` selects all profiles with that name; a key such as `codex-work`
selects one. Exact keys take precedence over matching names. Repeated values select their union. Search and read still enforce
`[privacy] restricted`, so selection can only narrow access.

Use `senu search --list-profiles` to list the searchable profiles allowed for the caller.
