"""Regression guard: shell commands must not inherit the GUI control lease."""
import asyncio
import inspect
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock
from windows_mcp.tools.control_notifications import ControlToolGate


class GateRegression(unittest.TestCase):
    def test_powershell_with_user_control(self):
        async def scenario():
            controller = Mock()
            controller.status.return_value = {"state": "user"}
            notifier = Mock()
            gate = ControlToolGate(controller, notifier)
            ctx = Mock()
            ctx.message.name = "PowerShell"
            async def next_call(_):
                return "PS_OK"
            result = await gate.on_call_tool(ctx, next_call)
            self.assertEqual(result, "PS_OK")
            controller.begin_call.assert_not_called()
        asyncio.run(scenario())

    def test_gui_operations_still_require_control(self):
        async def scenario():
            controller = Mock()
            controller.status.return_value = {"state": "user"}
            gate = ControlToolGate(controller, Mock())
            ctx = Mock()
            ctx.message.name = "Click"
            async def next_call(_):
                raise AssertionError("GUI action must not execute")
            with self.assertRaises(Exception) as raised:
                await gate.on_call_tool(ctx, next_call)
            self.assertIn("USER_CONTROL", str(raised.exception))
        asyncio.run(scenario())

    def test_no_broad_bypass(self):
        src=inspect.getsource(ControlToolGate.on_call_tool)
        self.assertIn('("ControlStatus", "PowerShell")', src)
        self.assertIn("controller.begin_call", inspect.getsource(ControlToolGate._begin_call))
        self.assertNotIn('"Click", "PowerShell"', src)


if __name__ == "__main__":
    unittest.main(verbosity=2)
