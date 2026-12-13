<p align="center">
  <img src="packages/website/public/logo.png" alt="Runweave logo" width="64" height="64" />
</p>

<h1 align="center">Runweave</h1>

<p align="center"><strong>Run coding agents on your own machines. Pick up the same terminal on your iPhone.</strong></p>

<p align="center">
  A self-hosted workspace for Codex, Claude Code, and OpenCode.<br />
  Delegate tasks, review changes, and trace the work across terminals.
</p>

<p align="center">
  <a href="https://runweave.jackshen310.cn/">Website</a> ·
  <a href="https://runweave.jackshen310.cn/start/">Quick start</a> ·
  <a href="#see-it-in-action">Workflow</a> ·
  <a href="#under-the-hood">Architecture</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-MIT-22c55e" alt="License: MIT" /></a>
  <a href="https://www.npmjs.com/package/@runweave/cli"><img src="https://img.shields.io/npm/v/@runweave/cli?label=rw%20CLI" alt="Runweave CLI on npm" /></a>
  <a href="https://nodejs.org/en/download"><img src="https://img.shields.io/badge/Node.js-22.x-339933?logo=nodedotjs&logoColor=white" alt="Requires Node.js 22.x" /></a>
</p>

![Runweave shows a website preview beside a coding terminal on desktop and the same task on an iPhone](packages/website/src/assets/hero-website.png)

<p align="center"><sub>Illustration · A developer asks for a copy button from their iPhone while the site builds on a Mac.</sub></p>

## Why Runweave?

One terminal runs your coding agent. Another runs the dev server. A third holds
the reviewer's findings. Runweave groups them by project so you can follow a
change from the first prompt to the checks that verified it, even when you
switch devices.

## See it in action

Suppose you're building the quick start page in the illustration. On your way
out, you notice that the install command is awkward to select on a phone.

> Simplify the mobile instructions and add a copy button. I want to paste the
> command straight into a terminal.

1. **Continue from your phone.** Open the running Codex terminal on your iPhone and send that request. Codex keeps working in the same directory on your Mac.
2. **Preview the page.** Back at your desk, open the built-in browser beside the terminal. The build passed and the button says “Copied”. What actually landed on the clipboard?
3. **Get an independent review.** Start a code review from the terminal menu. A second agent checks a snapshot of the changes. Suppose it finds that the button copies `$ npm install` instead of `npm install`. The report must include evidence showing how to reproduce the extra `$`.
4. **Verify the fix.** Send the finding back to the original agent. After the fix, paste the copied text into an editor and review the updated changes.

