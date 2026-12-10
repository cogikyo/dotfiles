return {
	settings = {
		Lua = {
			workspace = {
				checkThirdParty = false,
				ignoreDir = { "config/hypr", "config/xplr" },
			},
			telemetry = { enable = false },
			diagnostics = { globals = { "vim" } },
			format = { enable = false },
		},
	},
}
