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

`senu` lands in `~/.local/bin`, so keep that on your `PATH`. Run `senu update` to update; the
CLI checks for new releases in the background once a day when you run it. Requires tmux on macOS or Linux, or Rex.

Add the lines from [`examples/tmux.conf`](examples/tmux.conf) to your tmux.conf, then reload tmux
(`tmux source-file <your tmux.conf>`); `senu watch once` shows what it sees.

In [Rex](https://www.superlogical.com/rex), add the lines from [`examples/rex.lua`](examples/rex.lua)
to your `init.lua` instead. Rex already shows agent status and plays its own sounds, so `senu watch`
isn't needed; `senu threads` adds a picker across sessions, and `senu vision` works as usual. Jumping
to a tab needs Remote Control on in Rex Settings > Server > Client Info.

Run `senu mcp install` to let your Claude and Codex agents search old threads, find running agents,
message each other, and launch new sessions in your tmux or Rex, then restart running sessions.

`launch_agent` usually returns a `message_id` for `wait_for_reply`; an embedded Codex launch, whose
thread isn't known when it opens, returns none. A child gets only its task, and its final message
when its turn ends is its result, delivered to the parent within seconds, or within about 30 seconds
once the parent has asked for nothing new for 10 minutes.
With `wait_ms`, `launch_agent` waits that long in all for the child to be ready and then for its
result, which it returns instead of delivering; after a timeout the result arrives as a message. A
launched child can leave out `to` to send its parent a progress note or a question; neither is its
result. A question sent with `send_message` is answered the same way: by the final message of the
turn it starts, or, if the peer quits before that turn ends, with a note that it left none. If you
interrupt a child or deny an approval, a prompt you send within 5 minutes steers the same turn and its answer is the result; otherwise the turn is reported as stopped
without a final message. Without `wait_ms`, `launch_agent` waits only for readiness, which means the session
can receive messages, not that its task is done. A child left waiting on you for an approval is
reported once, after any wait on it ends, and not at all once its result is in.
A retry with the same `request_id` finds its launch again, including after the MCP server restarts;
when that launch can't be checked, as when its profile is no longer allowed, it fails and opens nothing.

A child is held to what its caller may do. Unless the caller is unrestricted, a child's working
directory must be inside one the caller works in. A Claude launched by Claude starts in the caller's
permission mode. A Codex launched by Claude keeps its profile's defaults only when they are within
that mode; otherwise it is limited to read-only or workspace writes. A Claude launched by Codex
edits and asks you for the rest under a workspace sandbox, runs in auto mode when that sandbox
also has automatic review ("Approve for me"), asks you before every edit and command when the
caller's approval policy is untrusted, and can only plan under a read-only one. Across agents this is the nearest built-in setting, not identical confinement: Claude has no
sandbox, and a Claude profile's own allow rules still apply. This is Senu matching settings, not
isolation. It doesn't track Claude or Codex versions; a Codex policy Senu can't read fails before a
terminal opens, and a newer agent may still treat a setting differently. A launched Claude may use
`send_message` without asking, so unless its caller is unrestricted, a child can message only its
caller and the agents it launched itself. That holds for an embedded Codex before Senu knows its
thread too.

Codex launches use the profile's shared daemon and keep native terminal titles. When the daemon is
unavailable, a Codex launched by Claude runs its own server instead. Codex-to-Codex launches support
Codex's built-in read-only, workspace, and full-access policies and, below full access, require the
caller's working directory. A Codex child starts under its
caller's own settings, including the untrusted approval policy, and a thread Codex starts with more
access than the caller has is discarded. Custom restrictions and policies
Senu cannot preserve are rejected before a terminal opens. Messages to daemon sessions arrive as
tool output; embedded sessions keep Codex's native queue. An uncertain delivery includes its
message ID so you can wait for a reply without resending.

Configuration lives at `~/.config/senu/config.toml`; see [`examples/config.toml`](examples/config.toml).
Run `senu config` to see its path and effective settings, or `senu config --defaults` to print the default options as TOML.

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
This replaces `--scope-only`; `--profile` replaces `--scope` and positional profiles
in `vision refresh` and `vision today`.
