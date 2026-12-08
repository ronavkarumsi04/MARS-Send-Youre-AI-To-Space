import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const windowsAclScript = Buffer.from(
  `
$ErrorActionPreference = 'Stop'
$path = $env:MARS_PRIVATE_STATE_PATH
$sidType = [Security.Principal.SecurityIdentifier]
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
if ($env:MARS_PRIVATE_STATE_CREATE -eq '1') {
  $security = [Security.AccessControl.DirectorySecurity]::new()
  $security.SetAccessRuleProtection($true, $false)
  $security.SetOwner($user)
  foreach ($sid in $trusted) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new(
      [Security.Principal.SecurityIdentifier]::new($sid), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
    $security.AddAccessRule($rule)
  }
  [void][IO.Directory]::CreateDirectory($path, $security)
}
$item = Get-Item -LiteralPath $path -Force
if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
$acl = Get-Acl -LiteralPath $path
if ($acl.GetOwner($sidType).Value -notin $trusted) { exit 1 }
$userAllowed = $false
foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
  if ($rule.AccessControlType -ne 'Allow') { continue }
  $sid = $rule.IdentityReference.Value
  if ($sid -notin $trusted) { exit 1 }
  if ($sid -eq $user.Value -and -not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) {
    $userAllowed = $true
  }
}
if (-not $userAllowed) { exit 1 }
`,
  "utf16le",
).toString("base64");

const run = promisify(execFile);

async function windowsAcl(path: string, create: boolean) {
  const systemRoot =
    process.env.SystemRoot ?? process.env.SYSTEMROOT ?? process.env.WINDIR;
  if (!systemRoot || !isAbsolute(systemRoot))
    throw new Error("Cannot locate Windows PowerShell.");
  await run(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", windowsAclScript],
    {
      env: {
        ...process.env,
        MARS_PRIVATE_STATE_PATH: path,
        MARS_PRIVATE_STATE_CREATE: create ? "1" : "0",
      },
      timeout: 10_000,
      windowsHide: true,
    },
  );
}

export async function hasPrivateStateAccess(
  path: string,
  info: Stats,
): Promise<boolean> {
  if (process.platform !== "win32") return (info.mode & 0o077) === 0;
  const absolute = resolve(path);
  try {
    if ((await realpath(absolute)).toLowerCase() !== absolute.toLowerCase())
      return false;
    await windowsAcl(absolute, false);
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

export async function ensurePrivateStateDirectory(
  path: string,
): Promise<boolean> {
  if (process.platform === "win32") {
    const absolute = resolve(path);
    try {
      await mkdir(dirname(absolute), { recursive: true });
      await windowsAcl(absolute, true);
      if ((await realpath(absolute)).toLowerCase() !== absolute.toLowerCase())
        return false;
      return (await lstat(absolute)).isDirectory();
    } catch {
      return false;
    }
  }
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await stat(path);
  return info.isDirectory() && (await hasPrivateStateAccess(path, info));
}
