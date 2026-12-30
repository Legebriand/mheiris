param(
  [string]$ProcessName = 'PetitPlanet',
  [string]$Key1Rva = '0x53155E8',
  [string]$Key2Rva = '0x53155F0',
  [string]$FlagRva = '0x530FE40'
)
# Resident key reader for the mheiris local proxy.
# Reads one request per stdin line:  '<reqId> [pid]'  or  'QUIT'
# Writes one reply per stdout line:  '<reqId> <single-line json>'
# The C# helper is compiled once; each request only opens the game process,
# locates GameAssembly.dll and reads the XOR table pointers.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class PPKeyReaderSvc {
    [DllImport("kernel32", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
    [DllImport("kernel32")]
    static extern bool CloseHandle(IntPtr h);

    public static long RvaKey1 = 0x53155E8;
    public static long RvaKey2 = 0x53155F0;
    public static long RvaFlag = 0x530FE40;

    static byte[] Read(IntPtr h, long addr, int size) {
        byte[] buf = new byte[size];
        IntPtr got;
        if (!ReadProcessMemory(h, new IntPtr(addr), buf, size, out got) || (int)got != size)
            throw new Exception("ReadProcessMemory failed at 0x" + addr.ToString("x"));
        return buf;
    }

    static string ReadKey(IntPtr h, long slot) {
        byte[] ptrBuf = Read(h, slot, 8);
        long ptr = BitConverter.ToInt64(ptrBuf, 0);
        if (ptr == 0) return "";
        byte[] hdr = Read(h, ptr, 0x20);
        long len = BitConverter.ToInt64(hdr, 0x18);
        if (len <= 0 || len > (1 << 20)) return "";
        return Convert.ToBase64String(Read(h, ptr + 0x20, (int)len));
    }

    public static string ReadJson(int pid, long baseAddr) {
        IntPtr h = OpenProcess(0x0400 | 0x0010, false, pid);
        if (h == IntPtr.Zero) throw new Exception("OpenProcess failed: " + Marshal.GetLastWin32Error());
        try {
            int flag = Read(h, baseAddr + RvaFlag, 1)[0];
            string k1 = ReadKey(h, baseAddr + RvaKey1);
            string k2 = ReadKey(h, baseAddr + RvaKey2);
            return "{\"pid\":" + pid + ",\"base\":\"0x" + baseAddr.ToString("x") + "\",\"flag\":" + flag
                + ",\"key1\":\"" + k1 + "\",\"key2\":\"" + k2 + "\"}";
        } finally { CloseHandle(h); }
    }
}
"@

[PPKeyReaderSvc]::RvaKey1 = [Convert]::ToInt64(($Key1Rva -replace '^0[xX]', ''), 16)
[PPKeyReaderSvc]::RvaKey2 = [Convert]::ToInt64(($Key2Rva -replace '^0[xX]', ''), 16)
[PPKeyReaderSvc]::RvaFlag = [Convert]::ToInt64(($FlagRva -replace '^0[xX]', ''), 16)

function Test-IsAdmin {
  try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $pr = New-Object Security.Principal.WindowsPrincipal($id)
    return $pr.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch { return $false }
}
$script:elevated = Test-IsAdmin

function Write-Reply([string]$reqId, [string]$json) {
  [Console]::Out.WriteLine($reqId + ' ' + $json)
  [Console]::Out.Flush()
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line -eq '') { continue }
  if ($line -eq 'QUIT') { break }
  $parts = $line -split '\s+'
  $reqId = $parts[0]
  $out = '{"pid":0,"error":"process not found (run the game first)"}'
  try {
    $p = $null
    if ($parts.Length -gt 1 -and $parts[1] -match '^\d+$') {
      $wanted = [int]$parts[1]
      if ($wanted -gt 0) { $p = Get-Process -Id $wanted -ErrorAction SilentlyContinue | Select-Object -First 1 }
    }
    if (-not $p) { $p = Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | Select-Object -First 1 }
    if ($p) {
      $mod = $null
      $modErr = $null
      try { $mod = $p.Modules | Where-Object { $_.ModuleName -eq 'GameAssembly.dll' } | Select-Object -First 1 }
      catch { $modErr = $_.Exception.Message }
      if ($mod) {
        try { $out = [PPKeyReaderSvc]::ReadJson($p.Id, [int64]$mod.BaseAddress) }
        catch { $out = '{"pid":' + $p.Id + ',"error":"' + ($_.Exception.Message -replace '"', "'" -replace '\\', '/') + '"}' }
      } else {
        $msg = if (-not $script:elevated) { 'cannot read modules: not elevated (run as Administrator)' } elseif ($modErr) { $modErr } else { 'GameAssembly.dll module not found' }
        $out = '{"pid":' + $p.Id + ',"error":"' + ($msg -replace '"', "'") + '"}'
      }
    }
  } catch {
    $out = '{"pid":0,"error":"' + ($_.Exception.Message -replace '"', "'" -replace '\\', '/') + '"}'
  }
  Write-Reply $reqId $out
}
