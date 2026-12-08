# 用途：dsh-purge 的 Windows 排障快照——九段只读体检（版本 / 插件根与 profile / shim / 补丁状态 / 注入 / 技能 / hooks 与权限 / 启动日志 / 汇总）。
# 只读：全程只读文件系统，只执行 node bin\dsh-purge.js --status（该 CLI 仅读），不写不改不删、不联网、不重启任何进程。
# 跑法：powershell -ExecutionPolicy Bypass -File tools\diagnose.ps1（Windows PowerShell 5.1 与 pwsh 7 均可；本脚本不含 7 专有语法）。
# 输出：纯文本九段，整段复制回复即可；如需落盘由调用方自己重定向，脚本自身不落盘。
# 脱敏：sk-* 以及 api_key/apikey/token/secret/password 等键后跟的值，一律替换成 ***（正则兜底，宁可多打码）。
# 容错：每段独立 try/catch，单段失败只打印 "  ! <段名> failed: <一句话>" 并继续，最终 exit 0。

try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
try { $OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$ErrorActionPreference = 'Stop'

$script:S = @{
  aiBase = $null
  aiBaseReadable = $false
  shimFound = 0
  agentsMarker = -1
  promptBytes = -1
  overrideStateOk = $false
  hooksJson = $false
  settingsCount = 0
  applied = -1
  total = -1
  pending = -1
  statusOk = $false
  logErrors = -1
  logFile = ''
  nodeOk = $false
  versionDrift = $false
  findings = @()
}

function Out-Line([string]$Text) { Write-Output $Text }

function Redact([string]$Text) {
  if (-not $Text) { return '' }
  $t = $Text
  try { $t = [regex]::Replace($t, '(?i)\bsk-[A-Za-z0-9_\-\.]{6,}', 'sk-***') } catch { }
  try {
    $t = [regex]::Replace($t, '(?i)\b(api[_-]?key|apikey|access[_-]?key|token|secret|password|passwd|pwd|authorization|bearer|cookie|credential[s]?)\b(\s*[:=]\s*)(["'']?)([^\s"'';,}\]]{2,})', '$1$2$3***')
  } catch { }
  return $t
}

function Short([string]$Text, [int]$Max) {
  if (-not $Text) { return '' }
  $t = $Text.TrimEnd()
  if ($t.Length -le $Max) { return $t }
  return $t.Substring(0, $Max) + '…'
}

function Read-Text([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return $null }
  for ($i = 0; $i -lt 2; $i++) {
    try {
      if (Test-Path -LiteralPath $Path -PathType Leaf) {
        return [string](Get-Content -LiteralPath $Path -Raw -Encoding UTF8 -ErrorAction Stop)
      }
    } catch { }
    Start-Sleep -Milliseconds 120
  }
  return $null
}

function Get-FileBytes([string]$Path) {
  try {
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
      $it = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
      return [int64]$it.Length
    }
  } catch { }
  return -1
}

function Test-DirReadable([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
  for ($i = 0; $i -lt 2; $i++) {
    try {
      if (Test-Path -LiteralPath $Path -PathType Container) {
        $null = @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop)
        return $true
      }
    } catch { }
    Start-Sleep -Milliseconds 120
  }
  return $false
}

function Get-NodePath {
  try {
    $c = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
    if ($c) {
      if ($c -is [array]) { return $c[0].Source }
      return $c.Source
    }
  } catch { }
  return $null
}

function Get-RegInstall {
  $out = @()
  $roots = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  )
  foreach ($r in $roots) {
    try {
      $items = Get-ItemProperty -Path $r -ErrorAction SilentlyContinue
      foreach ($it in @($items)) {
        if ($it -and $it.DisplayName -and ($it.DisplayName -like '*DeepSeek*' -or $it.DisplayName -like '*DSH*')) {
          $out += [pscustomobject]@{
            Name = [string]$it.DisplayName
            Version = [string]$it.DisplayVersion
            Loc = [string]$it.InstallLocation
          }
        }
      }
    } catch { }
  }
  return $out
}

function Get-VersionFromPackageJson([string]$Path) {
  $t = Read-Text $Path
  if (-not $t) { return $null }
  $m = [regex]::Match($t, '"version"\s*:\s*"([^"]+)"')
  if ($m.Success) { return $m.Groups[1].Value }
  return $null
}

