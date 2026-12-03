import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { SessionProcessResult } from '../src/types.js';

export const supportsProcessCleanup = process.platform === 'win32' && process.arch !== 'ia32';
export const sessionProcessLimit = 64;
type ProcessIdentity = { pid: number; startedAt: string };
type ProcessCandidate = ProcessIdentity & { name: string };
const execute = promisify(execFile);

// Read just the inherited Codex marker. Windows exposes the environment address
// through the native or WOW64 PEB, without a documented per-variable API.
const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class CodexSessionProcess {
    const uint QueryAndRead = 0x0400 | 0x0010;
    const uint TerminateAndWait = 0x0001 | 0x00100000;
    const int BasicInformation = 0;
    const int Wow64Information = 26;
    const string ThreadVariable = "CODEX_THREAD_ID=";
    static readonly HashSet<string> ProtectedImages = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "codex.exe", "chatgpt.exe", "conhost.exe", "OpenConsole.exe"
    };

    [DllImport("kernel32.dll")] static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(SafeProcessHandle process, out long created,
        out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(SafeProcessHandle process, IntPtr address,
        byte[] buffer, IntPtr length, out IntPtr bytesRead);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(
        SafeProcessHandle process, int flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(SafeProcessHandle process, uint exitCode);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(SafeProcessHandle process, uint timeout);
    [DllImport("advapi32.dll")] static extern bool OpenProcessToken(SafeProcessHandle process, uint access,
        out SafeAccessTokenHandle token);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(SafeProcessHandle process,
        int informationClass, [Out] IntPtr[] data, int length, out int returned);

    static IntPtr[] ReadProcessInfo(SafeProcessHandle process, int informationClass, int count) {
        var data = new IntPtr[count];
        int returned;
        return NtQueryInformationProcess(process, informationClass, data, count * IntPtr.Size, out returned) == 0
            ? data : null;
    }

    static long CreationTime(SafeProcessHandle process) {
        long created, exited, kernel, user;
        return GetProcessTimes(process, out created, out exited, out kernel, out user) && exited == 0 ? created : 0;
    }

    public static HashSet<int> ProtectedProcesses(int monitorPid) {
        var protectedIds = new HashSet<int> { Process.GetCurrentProcess().Id };
        int current = monitorPid;
        using (var monitor = OpenProcess(QueryAndRead, false, current)) {
            long newerThan = monitor.IsInvalid ? 0 : CreationTime(monitor);
            while (current > 0 && protectedIds.Add(current)) {
                using (var child = OpenProcess(QueryAndRead, false, current)) {
                    long created = child.IsInvalid ? 0 : CreationTime(child);
                    if (created == 0 || created > newerThan) break;
                    var info = ReadProcessInfo(child, BasicInformation, 6);
                    if (info == null) break;
                    current = info[5].ToInt32();
                    newerThan = created;
                }
            }
        }
        return protectedIds;
    }

    static IntPtr ReadPointer(SafeProcessHandle process, IntPtr address, int size) {
        var bytes = new byte[size];
        IntPtr read;
        if (!ReadProcessMemory(process, address, bytes, new IntPtr(size), out read) || read.ToInt64() != size)
            return IntPtr.Zero;
        return new IntPtr(size == 4 ? BitConverter.ToUInt32(bytes, 0) : BitConverter.ToInt64(bytes, 0));
    }

    static bool HasThread(SafeProcessHandle process, string id) {
        var wow64 = ReadProcessInfo(process, Wow64Information, 1);
        if (wow64 == null) return false;
        var peb = wow64[0] != IntPtr.Zero ? wow64 : ReadProcessInfo(process, BasicInformation, 6);
        var isWow64 = wow64[0] != IntPtr.Zero;
        var address = peb == null ? IntPtr.Zero : peb[isWow64 ? 0 : 1];
        if (address == IntPtr.Zero) return false;
        int size = isWow64 ? 4 : 8;
        var parameters = ReadPointer(process, IntPtr.Add(address, isWow64 ? 0x10 : 0x20), size);
        if (parameters == IntPtr.Zero) return false;
        var environment = ReadPointer(process, IntPtr.Add(parameters, isWow64 ? 0x48 : 0x80), size);
        if (environment == IntPtr.Zero || (environment.ToInt64() & 1) != 0) return false;

        // Read to page boundaries and keep only entries the length of the marker.
        var entry = new StringBuilder(ThreadVariable.Length + id.Length);
        var page = new byte[Environment.SystemPageSize];
        int length = 0;
        for (int offset = 0; offset < 256 * 1024;) {
            var start = IntPtr.Add(environment, offset);
            int count = page.Length - (int)(start.ToInt64() & (page.Length - 1));
            IntPtr read;
            if (!ReadProcessMemory(process, start, page, new IntPtr(count), out read) || read.ToInt64() != count)
                return false;
            for (int i = 0; i < count; i += 2) {
                var character = (char)(page[i] | (page[i + 1] << 8));
                if (character != '\0') {
                    if (length < entry.Capacity) entry.Append(character);
                    length++;
                    continue;
                }
                if (length == 0) return false;
                if (length == entry.Capacity) {
                    string value = entry.ToString();
                    if (value.StartsWith(ThreadVariable, StringComparison.OrdinalIgnoreCase) &&
                        value.Substring(ThreadVariable.Length) == id) return true;
                }
                entry.Clear();
                length = 0;
            }
            offset += count;
        }
        return false;
    }

    static bool SameUser(SafeProcessHandle process, SecurityIdentifier owner) {
        SafeAccessTokenHandle token;
        if (!OpenProcessToken(process, 0x0008, out token)) return false;
        using (token)
        using (var identity = new WindowsIdentity(token.DangerousGetHandle()))
            return owner.Equals(identity.User);
    }

    public static string[] Inspect(int pid, string id, string expected, SecurityIdentifier owner) {
        bool stop = !String.IsNullOrEmpty(expected);
        using (var process = OpenProcess(QueryAndRead | (stop ? TerminateAndWait : 0), false, pid)) {
            if (process.IsInvalid || !SameUser(process, owner)) return null;
            long created = CreationTime(process);
            if (created == 0) return null;
            string startedAt = created.ToString(CultureInfo.InvariantCulture);
            if (stop && startedAt != expected) return null;
            var image = new StringBuilder(32768);
            int size = image.Capacity;
            if (!QueryFullProcessImageName(process, 0, image, ref size)) return null;
            string name = Path.GetFileName(image.ToString());
            if (ProtectedImages.Contains(name) || !HasThread(process, id)) return null;
            if (!stop) return new[] { startedAt, name };

            // The same kernel handle is used for validation and termination.
            if (WaitForSingleObject(process, 0) == 0) return null;
            bool stopped = TerminateProcess(process, 1) && WaitForSingleObject(process, 200) == 0;
            return new[] { stopped ? "stopped" : "failed" };
        }
    }
}
'@

if (![Environment]::Is64BitProcess) { throw '64-bit PowerShell required' }
$request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$protected = [CodexSessionProcess]::ProtectedProcesses($request.monitorPid)
$result = if ($null -ne $request.targets) {
  foreach ($target in $request.targets) {
    $status = 'skipped'
    if (!$protected.Contains($target.pid)) {
      $match = [CodexSessionProcess]::Inspect($target.pid, $request.id, $target.startedAt, $owner)
      if ($null -ne $match) { $status = $match[0] }
    }
    [pscustomobject]@{ pid = $target.pid; status = $status }
  }
} else {
  $count = 0
  foreach ($candidate in [Diagnostics.Process]::GetProcesses()) {
    try { $candidatePid = $candidate.Id } finally { $candidate.Dispose() }
    if ($protected.Contains($candidatePid)) { continue }
    $match = [CodexSessionProcess]::Inspect($candidatePid, $request.id, $null, $owner)
    if ($null -eq $match) { continue }
    [pscustomobject]@{ pid = $candidatePid; startedAt = $match[0]; name = $match[1] }
    if (++$count -ge $request.limit) { break }
  }
}
[Console]::WriteLine((ConvertTo-Json -InputObject @($result | Where-Object { $null -ne $_ }) -Compress))
`;

export function windowsSessionProcesses(
  id: string,
  signal: AbortSignal,
): Promise<ProcessCandidate[]>;
export function windowsSessionProcesses(
  id: string,
  signal: AbortSignal,
  targets: ProcessIdentity[],
): Promise<SessionProcessResult[]>;
export async function windowsSessionProcesses(
  id: string,
  signal: AbortSignal,
  targets?: ProcessIdentity[],
) {
  const powershell = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe',
  );
  const task = execute(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    { windowsHide: true, signal, timeout: 25000, maxBuffer: 64 * 1024, encoding: 'utf8' },
  );
  task.child.stdin?.on('error', () => {});
  task.child.stdin?.end(
    JSON.stringify({ id, targets, monitorPid: process.pid, limit: sessionProcessLimit }),
  );
  const { stdout } = await task;
  return JSON.parse(stdout);
}
