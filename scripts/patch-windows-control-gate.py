"""Keep Windows-MCP shell commands independent of the interactive desktop lease.

PowerShell is still subject to HomeMCP authorization and the native shell's
permissions. The GUI-control coordinator continues to protect every GUI tool.
"""
import ast
from pathlib import Path
import sys

BEFORE = '''        if name == "ControlStatus":
            return await call_next(context)
'''
AFTER = '''        # Non-visual shell commands must work when the user controls, locks,
        # or disconnects the graphical desktop. This is not an authorization
        # bypass: HomeMCP's own allow/ask/deny policy still applies.
        # Interactive tools still acquire the visible desktop lease below.
        if name in ("ControlStatus", "PowerShell"):
            return await call_next(context)
'''

def transform(source: str) -> str:
    if AFTER in source:
        return source
    if source.count(BEFORE) != 1:
        raise RuntimeError("Unsupported Windows-MCP control gate layout")
    updated = source.replace(BEFORE, AFTER, 1)
    ast.parse(updated)
    return updated

def apply(site_packages: str) -> None:
    target = Path(site_packages) / "windows_mcp/tools/control_notifications.py"
    original = target.read_text(encoding="utf-8")
    updated = transform(original)
    if updated != original:
        backup = target.with_suffix(".py.before-homemcp-shell-gate")
        if not backup.exists():
            backup.write_bytes(target.read_bytes())
        temp = target.with_suffix(".py.homemcp-tmp")
        temp.write_text(updated, encoding="utf-8")
        temp.replace(target)
    print("Windows-MCP PowerShell separated from interactive desktop gate")

if __name__ == "__main__":
    apply(sys.argv[1])
