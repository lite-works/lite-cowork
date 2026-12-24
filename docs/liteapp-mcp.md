# LiteApp MCP

Use a registered test workspace and a separate data directory for desktop automation. Start the host with `lile.exe serve --dev-mcp-workspace <workspace-id>`. Configure the external MCP client to launch `lile.exe app-mcp --workspace-id <workspace-id> --liteapps --liteapp-windows` over stdio. Use the same workspace ID and data directory on both sides.

## Business tools

Grant a separate caller access in each installed app. Set `LILE_MCP_APPS=ordering,news` and supply the corresponding caller tokens through `LILE_MCP_APP_CALLER_ORDERING` and `LILE_MCP_APP_CALLER_NEWS` in the client environment. Keep tokens out of prompts, arguments and logs. Omit `--liteapps` for window-only sessions.

Call `liteapps_authorized`, then `liteapp_tools` with the chosen `appId`. For example, call `liteapp_call` with `{"appId":"ordering","tool":"cellar_state","arguments":{}}`. Use the returned revision as `expectedRevision` for a write. Reuse the same `requestId` only when retrying the same request. Refresh after a conflict. Approval and export may require local confirmation.

## Window tools

Enable `--liteapp-windows` only for a test workspace. Use `liteapps_open_manager`, then `liteapp_windows` to find the manager handle. Call `liteapp_window` with its `windowId`, `action` set to `open_app`, `appId` set to `ordering` or `news`, and `standalone` set to `true` or `false`. List windows again and target the new handle for `state`, `screenshot`, `language_toggle` or `close`. Screenshots can include visible business data. Use synthetic records for testing.

## Direct access

When the Cowork desktop is closed, a client can launch `lile.exe serve --liteapp-mcp ordering` or `lile.exe serve --liteapp-mcp news` with that app’s caller token in `LILE_MCP_CALLER`. Revoke the caller from the app manager to stop access.
