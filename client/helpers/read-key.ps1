param([string]$OutFile = "", [string]$ProcessName = "PetitPlanet")
# Read the packet-XOR key tables out of the running PetitPlanet process.
# Prints one JSON line: {"pid":..,"base":"0x..","flag":n,"key1":"<base64>","key2":"<base64>"}
# or {"pid":..,"error":"...","diag":"..."} explaining why it failed.

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class PPKeyReader {
    [DllImport("kernel32", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
    [DllImport("kernel32")]
    static extern bool CloseHandle(IntPtr h);

    const long RVA_KEY1 = 0x53155E8;
    const long RVA_KEY2 = 0x53155F0;
    const long RVA_FLAG = 0x530FE40;

    public static int TestOpen(int pid) {
        IntPtr h = OpenProcess(0x0400 | 0x0010, false, pid);
        if (h == IntPtr.Zero) return Marshal.GetLastWin32Error();
        CloseHandle(h);
        return 0;
    }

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
            int flag = Read(h, baseAddr + RVA_FLAG, 1)[0];
            string k1 = ReadKey(h, baseAddr + RVA_KEY1);
            string k2 = ReadKey(h, baseAddr + RVA_KEY2);
            return "{\"pid\":" + pid + ",\"base\":\"0x" + baseAddr.ToString("x") + "\",\"flag\":" + flag
                + ",\"key1\":\"" + k1 + "\",\"key2\":\"" + k2 + "\"}";
        } finally { CloseHandle(h); }
    }
}
"@

function Test-IsAdmin {
  try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $pr = New-Object Security.Principal.WindowsPrincipal($id)
    return $pr.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch { return $false }
}
$elevated = Test-IsAdmin
$procs = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue)
$out = '{"pid":0,"error":"process not found (run the game first)"}'
if ($procs.Count -eq 0) {
  $out = '{"pid":0,"error":"process not found (run the game first)"}'
} else {
  $chosen = $null
  $chosenMod = $null
  $firstPid = $procs[0].Id
  $diagParts = @()
  foreach ($proc in $procs) {
    $mod = $null
    $modErr = $null
    $modCount = 0
    $sample = ""
    try {
      $mods = $proc.Modules
      if ($mods) {
        $modCount = @($mods).Count
        $sample = ((@($mods) | Select-Object -First 8 | ForEach-Object { $_.ModuleName }) -join ",")
        $mod = @($mods) | Where-Object { $_.ModuleName -match 'GameAssembly' } | Select-Object -First 1
      }
    } catch { $modErr = $_.Exception.Message }
    if ($mod) { $chosen = $proc; $chosenMod = $mod; break }
    $openErr = "?"
    try { $openErr = [PPKeyReader]::TestOpen($proc.Id) } catch { $openErr = "err" }
    $diagParts += ("pid=" + $proc.Id + " modules=" + $modCount + " openErr=" + $openErr + " sample=[" + $sample + "]" + $(if ($modErr) { " err=" + $modErr } else { "" }))
  }
  if ($chosen) {
    try { $out = [PPKeyReader]::ReadJson($chosen.Id, [int64]$chosenMod.BaseAddress) }
    catch { $out = '{"pid":' + $chosen.Id + ',"error":"' + ($_.Exception.Message -replace '"', "'" -replace '\\', '/') + '"}' }
  } else {
    $openErr0 = "?"
    try { $openErr0 = [PPKeyReader]::TestOpen($firstPid) } catch { $openErr0 = "err" }
    $diag = ("elevated=" + $elevated + ";is64=" + [Environment]::Is64BitProcess + ";" + ($diagParts -join " | "))
    $reason = if (-not $elevated) { "not elevated (run PowerShell as Administrator)" } elseif ($openErr0 -ne 0) { "OpenProcess denied (error " + $openErr0 + ", likely HoYoProtect); " + $diag } else { "GameAssembly.dll module not visible; " + $diag }
    $out = '{"pid":' + $firstPid + ',"error":"' + ($reason -replace '"', "'") + '"}'
  }
}
if ($OutFile) { Set-Content -Path $OutFile -Value $out -Encoding ascii }
else { Write-Output $out }