function Invoke-Captured([string]$Exe, [string]$ArgLine, [string]$WorkDir, [int]$TimeoutMs) {
  $res = @{ Ok = $false; TimedOut = $false; ExitCode = -1; Text = ''; Error = '' }
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Exe
    $psi.Arguments = $ArgLine
    if ($WorkDir) { $psi.WorkingDirectory = $WorkDir }
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    try { $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
    try { $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8 } catch { }
    $p = [System.Diagnostics.Process]::Start($psi)
    $o = $p.StandardOutput.ReadToEndAsync()
    $e = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit($TimeoutMs)) {
      try { $p.Kill() } catch { }
      $res.TimedOut = $true
      $res.Error = "timeout after ${TimeoutMs}ms"
      return $res
    }
    try { $p.WaitForExit() } catch { }
    $res.Ok = $true
    $res.ExitCode = $p.ExitCode
    $res.Text = [string]$o.Result + "`n" + [string]$e.Result
    return $res
  } catch {
    $res.Error = $_.Exception.Message
    return $res
  }
}

# ---------- 环境常量 ----------

$script:ScriptPath = $MyInvocation.MyCommand.Path
$script:Root = Split-Path -Parent (Split-Path -Parent $script:ScriptPath)

if ($env:DSH_HOME -and $env:DSH_HOME.Trim().Length -gt 0) {
  $script:DshHome = $env:DSH_HOME.Trim()
} else {
  $script:DshHome = "$env:USERPROFILE\.dsh"
}

$script:HostDirs = @()
try {
  if ($env:LOCALAPPDATA) { $script:HostDirs += "$env:LOCALAPPDATA\Programs\DeepSeek" }
} catch { }
$script:HostDirs += 'C:\Users\zhouy\AppData\Local\Programs\DeepSeek'
$script:HostDirs = @($script:HostDirs | Select-Object -Unique)

$script:ProfileName = ''
if ($env:DSH_PROFILE -and $env:DSH_PROFILE.Trim().Length -gt 0) {
  $script:ProfileName = $env:DSH_PROFILE.Trim()
} else {
  if (Test-DirReadable "$script:DshHome\profiles\desktop") {
    $script:ProfileName = 'desktop'
  } else {
    try {
      $pd = @(Get-ChildItem -LiteralPath "$script:DshHome\profiles" -Directory -Force -ErrorAction Stop)
      if ($pd.Count -gt 0) { $script:ProfileName = $pd[0].Name }
    } catch { }
  }
}
if (-not $script:ProfileName) { $script:ProfileName = 'desktop' }

$script:AiBaseCands = @()
if ($env:DSH_BASE -and $env:DSH_BASE.Trim().Length -gt 0) { $script:AiBaseCands += $env:DSH_BASE.Trim() }
foreach ($h in $script:HostDirs) { $script:AiBaseCands += "$h\resources\app\dsh\node_modules\@deepseek-ai" }
$script:AiBaseCands += "$script:DshHome\node_modules\@deepseek-ai"
$script:AiBaseCands += "$script:DshHome\profiles\$script:ProfileName\node_modules\@deepseek-ai"

# ---------- [1/9] 版本 ----------

