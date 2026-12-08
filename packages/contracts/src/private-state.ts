import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const readWindowsAcl = Buffer.from(
  `
$ErrorActionPreference = 'Stop'
$path = $env:MARS_PRIVATE_STATE_PATH
$item = Get-Item -LiteralPath $path -Force
if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
$acl = Get-Acl -LiteralPath $path
$sidType = [Security.Principal.SecurityIdentifier]
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($user, 'S-1-5-18', 'S-1-5-32-544')
if ($acl.GetOwner($sidType).Value -notin $trusted) { exit 1 }
$userAllowed = $false
foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
  if ($rule.AccessControlType -ne 'Allow') { continue }
  $sid = $rule.IdentityReference.Value
  if ($sid -notin $trusted) { exit 1 }
  if ($sid -eq $user -and -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) {
    $userAllowed = $true
  }
}
if (-not $userAllowed) { exit 1 }
`,
  "utf16le",
).toString("base64");

const run = promisify(execFile);

export async function hasPrivateStateAccess(
  path: string,
  info: Stats,
): Promise<boolean> {
  if (process.platform !== "win32") return (info.mode & 0o077) === 0;
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) return false;
  const absolute = resolve(path);
  try {
    if ((await realpath(absolute)).toLowerCase() !== absolute.toLowerCase())
      return false;
    await run(
      join(
        systemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", readWindowsAcl],
      {
        env: { ...process.env, MARS_PRIVATE_STATE_PATH: absolute },
        timeout: 5000,
        windowsHide: true,
      },
    );
    const current = await lstat(absolute);
    return (
      !current.isSymbolicLink() &&
      current.dev === info.dev &&
      current.ino === info.ino
    );
  } catch {
    return false;
  }
}
