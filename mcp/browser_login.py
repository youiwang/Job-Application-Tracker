"""Interactive headed Chrome launcher to warm up / log in to the shared Playwright profile.

Usage:
    uv run --directory mcp python browser_login.py
    uv run --directory mcp python browser_login.py https://www.104.com.tw
    uv run --directory mcp python browser_login.py https://www.cake.me/jobs https://www.linkedin.com

Note:
    Close or pause any running `job-tracker` MCP server process before running this script,
    because Chromium only allows one process at a time to lock `mcp/browser_profile/`.
"""

from __future__ import annotations

import asyncio
import sys

from browser_manager import BrowserManager


async def _run_interactive_login(urls: list[str]) -> int:
    manager = BrowserManager.from_env()
    manager.headless = False
    manager.enabled = True

    ctx = await manager.start()
    if ctx is None:
        print(
            f"[browser-login] Could not open browser profile at {manager.user_data_dir}.\n"
            f"Reason: {manager.get_status().get('lastStartError')}",
            file=sys.stderr,
        )
        return 1

    targets = urls or ["https://www.104.com.tw"]
    try:
        pages = list(ctx.pages)
        first_page = pages[0] if pages else await ctx.new_page()
        await first_page.goto(targets[0], wait_until="domcontentloaded")
        for extra_url in targets[1:]:
            p = await ctx.new_page()
            await p.goto(extra_url, wait_until="domcontentloaded")

        print(
            f"\n[browser-login] Persistent Chrome profile is open: {manager.user_data_dir}\n"
            "Complete any manual login or verification in the browser window.\n"
            "Press Enter here (or close the browser window) when done to save cookies cleanly...",
            file=sys.stderr,
        )

        # Wait until either the user presses Enter or the browser context closes.
        closed_event = asyncio.Event()
        ctx.on("close", lambda *_: closed_event.set())

        input_task = asyncio.create_task(asyncio.to_thread(input))
        close_task = asyncio.create_task(closed_event.wait())
        done, pending = await asyncio.wait(
            {input_task, close_task},
            return_when=asyncio.FIRST_COMPLETED,
        )
        for task in pending:
            task.cancel()
    finally:
        await manager.stop()

    print(
        "[browser-login] Profile saved. Reload/restart the MCP server to reuse this session.",
        file=sys.stderr,
    )
    return 0


def main() -> int:
    urls = [arg.strip() for arg in sys.argv[1:] if arg.strip()]
    return asyncio.run(_run_interactive_login(urls))


if __name__ == "__main__":
    raise SystemExit(main())
