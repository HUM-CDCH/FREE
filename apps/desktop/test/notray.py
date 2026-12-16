"""Run Node and all its children on a separate desktop without switching desktops."""
import subprocess
import sys
import uuid

import win32con
import win32event
import win32process
import win32service

node, script = sys.argv[1:]
start = win32process.GetStartupInfo()
start.lpDesktop = "FreeTest-" + uuid.uuid4().hex
rights = (win32con.DESKTOP_READOBJECTS | win32con.DESKTOP_CREATEWINDOW |
          win32con.DESKTOP_CREATEMENU | win32con.DESKTOP_ENUMERATE | win32con.DESKTOP_WRITEOBJECTS)
desktop = win32service.CreateDesktop(start.lpDesktop, 0, rights, None)
cmd = subprocess.list2cmdline([node, script, "notray", "--isolated"])
process, thread, _, _ = win32process.CreateProcess(
    node, cmd, None, None, True, 0, None, None, start
)
win32event.WaitForSingleObject(process, win32event.INFINITE)
sys.exit(win32process.GetExitCodeProcess(process))
