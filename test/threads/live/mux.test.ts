import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { SEP } from "~/detect/panes.ts"
import { paneExited } from "~/threads/live/tmux.ts"

test("explicit tmux sockets override Rex detection, and clearing them restores Rex", async () => {
  const proc = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `import { setTmuxSocket } from "~/detect/panes.ts";
       import { mux } from "~/threads/live/mux.ts";
       import { rexMux } from "~/threads/live/rex.ts";
       import { tmuxMux } from "~/threads/live/tmux.ts";
       const selected = [mux() === rexMux];
       for (const args of [["-L", "test"], ["-S", "/tmp/test.sock"]]) {
         setTmuxSocket(args);
         selected.push(mux() === tmuxMux);
       }
       setTmuxSocket([]);
       selected.push(mux() === rexMux);
       console.log(JSON.stringify(selected));`,
    ],
    {
      cwd: new URL("../../../", import.meta.url).pathname,
      env: { ...process.env, TMUX: "", REX_BLOCK: "block:test" },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  expect(err).toBe("")
  expect(code).toBe(0)
  expect(JSON.parse(out)).toEqual([true, true, true, true])
})

test("outside every terminal it goes by which multiplexer answers, tmux first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "senu-mux-"))
  try {
    const pick = async (tmux: number, rex: number) => {
      writeFileSync(join(dir, "tmux"), `#!/bin/sh\nexit ${tmux}\n`, { mode: 0o755 })
      writeFileSync(join(dir, "rex"), `#!/bin/sh\nexit ${rex}\n`, { mode: 0o755 })
      const { TMUX: _t, REX_BLOCK: _b, REX_SESSION: _s, ...env } = process.env
      const proc = Bun.spawn(
        [
          process.execPath,
          "--eval",
          `import { mux } from "~/threads/live/mux.ts"; console.log(mux().name)`,
        ],
        {
          cwd: new URL("../../../", import.meta.url).pathname,
          env: { ...env, PATH: `${dir}:${env.PATH}`, REX_BIN_DIR: dir },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      return (await new Response(proc.stdout).text()).trim()
    }
    expect(await pick(1, 0)).toBe("rex")
    expect(await pick(0, 0)).toBe("tmux")
    expect(await pick(1, 1)).toBe("tmux")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a tmux pane has exited when it's dead or missing from the listing", () => {
  const listing = [`%1${SEP}0`, `%2${SEP}1`, `%10${SEP}0`].join("\n") + "\n"
  expect(paneExited(listing, "%1")).toBe(false)
  expect(paneExited(listing, "%2")).toBe(true)
  expect(paneExited(listing, "%3")).toBe(true)
})