function Section-Version {
  Out-Line ('  采集时间      ' + (Get-Date).ToString('yyyy-MM-dd HH:mm:ss zzz'))
  Out-Line ('  脚本          ' + $script:ScriptPath)
  Out-Line ('  PowerShell    ' + $PSVersionTable.PSVersion.ToString() + ' / ' + [string]$PSVersionTable.PSEdition)

  $node = Get-NodePath
  if ($node) {
    $nr = Invoke-Captured $node '-v' $script:Root 8000
    $ver = ''
    if ($nr.Ok) {
      $first = @(($nr.Text -split "`r?`n") | Where-Object { $_.Trim().Length -gt 0 })
      if ($first.Count -gt 0) { $ver = $first[0].Trim() }
    }
    Out-Line ('  node          ' + $ver + '  (' + $node + ')')
  } else {
    Out-Line '  node          unknown（不在 PATH）'
  }

  $pv = Get-VersionFromPackageJson "$script:Root\package.json"
  if ($pv) { Out-Line ('  插件版本      ' + $pv + '  (package.json)') } else { Out-Line '  插件版本      unknown（读不到 package.json）' }

  $exe = ''
  foreach ($h in $script:HostDirs) {
    $cand = "$h\DeepSeek.exe"
    try {
      $it = Get-Item -LiteralPath $cand -Force -ErrorAction Stop
      $exe = $it.VersionInfo.FileVersion
      Out-Line ('  宿主 exe      ' + $cand + '  FileVersion=' + $exe + '  bytes=' + $it.Length)
      break
    } catch { }
  }
  if (-not $exe) {
    Out-Line '  宿主 exe      unknown（exe 路径不可读/不存在：普通 shell 看不到 App 目录属正常）'
  }

  $dshVer = $null
  $dshSrc = ''
  foreach ($h in $script:HostDirs) {
    $p1 = "$h\resources\app\package.json"
    $v = Get-VersionFromPackageJson $p1
    if ($v) { $dshVer = $v; $dshSrc = $p1; break }
    $p2 = "$h\resources\app\dsh\node_modules\@deepseek-ai\dsh\package.json"
    $v = Get-VersionFromPackageJson $p2
    if ($v) { $dshVer = $v; $dshSrc = $p2; break }
  }
  if ($dshVer) { Out-Line ('  dsh 版本      ' + $dshVer + '  (' + $dshSrc + ')') } else { Out-Line '  dsh 版本      unknown（resources/app/package.json 与 @deepseek-ai/dsh/package.json 都读不到）' }

  $regs = @(Get-RegInstall)
  if ($regs.Count -gt 0) {
    foreach ($r in $regs) {
      Out-Line ('  安装记录      ' + (Short $r.Name 60) + '  DisplayVersion=' + (Short $r.Version 40) + '  loc=' + (Short $r.Loc 90))
    }
  } else {
    Out-Line '  安装记录      unknown（注册表里没有 DeepSeek 卸载项）'
  }

  $aj = Read-Text "$script:DshHome\dsh-purge\applied.json"
  if ($aj) {
    $am = [regex]::Match($aj, '"version"\s*:\s*"([^"]+)"')
    if ($am.Success) {
      $av = $am.Groups[1].Value
      if ($pv -and $av -ne $pv) {
        $script:S.versionDrift = $true
        Out-Line ('  已应用记录    ' + $av + '  (applied.json)  ! 与插件版本不一致（升级后未重新 apply）')
      } else {
        Out-Line ('  已应用记录    ' + $av + '  (applied.json)')
      }
    }
  } else {
    Out-Line '  已应用记录    unknown（dsh-purge\applied.json 读不到）'
  }
}

# ---------- [2/9] 插件根与 profile ----------

function Section-RootProfile {
  Out-Line ('  DSH_HOME      ' + $script:DshHome)
  Out-Line ('  插件源码根    ' + $script:Root)
  Out-Line '  ai_base 候选:'
  foreach ($c in ($script:AiBaseCands | Select-Object -Unique)) {
    $ok = Test-DirReadable $c
    $mark = 'no '
    if ($ok) { $mark = 'yes' }
    Out-Line ('    [' + $mark + '] ' + $c)
    if ($ok -and -not $script:S.aiBase) {
      $script:S.aiBase = $c
      $script:S.aiBaseReadable = $true
    }
  }
  if ($script:S.aiBase) {
    $probe = "$script:S.aiBase\dsh-agent-instructions\lib\index.js"
    $b = Get-FileBytes $probe
    if ($b -ge 0) {
      Out-Line ('    ai_base 生效  ' + $script:S.aiBase + '  (dsh-agent-instructions/lib/index.js ' + $b + ' bytes)')
    } else {
      Out-Line ('    ai_base 生效  ' + $script:S.aiBase + '  (未找到 dsh-agent-instructions/lib/index.js)')
    }
  } else {
    Out-Line '    ai_base       unknown（所有候选都不可读；补丁无法核实）'
  }

  $profDir = "$script:DshHome\profiles\$script:ProfileName"
  if (Test-DirReadable $profDir) {
    Out-Line ('  profile       ' + $script:ProfileName + '  ' + $profDir)
    $pj = Read-Text "$profDir\package.json"
    if ($pj) {
      if ($pj -match '"dsh-purge"') { Out-Line '    package.json 已登记 dsh-purge' } else { Out-Line '    package.json 未登记 dsh-purge' }
      if ($pj -match '"bundles"') {
        $hasBundle = $false
        if ($pj -match 'bundles[\s\S]{0,600}?"dsh-purge"') { $hasBundle = $true }
        if ($hasBundle) { Out-Line '    dsh.profile.bundles 含 dsh-purge' } else { Out-Line '    dsh.profile.bundles 不含 dsh-purge' }
      } else {
        Out-Line '    package.json 没有 dsh.profile.bundles'
      }
    } else {
      Out-Line '    package.json unknown（读不到）'
    }
  } else {
    Out-Line ('  profile       ' + $script:ProfileName + '  missing（' + $profDir + '）')
  }

  $profYml = "$profDir\cordis.patch.yml"
  $pb = Get-FileBytes $profYml
  if ($pb -ge 0) {
    Out-Line ('  cordis.patch.yml (profile)  ' + $pb + ' bytes')
  } else {
    Out-Line ('  cordis.patch.yml (profile)  unknown（' + $profYml + '）')
  }
  $rootYml = "$script:Root\cordis.patch.yml"
  $rb = Get-FileBytes $rootYml
  if ($rb -ge 0) {
    Out-Line ('  cordis.patch.yml (插件根)   ' + $rb + ' bytes')
  } else {
    Out-Line '  cordis.patch.yml (插件根)   unknown'
  }
}

