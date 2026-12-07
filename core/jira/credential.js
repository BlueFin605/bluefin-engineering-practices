// Jira credential lookup. Order: env (JIRA_EMAIL + JIRA_API_TOKEN), then Windows
// Credential Manager (win32 only), then a clear failure. Read lazily, once per
// process. Secrets are never logged and never placed in error messages.
import { spawnSync } from 'node:child_process';

const PS = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class Cred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL { public uint Flags; public uint Type; public string TargetName; public string Comment;
    public long LastWritten; public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist;
    public uint AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CredReadW(string t, uint type, uint f, out IntPtr p);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);
  public static string[] Read(string target) {
    IntPtr p; if (!CredReadW(target, 1, 0, out p)) { if (Marshal.GetLastWin32Error()==1168) return null; throw new Exception("CredRead err "+Marshal.GetLastWin32Error()); }
    try { var c=(CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      string s = c.CredentialBlobSize==0 ? "" : Marshal.PtrToStringUni(c.CredentialBlob, (int)c.CredentialBlobSize/2);
      return new[]{c.UserName, s}; } finally { CredFree(p); } }
}
'@
$in = [Console]::In.ReadToEnd() | ConvertFrom-Json
$r=[Cred]::Read($in.target); if($r){ @{username=$r[0];secret=$r[1]} | ConvertTo-Json -Compress } else { 'null' }
`;

/**
 * Read a generic credential from Windows Credential Manager.
 * The target goes in over stdin, the script over -EncodedCommand.
 * @param {string} target
 * @param {typeof spawnSync} [spawn]
 * @returns {{username: string, secret: string} | null}
 */
export function readWindowsCredential(target, spawn = spawnSync) {
  const enc = Buffer.from(PS, 'utf16le').toString('base64');
  const r = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], {
    input: JSON.stringify({ target }),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  });
  if (r.error || r.status !== 0) {
    throw new Error(`Credential Manager lookup failed: ${String(r.stderr ?? r.error?.message ?? '').split('\n')[0]}`.trim());
  }
  return JSON.parse(String(r.stdout).trim());
}

/** @type {Map<string, {email: string, token: string}>} */
const cache = new Map();

/** Clear the per-process cache (tests). */
export function resetCredentialCache() {
  cache.clear();
}

/**
 * Resolve the Jira email and API token.
 * @param {string} name Credential Manager target name
 * @param {{env?: Record<string, string | undefined>, platform?: string, spawn?: typeof spawnSync}} [opts]
 * @returns {{email: string, token: string}}
 */
export function resolveCredential(name, opts = {}) {
  const cached = cache.get(name);
  if (cached) return cached;
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  let found = null;
  if (env.JIRA_EMAIL && env.JIRA_API_TOKEN) {
    found = { email: env.JIRA_EMAIL, token: env.JIRA_API_TOKEN };
  } else if (platform === 'win32') {
    const c = readWindowsCredential(name, opts.spawn);
    if (c && c.username && c.secret) found = { email: c.username, token: c.secret };
  }
  if (!found) {
    throw new Error(
      `No Jira credential found. Set JIRA_EMAIL and JIRA_API_TOKEN, or on Windows store one with: cmdkey /generic:${name} /user:<email> /pass`,
    );
  }
  cache.set(name, found);
  return found;
}

/**
 * Build the Authorization header value (in memory only).
 * @param {string} name
 * @param {Parameters<typeof resolveCredential>[1]} [opts]
 * @returns {string}
 */
export function getAuthHeader(name, opts) {
  const { email, token } = resolveCredential(name, opts);
  return `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;
}
