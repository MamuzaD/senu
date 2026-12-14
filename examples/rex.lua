-- senu: add these lines to your init.lua, then reload it. Paths assume
-- install.sh's default ~/.local/bin; change them if you set SENU_INSTALL_DIR.

local home = os.getenv("HOME")
-- Rex for Windows runs these on Windows, with no HOME or env, while senu lives in WSL
local windows = package.config:sub(1, 1) == "\\"

local function popup(name, title, w, h, args)
	rex.action({
		name = name,
		title = title,
		category = "Popups",
		run = function(ctx)
			-- A session can be open on several devices. Use the client that opened this popup.
			local client = ctx.client_id or ""
			local argv
			if windows then
				-- WSLENV hands REX_CLIENT on to the rex.exe senu runs. This uses WSL's default
				-- distro and user: add "-d", "<distro>", "-u", "<user>" before --exec if senu isn't there
				argv = {
					"wsl.exe",
					"--exec",
					"sh",
					"-c",
					'[ -n "$1" ] && export REX_CLIENT="$1" WSLENV="${WSLENV:+$WSLENV:}REX_CLIENT"; shift; exec "$HOME/.local/bin/senu" "$@"',
					"sh",
					client,
				}
			else
				argv = { "env", home .. "/.local/bin/senu" }
				if client ~= "" then
					table.insert(argv, 2, "REX_CLIENT=" .. client)
				end
			end
			for _, arg in ipairs(args) do
				table.insert(argv, arg)
			end
			rex.session.new_layer({
				bounds = { (1 - w) / 2, (1 - h) / 2, w, h },
				focus = true,
				layout = rex.layout.block({
					flavor = "com.superlogical.terminal.shell",
					label = title,
					options = { command = argv },
				}),
			})
		end,
	})
end

-- Pick an agent and jump to it, and usage limits and cost. Bind these with
-- rex.bind to whichever keys you like.
popup("senu_threads", "Senu Threads", 0.65, 0.6, { "threads", "--live" })
popup("senu_vision", "Senu Vision", 0.65, 0.7, { "vision" })