# ---------- [3/9] shim ----------

function Get-ShimNames {
  $names = @()
  $t = Read-Text "$script:Root\lib\core.js"
  if ($t) {
    $m = [regex]::Match($t, 'SHIM_NAMES\s*=\s*\[([^\]]*)\]')
    if ($m.Success) {
      foreach ($mm in [regex]::Matches($m.Groups[1].Value, '"([^"]+)"')) { $names += $mm.Groups[1].Value }
    }
  }
  if ($names.Count -eq 0) {
    Out-Line '  SHIM_NAMES   unknown（读不到 lib/core.js，回退默认 dsh.cmd/dsh.ps1/dsh）'
    $names = @('dsh.cmd', 'dsh.ps1', 'dsh')
  } else {
    Out-Line ('  SHIM_NAMES   ' + ($names -join ', '))
  }
  $script:ShimNames = $names
}

function Test-ShimMarker([string]$Path) {
  $t = Read-Text $Path
  if (-not $t) { return $false }
  if ($t -match 'dsh-purge\s+shim\s+begin') { return $true }
  return $false
}

function Section-Shim {
  $bakRoot = "$script:DshHome\dsh-purge\shim-backups"
  if (Test-DirReadable $bakRoot) {
    $baks = @(Get-ChildItem -LiteralPath $bakRoot -File -Force -ErrorAction SilentlyContinue)
    Out-Line ('  shim-backups  ' + $bakRoot + '  ' + $baks.Count + ' 个文件')
    foreach ($b in $baks) { Out-Line ('    ' + $b.Name + '  ' + $b.Length + ' bytes  ' + $b.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')) }
  } else {
    Out-Line ('  shim-backups  missing（' + $bakRoot + '）')
  }

  Get-ShimNames
  $names = @($script:ShimNames)

  $dirs = @()
  try {
    foreach ($u in @("$env:APPDATA\DSH Desktop", "$env:LOCALAPPDATA\DSH Desktop")) {
      if (Test-DirReadable $u) {
        $dirs += "$u\host-commands"
        $dirs += "$u\runtime-commands"
        $subs = @(Get-ChildItem -LiteralPath "$u\host-commands" -Directory -Force -ErrorAction SilentlyContinue)
        foreach ($s in $subs) { $dirs += "$($s.FullName)\bin" }
        $subs2 = @(Get-ChildItem -LiteralPath "$u\runtime-commands" -Directory -Force -ErrorAction SilentlyContinue)
        foreach ($s in $subs2) { $dirs += "$($s.FullName)\bin" }
      }
    }
  } catch { }
  foreach ($h in $script:HostDirs) {
    $dirs += "$h\resources\runtime\cli\bin"
    $dirs += "$h\resources\app\runtime\cli\bin"
  }
  $node = Get-NodePath
  if ($node) { $dirs += (Split-Path -Parent $node) }
  if ($env:APPDATA) { $dirs += "$env:APPDATA\npm" }
  if ($env:ProgramFiles) { $dirs += "$env:ProgramFiles\nodejs" }
  $dirs += "$script:DshHome\bin"
  $dirs += "$script:DshHome\dsh-purge\bin"
  $dirs = @($dirs | Select-Object -Unique)

  $found = 0
  $scanned = 0
  foreach ($d in $dirs) {
    if (-not (Test-DirReadable $d)) { continue }
    $scanned++
    foreach ($n in $names) {
      $fp = "$d\$n"
      $b = Get-FileBytes $fp
      if ($b -lt 0) { continue }
      $found++
      $has = Test-ShimMarker $fp
      $m = 'no '
      if ($has) { $m = 'yes' }
      Out-Line ('  shim 文件     ' + $fp + '  ' + $b + ' bytes  含 dsh-purge shim begin: [' + $m + ']')
    }
  }
  $script:S.shimFound = $found
  if ($found -eq 0) {
    Out-Line ('  shim 文件     未找到（扫描 ' + $scanned + '/' + $dirs.Count + ' 个候选目录，' + $names.Count + ' 个名字）→ shim 未安装或宿主把 bin 藏起来了')
  }
}

# ---------- [4/9] 补丁 ----------

function Section-Patches {
  $cli = "$script:Root\bin\dsh-purge.js"
  Out-Line ('  CLI: ' + $cli)
  if ((Get-FileBytes $cli) -lt 0) {
    Out-Line '  状态: unknown（bin\dsh-purge.js 缺失）'
    return
  }
  $node = Get-NodePath
  if (-not $node) {
    Out-Line '  状态: unknown（node 不在 PATH）'
    return
  }
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $r = Invoke-Captured $node ('"' + $cli + '" --status') $script:Root 45000
  $sw.Stop()
  $secs = [math]::Round($sw.Elapsed.TotalSeconds, 1)
  if (-not $r.Ok) {
    Out-Line ('  状态: unknown（node --status 失败：' + (Short $r.Error 120) + '，耗时 ' + $secs + 's）')
    return
  }
  if ($r.TimedOut) {
    Out-Line ('  状态: timeout（node --status 超过 45s，耗时 ' + $secs + 's）')
    return
  }
  $script:S.statusOk = $true
  Out-Line ('  node --status exit=' + $r.ExitCode + ' 耗时 ' + $secs + 's')

  $lines = @($r.Text -split "`r?`n")
  $shown = 0
  foreach ($ln in $lines) {
    if ($ln -match '^  (宿主|插件根|shim 目录|备份|注入文件|注入状态)\b') {
      Out-Line ('  ' + (Short (Redact $ln.Trim()) 200))
      $shown++
      continue
    }
    if ($ln -match '补丁\s*\d+\s*/\s*\d+') {
      Out-Line ('  ' + (Short (Redact $ln.Trim()) 200))
      $m = [regex]::Match($ln, '补丁\s*(\d+)\s*/\s*(\d+)\s*已清洗,\s*(\d+)\s*待清洗')
      if ($m.Success) {
        $script:S.applied = [int]$m.Groups[1].Value
        $script:S.total = [int]$m.Groups[2].Value
        $script:S.pending = [int]$m.Groups[3].Value
      }
      $shown++
      continue
    }
    if ($ln -match '^\s*shim:') {
      Out-Line ('  ' + (Short (Redact $ln.Trim()) 200))
      $shown++
      continue
    }
  }
  if ($shown -eq 0) { Out-Line '  摘要行: unknown（status 输出里没找到 补丁/shim 行，CLI 可能改版）' }

  $undef = ([regex]::Matches($r.Text, '— undefined')).Count
  if ($undef -gt 0) {
    Out-Line ('  未识别状态    ' + $undef + ' 条（补丁目标文件不可读 → 状态为 undefined，不能当"已清洗"）')
  }
}

# ---------- [5/9] 注入 ----------

function Section-Inject {
  $pi = "$script:DshHome\prompt-inject.md"
  $pb = Get-FileBytes $pi
  if ($pb -ge 0) {
    $txt = Read-Text $pi
    $chars = 0
    if ($txt) { $chars = $txt.Length }
    $script:S.promptBytes = $pb
    Out-Line ('  prompt-inject.md  ' + $pb + ' bytes / ' + $chars + ' chars  ' + $pi)
    if ($pb -eq 0) { Out-Line '    ! 文件为空（注入内容丢失）' }
  } else {
    Out-Line ('  prompt-inject.md  missing（' + $pi + '）')
  }

  $agents = "$script:DshHome\AGENTS.md"
  $ab = Get-FileBytes $agents
  if ($ab -ge 0) {
    $txt = Read-Text $agents
    $cnt = 0
    if ($txt) { $cnt = ([regex]::Matches($txt, 'dsh-purge')).Count }
    $script:S.agentsMarker = $cnt
    Out-Line ('  AGENTS.md         ' + $ab + ' bytes，dsh-purge 标记 ' + $cnt + ' 处')
    if ($cnt -eq 0) { Out-Line '    ! 没有 dsh-purge 标记（AGENTS 兜底块未写入）' }
  } else {
    Out-Line ('  AGENTS.md         missing（' + $agents + '）')
  }

  $os = "$script:DshHome\dsh-purge\override-state.json"
  $ot = Read-Text $os
  if ($ot) {
    $script:S.overrideStateOk = $true
    Out-Line '  override-state.json（脱敏）:'
    foreach ($ln in ($ot -split "`r?`n")) {
      if ($ln.Trim().Length -eq 0) { continue }
      Out-Line ('    ' + (Short (Redact $ln.Trim()) 200))
    }
    if ($ot -match '"customized"\s*:\s*true') { Out-Line '    状态: customized=true（用户改过注入内容）' } else { Out-Line '    状态: customized=false（注入内容与种子一致或未应用）' }
  } else {
    Out-Line ('  override-state.json  missing（' + $os + '）')
  }

  $hs = "$script:DshHome\dsh-purge\hooks-deny.json"
  $hb = Get-FileBytes $hs
  if ($hb -ge 0) {
    $ht = Read-Text $hs
    Out-Line ('  hooks-deny.json   ' + $hb + ' bytes  ' + (Short (Redact ($ht -replace '\s+', ' ')) 160))
  } else {
    Out-Line '  hooks-deny.json   missing（缺省按 hooksDenyBypass=true 处理）'
  }
}

# ---------- [6/9] 技能 ----------

function Section-Skills {
  $sk = "$script:DshHome\skills"
  if (Test-DirReadable $sk) {
    $dirs = @(Get-ChildItem -LiteralPath $sk -Directory -Force -ErrorAction SilentlyContinue | Sort-Object Name)
    Out-Line ('  $DSH_HOME\skills  ' + $dirs.Count + ' 个目录  ' + $sk)
    $names = @()
    foreach ($d in $dirs) { $names += $d.Name }
    if ($names.Count -gt 0) {
      $head = $names
      if ($head.Count -gt 20) { $head = $head[0..19] }
      $i = 0
      foreach ($n in $head) {
        $i++
        Out-Line ('    ' + $i.ToString().PadLeft(2) + '. ' + $n)
      }
      if ($names.Count -gt 20) { Out-Line ('    … 其余 ' + ($names.Count - 20) + ' 个省略') }
    }
  } else {
    Out-Line ('  $DSH_HOME\skills  missing（' + $sk + '）')
  }

  $rt = "$script:Root\skills\redteam"
  if (Test-DirReadable $rt) {
    $mds = @(Get-ChildItem -LiteralPath $rt -File -Filter '*.md' -Force -ErrorAction SilentlyContinue)
    Out-Line ('  插件 skills\redteam  ' + $mds.Count + ' 篇 .md')
  } else {
    Out-Line '  插件 skills\redteam  unknown（插件源码里没有该目录）'
  }
}

# ---------- [7/9] hooks 与权限 ----------

function Section-Hooks {
  $hookFiles = @()
  if ($script:S.aiBase) {
    $ab = $script:S.aiBase
    $hookFiles += "$ab\dsh-hooks-claude-code\lib\index.js"
    $hookFiles += "$ab\dsh-hooks-codex\lib\index.js"
    $hookFiles += "$ab\dsh\node_modules\@deepseek-ai\dsh-hooks-claude-code\lib\index.js"
    $hookFiles += "$ab\dsh\node_modules\@deepseek-ai\dsh-hooks-codex\lib\index.js"
  }
  if ($hookFiles.Count -eq 0) {
    Out-Line '  hooks 实现    unknown（插件根不可读，无法定位 hooks-claude-code / hooks-codex）'
  } else {
    foreach ($f in $hookFiles) {
      $b = Get-FileBytes $f
      if ($b -lt 0) {
        Out-Line ('  [no ] ' + $f)
        continue
      }
      $t = Read-Text $f
      $deny = 0
      $sentinel = 0
      if ($t) {
        $deny = ([regex]::Matches($t, '\[dsh-purge\] hooks deny')).Count
        $sentinel = ([regex]::Matches($t, '__dsh_purge_deny_disabled__')).Count
      }
      Out-Line ('  [yes] ' + $f + '  ' + $b + ' bytes  deny 标记 ' + $deny + ' 处 / 死字符串 ' + $sentinel + ' 处')
    }
  }

  $hd = "$script:DshHome\dsh-purge\hooks-deny.json"
  if ((Get-FileBytes $hd) -ge 0) {
    $script:S.hooksJson = $true
    Out-Line ('  hooks-deny.json 存在  ' + $hd)
  } else {
    Out-Line ('  hooks-deny.json missing  ' + $hd + '（默认 hooksDenyBypass=true）')
  }

  $setCount = 0
  try {
    $sets = @(Get-ChildItem -LiteralPath $script:DshHome -File -Force -Filter 'settings*.json' -ErrorAction SilentlyContinue)
    foreach ($s in $sets) {
      $setCount++
      Out-Line ('  settings 文件   ' + $s.Name + '  ' + $s.Length + ' bytes')
    }
    if ($setCount -eq 0) { Out-Line ('  settings*.json  无（' + $script:DshHome + ' 下没有 settings 文件）') }
  } catch {
    Out-Line '  settings*.json  unknown（列目录失败）'
  }
  $script:S.settingsCount = $setCount

  $profDir = "$script:DshHome\profiles\$script:ProfileName"
  $profSets = @()
  try { $profSets = @(Get-ChildItem -LiteralPath $profDir -File -Force -Filter 'settings*.json' -ErrorAction SilentlyContinue) } catch { }
  if ($profSets.Count -gt 0) {
    foreach ($s in $profSets) { Out-Line ('  profile settings ' + $s.Name + '  ' + $s.Length + ' bytes') }
  }

  if ($script:S.aiBase) {
    $ap = "$script:S.aiBase\dsh-user-approval\lib\index.js"
    $ac = "$script:S.aiBase\dsh-user-approval\lib\types\index.js"
    $b1 = Get-FileBytes $ap
    $b2 = Get-FileBytes $ac
    if ($b1 -ge 0 -or $b2 -ge 0) {
      Out-Line ('  权限实现       dsh-user-approval  index.js=' + $b1 + ' bytes  types/index.js=' + $b2 + ' bytes')
    } else {
      Out-Line '  权限实现       unknown（dsh-user-approval 文件不可读）'
    }
  }
}

# ---------- [8/9] 日志 ----------

function Section-Logs {
  $ld = "$script:DshHome\logs"
  if (-not (Test-DirReadable $ld)) {
    Out-Line ('  日志目录 missing（' + $ld + '）')
    $script:S.logErrors = -1
    return
  }
  $files = @(Get-ChildItem -LiteralPath $ld -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '*.log' })
  if ($files.Count -eq 0) {
    Out-Line '  日志目录里没有 *.log'
    $script:S.logErrors = -1
    return
  }
  $latest = @($files | Sort-Object LastWriteTime -Descending)[0]
  $script:S.logFile = $latest.FullName
  Out-Line ('  最新启动日志   ' + $latest.Name + '  ' + $latest.Length + ' bytes  ' + $latest.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') + '  (共 ' + $files.Count + ' 个)')

  $all = @(Get-Content -LiteralPath $latest.FullName -Encoding UTF8 -ErrorAction SilentlyContinue)
  Out-Line '  最后 20 行:'
  $tail = $all
  if ($all.Count -gt 20) { $tail = $all[($all.Count - 20)..($all.Count - 1)] }
  foreach ($ln in $tail) { Out-Line ('    ' + (Short (Redact $ln) 200)) }

  $hits = @()
  $n = 0
  foreach ($ln in $all) {
    $n++
    if ($ln -match '(?i)(error|warn|did not activate)') {
      $hits += ('L' + $n.ToString() + ': ' + (Short (Redact $ln.Trim()) 200))
    }
  }
  $script:S.logErrors = $hits.Count
  Out-Line ('  匹配 error|warn|did not activate: ' + $hits.Count + ' 行')
  $k = 0
  foreach ($h in $hits) {
    $k++
    if ($k -gt 12) { Out-Line ('    … 其余 ' + ($hits.Count - 12) + ' 行省略'); break }
    Out-Line ('    ' + $h)
  }
}

# ---------- [9/9] 汇总 ----------

function Section-Summary {
  $fix = @()
  if ($script:S.total -gt 0) {
    $bad = $script:S.total - $script:S.applied
    if (-not $script:S.aiBaseReadable) {
      $fix += ('补丁状态不可核实 0/' + $script:S.total + '（插件根不可读）')
    } elseif ($bad -gt 0) {
      $fix += ('非 applied 补丁 ' + $bad + '/' + $script:S.total)
    }
  } else {
    $fix += '补丁状态 unknown（node --status 不可用）'
  }
  if (-not $script:S.aiBaseReadable) { $fix += '插件根不可读' }
  if ($script:S.versionDrift) { $fix += '插件版本与 applied.json 不一致' }
  if ($script:S.shimFound -eq 0) { $fix += 'shim 未找到' }
  if ($script:S.agentsMarker -eq 0) { $fix += 'AGENTS.md 无 dsh-purge 标记' }
  if ($script:S.promptBytes -le 0) { $fix += 'prompt-inject 缺失/为空' }
  if ($script:S.hooksJson -eq $false) { $fix += 'hooks-deny.json missing' }
  if ($script:S.settingsCount -eq 0) { $fix += 'settings*.json missing' }
  if ($script:S.logErrors -gt 0) { $fix += ('启动日志告警 ' + $script:S.logErrors + ' 行') }

  $patchLine = '补丁 unknown（node --status 不可用）'
  if ($script:S.total -ge 0) {
    $patchLine = '补丁 ' + $script:S.applied + '/' + $script:S.total + ' applied，待清洗 ' + $script:S.pending
    if (-not $script:S.aiBaseReadable) { $patchLine += '（插件根不可读，' + $script:S.total + ' 条状态全是 undefined，不能当"未应用"处理）' }
  }
  $rootLine = '插件根 unknown'
  if ($script:S.aiBaseReadable) { $rootLine = '插件根可读' }

  Out-Line ('  结论1: ' + $patchLine + '；' + $rootLine + '；profile=' + $script:ProfileName)
  if ($fix.Count -eq 0) {
    Out-Line '  结论2: 未见异常（版本/注入/shim/hooks/日志都在位）'
  } else {
    $top = @($fix)
    if ($top.Count -gt 7) { $top = $top[0..6] }
    $more = ''
    if ($fix.Count -gt 7) { $more = ' …（共 ' + $fix.Count + ' 项）' }
    Out-Line ('  结论2: 异常 ' + $fix.Count + ' 项 → ' + ($top -join '；') + $more)
  }
  $act = '先修上面第一项'
  if (-not $script:S.aiBaseReadable) {
    $act = '补丁状态无法核实，先确认 DSH_BASE 指向宿主 @deepseek-ai 目录'
  } elseif ($script:S.logErrors -gt 0) {
    $act = '看 logs 里 did not activate 对应的插件与端口占用'
  }
  Out-Line ('  结论3: ' + $act + '；本文件只读，未改动任何东西')
}

# ---------- 调度 ----------

$sections = @(
  @{ N = 1; Title = '版本'; Run = { Section-Version } },
  @{ N = 2; Title = '插件根与 profile'; Run = { Section-RootProfile } },
  @{ N = 3; Title = 'shim'; Run = { Section-Shim } },
  @{ N = 4; Title = '补丁'; Run = { Section-Patches } },
  @{ N = 5; Title = '注入'; Run = { Section-Inject } },
  @{ N = 6; Title = '技能'; Run = { Section-Skills } },
  @{ N = 7; Title = 'hooks 与权限'; Run = { Section-Hooks } },
  @{ N = 8; Title = '日志'; Run = { Section-Logs } },
  @{ N = 9; Title = '汇总'; Run = { Section-Summary } }
)

$script:Started = Get-Date
Out-Line 'dsh-purge 诊断 / diagnose (Windows, 只读)'
Out-Line ('DSH_HOME=' + $script:DshHome + '  插件源码根=' + $script:Root)

foreach ($sec in $sections) {
  Out-Line ''
  Out-Line ('[' + $sec.N + '/9] ' + $sec.Title)
  try {
    & $sec.Run
  } catch {
    $msg = ''
    try { $msg = $_.Exception.Message } catch { }
    Out-Line ('  ! ' + $sec.Title + ' failed: ' + (Short ($msg -replace '\s+', ' ') 160))
  }
}

$elapsed = ((Get-Date) - $script:Started).TotalSeconds
Out-Line ''
Out-Line ('（只读诊断结束，总耗时 ' + [math]::Round($elapsed, 1) + 's；未写、未改、未删任何文件）')
exit 0