To see the subtasks, reviews, and verification commands together, sign in to
`rw` and set `TERMINAL_ID` to the original terminal's ID. Then read its
[trace summary](docs/cli/terminal-cli.md#跨终端轨迹).

```bash
rw trajectory digest --terminal "$TERMINAL_ID" --json
```

## Key features

| Capability                                                                                 | What you can do                                                                                                                 |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| [Local-first workspace](docs/architecture/network-topology.md)                             | Group terminals by project. Switch between Mac, Windows, and Linux hosts, each with its own files and tools.                    |
| [Multi-agent collaboration](docs/cli/terminal-task-control.md)                             | Delegate work to separate terminals, collect results, and send follow-ups to the agent that did the work.                       |
| [Independent review](docs/cli/terminal-task-control.md#原生-cli-与终端页面独立代码-review) | Ask a separate agent to review a change. Inspect reproduction evidence for each finding and see which checks are still missing. |
| [Execution traces](docs/cli/terminal-cli.md#跨终端轨迹)                                    | Follow a task across terminals. Find its subtasks, reviews, verification commands, and recent failures.                         |
| [Evaluations](docs/cli/eval-cli.md)                                                        | Replay cases and compare runs to catch regressions in delegation, handoffs, and review.                                         |
| [Native iOS app](packages/app-ios/README.md)                                               | Read live output, send input, and open review reports from your iPhone.                                                         |

You can run any installed CLI in a terminal. Delegation and review require a
[supported agent and runtime](docs/cli/terminal-task-control.md). See also
[Windows support](docs/cli/server-cli.md#windows-轻量模式).

<details>
<summary><strong>Watch the terminal management demo</strong></summary>

![Runweave terminal management demo](docs/assets/readme/runweave-terminal-management.gif)

</details>

## Quick start

Install on the computer or server where you want your agents to run. **No source
checkout required.**

Install **[Node.js 22.x](https://nodejs.org/en/download)** first. The server targets
Apple Silicon Macs, Linux with glibc (x64 or arm64), and Windows x64. See
[Choose your setup](#choose-your-setup) for desktop availability.

### 1. Install

```bash
npm install -g @runweave/cli@latest @runweave/server@latest
```

### 2. Initialize and start

```bash
rw server init &&
rw server doctor --json &&
rw server start
```

Set up your account during initialization and save the generated password shown
in the terminal. Resolve any diagnostics before starting. Keep the startup
terminal open. `server start` runs in the foreground. If you already have a
running instance, use it directly.

<details>
<summary><strong>Windows PowerShell commands</strong></summary>

Use the `.cmd` entry points in PowerShell.

```powershell
npm.cmd install -g @runweave/cli@latest @runweave/server@latest
rw.cmd server init
if ($LASTEXITCODE -eq 0) {
  rw.cmd server doctor --json
  if ($LASTEXITCODE -eq 0) { rw.cmd server start }
}
```

See [Windows setup and limits](docs/cli/server-cli.md#windows-轻量模式).

</details>

### 3. Run your first task

Open **<http://127.0.0.1:5001/>**, sign in, select your project directory, and
create a terminal. Start an agent you have already installed and authenticated.

```bash
codex
# or: claude, opencode, or your project command
```

Runweave uses your existing agent CLIs. Install and sign in to those separately.
In another terminal, use `rw server status --json` to check the service
(`rw.cmd` on Windows).

**Next** · [Connect your iPhone](packages/app-ios/README.md) ·
[Configure remote access](docs/architecture/network-topology.md) ·
[Server operations and troubleshooting](docs/cli/server-cli.md)

Phone access requires the iOS app and a protected, reachable backend address.
On your phone, `127.0.0.1` points to the phone itself. Use the host’s reachable address.

<details>
<summary><strong>Ask an AI agent to set up Runweave</strong></summary>

Give this prompt to an agent that can run commands on your target machine.

```text
Help me install and start using Runweave on this machine.
Read https://runweave.jackshen310.cn/agent-guide.txt first.
Check existing installations and services and reuse my configuration and data.
Install missing components, check diagnostics, and help me start the local Web
workspace and create my first project and terminal. I will enter credentials
locally. Do not put passwords in chat or scripts. Verify Agent CLI login and
phone connectivity separately.
```

**Resources for agents working in this repository**

- **Install and first use** · [Plain-text Agent guide](https://runweave.jackshen310.cn/agent-guide.txt) · [llms.txt](https://runweave.jackshen310.cn/llms.txt).
- **Control a workspace** · [Terminal CLI](docs/cli/terminal-cli.md) · [Task delegation and verification](docs/cli/terminal-task-control.md).
- **Change the code** · Read [AGENTS.md](AGENTS.md), then the nearest package instructions. Use the [architecture map](docs/architecture/README.md) to find the relevant runtime.

</details>

<details>
<summary><strong>Sign in and drive a terminal with <code>rw</code></strong></summary>

After the service is running, log in with the account you initialized.

```bash
rw auth login --base-url http://127.0.0.1:5001 --username YOUR_USERNAME
rw project ensure --name my-project --path "$PWD" --json
```

Use the returned `projectId` as `PROJECT_ID`, then use the next command's
`terminalSessionId` as `TERMINAL_ID`.

```bash
rw terminal create --project-id "$PROJECT_ID" --cwd "$PWD" --json
rw terminal send "$TERMINAL_ID" --text "codex" --mode line --json
rw terminal snapshot "$TERMINAL_ID" --tail 120 --plain
rw terminal handoff "$TERMINAL_ID" --tail 120 --json
```

A successful `send` means input was accepted. Read the output and verify the
result to determine whether the task succeeded.

</details>

## Under the hood

Desktop, web, and native iOS clients connect to the host that owns the terminal.
HTTP handles project and session management. WebSockets carry live terminal
input, output, and events.

```text
Desktop (Electron)     Web     iPhone (SwiftUI)
        └───────────────┼──────────────┘
                        │ HTTP / WebSocket
                Runweave Backend
                        │
                Terminal session
                        │
              Coding agent or shell
```

[Architecture map](docs/architecture/README.md) · [Network topology](docs/architecture/network-topology.md) · [Native iOS client](packages/app-ios/docs/architecture.md)

### What happens when a client disconnects?

In tmux mode, the host's tmux server keeps the process running when a client
disconnects. On reconnect, the client sends its last output position. The server
can replay missing output or send a fresh screen snapshot before resuming live
updates. Reconnecting requires a reachable host and a live session.

[Output recovery](backend/src/ws/terminal-output-recovery.ts) · [tmux and direct PTY](docs/architecture/terminal-tmux-recovery.md) · [Windows PTY Host](docs/architecture/windows-pty-host.md)

### Did the agent receive the instruction?

Runweave marks a delegated instruction as `written` after sending it to the
terminal. It marks it as `received` only when the message matches a single turn
in the agent's conversation. If delivery is uncertain, Runweave pauses further
dispatches. Retrying with the same dispatch ID, text, and delivery mode returns
the existing record.

[Dispatch logic](backend/src/terminal/tasks/service.ts) · [Message matching](backend/src/terminal/tasks/turn-observation.ts) · [Task states and verification](docs/cli/terminal-task-control.md#观察与验收)

### Which version did the reviewer check?

Runweave captures the changes at the start of a review. Each finding must cite
evidence from checks whose before and after fingerprints match that snapshot.
If the changes differ when the review finishes, Runweave marks the report stale.

[Evidence validation](backend/src/terminal/code-review/report.ts) · [Snapshot comparison](backend/src/terminal/code-review/outcome.ts)

## Choose your setup

| Setup                     | Start here                                                                                                                                                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CLI + Web**             | Use the quick start above on your computer or server.                                                                                                                                                                                 |
| **macOS desktop**         | [Desktop setup and packaging](docs/deployment/overview.md#electron-桌面客户端).                                                                                                                                                       |
| **Linux desktop preview** | [Download and platform guide](docs/deployment/electron-linux.md). Successful `main` runs in [Linux desktop Actions](https://github.com/jackshen3102/run-weave/actions/workflows/linux-desktop.yml) provide x64 artifacts for 14 days. |
| **Native iOS app**        | [Build, install, and connect](packages/app-ios/README.md) with Xcode. No web build is required.                                                                                                                                       |

Version-tagged Linux tarballs and checksums are attached alongside the macOS
installer to a draft [GitHub Release](https://github.com/jackshen3102/run-weave/releases)
for maintainer review before publication.

## Companion tools

- **[Suiji / 随记](packages/suiji-ios/README.md)** — Capture ideas and organize notes, todos, browsing, and work.
- **[Screen Journal / 屏幕日记](packages/screen-recording-macos/README.md)** — Record screen activity and revisit the context.
- **[Remote Desktop / 远程桌面](packages/remote-desktop-host/README.md)** — Connect to and control your Mac from your phone.

## Develop from source

Use Node.js 22.x and the repository’s pinned **pnpm 10.6.2**.

```bash
git clone https://github.com/jackshen3102/run-weave.git
cd run-weave
pnpm install
cp backend/.env.example backend/.env
pnpm dev
```

Use `pnpm dev:electron` for the desktop client. For a production-style source
deployment, see the [deployment guide](docs/deployment/overview.md). For a server
installation, prefer the npm quick start above.

See [contributor instructions](AGENTS.md) and [verification layers](docs/testing/layers.md)
before making changes. Run the standard checks before submitting a change.

```bash
pnpm typecheck
pnpm lint
pnpm docs:check
```

## Go deeper

| Topic                             | Guide                                                             |
| --------------------------------- | ----------------------------------------------------------------- |
| All documentation                 | [Documentation index](docs/README.md)                             |
| Install and manage a server       | [Server CLI](docs/cli/server-cli.md)                              |
| Automate terminal workflows       | [Terminal CLI](docs/cli/terminal-cli.md)                          |
| Connect machines and clients      | [Network topology](docs/architecture/network-topology.md)         |
| Configure an instance             | [Configuration](docs/cli/configuration.md)                        |
| Understand the codebase           | [Architecture](docs/architecture/README.md)                       |
| Report a bug or request a feature | [GitHub Issues](https://github.com/jackshen3102/run-weave/issues) |

## License

[MIT](LICENSE.md)
