# Sets up the Moorage Next server and its Windows build service from its newest release, as
# independent background tasks (MOORAGE.md, Releases). Run it again to repair the setup, or pass
# -UninstallBuilds to remove the build service, shims, and PATH entry. Needs only Windows
# PowerShell 5.1 and Tailscale, and no administrator rights.
#
#   powershell -ExecutionPolicy Bypass -File install-windows.ps1
#   powershell -ExecutionPolicy Bypass -File install-windows.ps1 -UninstallBuilds
#
# The first version of this script set up a server that could not update itself. That setup is moved
# over: its data and link stay, a backup is made first, and it comes back if the new one does not start.
param(
  [switch] $UninstallBuilds,
  [switch] $BuildsOnly,
  [string] $RootDir = "",
  [string] $BuildsTaskName = "Moorage Next Builds",
  [string] $PathRegistryKey = "HKCU:\Environment",
  [string] $ReleaseDir = "",
  [string] $ReleaseVersion = "",
  [switch] $SkipStartBuildsTask,
  [switch] $DisableBuildsTask,
  [switch] $SkipBroadcast
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$repository = "herki18/moorage-next"
$port = 3790
$tailnetPort = 9450
$oldTask = "Moorage Next"
$root = if ($RootDir) { $RootDir } else { Join-Path $env:LOCALAPPDATA "MoorageNext" }
$t3Home = Join-Path $root "home"
$userdata = Join-Path $t3Home "userdata"
$versions = Join-Path $t3Home "runtime\versions"
$buildsRuntime = Join-Path $t3Home "runtime\builds"
$buildsBin = Join-Path $buildsRuntime "bin"
$buildsLog = Join-Path $userdata "logs\build-service.log"
$buildsTaskXml = Join-Path $buildsRuntime "moorage-next-builds-task.xml"
$backup = Join-Path $root ("backup-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
$system32 = Join-Path $env:SystemRoot "System32"
$schtasks = Join-Path $system32 "schtasks.exe"
$conhost = Join-Path $system32 "conhost.exe"

function Fail([string] $message) {
  Write-Host "Moorage Next: $message" -ForegroundColor Red
  exit 1
}

# Under Windows PowerShell 5.1 with $ErrorActionPreference = "Stop", any stderr line from a native
# executable throws even with 2>$null; capture output under Continue and inspect $LASTEXITCODE.
function Invoke-NativeQuiet([string] $exe, [string[]] $arguments) {
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $output = @(& $exe @arguments 2>&1 | ForEach-Object { $_.ToString() })
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevPref
  }
  return [PSCustomObject]@{
    ExitCode = $code
    Output   = $output
  }
}

function Write-BuildsInstalledNote {
  $escapedBuildsBin = $buildsBin.Replace("'", "''")
  Write-Host "Build service ($BuildsTaskName) is enabled with shims in $buildsBin." -ForegroundColor Green
  Write-Host "On Windows, agents' cargo and dotnet builds and your own terminal cargo commands go through the queue."
  Write-Host "Your own terminal dotnet commands do not, because the machine PATH (C:\Program Files\dotnet\) comes before the user PATH."
  Write-Host "To queue your own terminal dotnet commands too, run this once in an Administrator PowerShell (then open a new terminal):"
  Write-Host "  `$k = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control\Session Manager\Environment', `$true); `$p = `$k.GetValue('Path', '', 'DoNotExpandEnvironmentNames'); `$k.SetValue('Path', '$escapedBuildsBin;' + `$p, 'ExpandString'); `$k.Dispose()"
}

# Only the server's own programs: projects, worktrees, and runtime\builds run programs too.
function Get-OwnProcesses {
  $folders = @((Join-Path $root "releases"), $versions) | ForEach-Object { $_ + "\" }
  @(Get-Process -Name "t3", "t3-resource-monitor" -ErrorAction SilentlyContinue | Where-Object {
      $path = $_.Path
      $path -and ($folders | Where-Object { $path.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) })
    })
}

# Only processes launched from runtime\builds (never the server under runtime\versions).
function Get-BuildsProcesses {
  $prefix = $buildsRuntime.TrimEnd('\') + "\"
  @(Get-Process -Name "t3", "t3-build-shim" -ErrorAction SilentlyContinue | Where-Object {
      $path = $_.Path
      $path -and $path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
    })
}

function Wait-Stopped {
  # A server shuts down by itself once its console is closed.
  for ($i = 0; $i -lt 40 -and (Get-OwnProcesses).Count -gt 0; $i++) { Start-Sleep -Seconds 1 }
  Get-OwnProcesses | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 1
}

function Wait-BuildsStopped {
  for ($i = 0; $i -lt 20 -and (Get-BuildsProcesses).Count -gt 0; $i++) { Start-Sleep -Seconds 1 }
  Get-BuildsProcesses | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 1
}

function Test-Answers {
  for ($i = 0; $i -lt 45; $i++) {
    try {
      Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri "http://127.0.0.1:$port/" | Out-Null
      return $true
    } catch { Start-Sleep -Seconds 2 }
  }
  return $false
}

function Escape-XmlText([string] $value) {
  return $value.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;")
}

function Quote-WinArg([string] $value) {
  return '"' + ($value -replace '(\\+)$', '$1$1') + '"'
}

function Normalize-PathEntry([string] $entry) {
  $normalized = $entry.Trim().Replace('/', '\').ToLowerInvariant()
  while ($normalized.Length -gt 1 -and $normalized.EndsWith('\') -and -not ($normalized.Length -eq 3 -and $normalized[1] -eq ':')) {
    $normalized = $normalized.Substring(0, $normalized.Length - 1)
  }
  return $normalized
}

function Broadcast-EnvironmentChange {
  if ($SkipBroadcast) { return }
  try {
    if (-not ("MoorageNativeEnvBroadcast" -as [type])) {
      Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class MoorageNativeEnvBroadcast {
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr SendMessageTimeoutW(
    IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam,
    uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
}
"@
    }
    $result = [UIntPtr]::Zero
    [void][MoorageNativeEnvBroadcast]::SendMessageTimeoutW(
      [IntPtr]0xffff, 0x001a, [UIntPtr]::Zero, "Environment", 0x0002, 5000, [ref]$result
    )
  } catch {
    # Non-fatal: new login sessions still pick up HKCU\Environment.
  }
}

function Get-RegistrySubKey([string] $regPath) {
  if ($regPath -match '^HKCU:\\(.+)$') {
    return $Matches[1]
  }
  throw "Unsupported PathRegistryKey '$regPath'; expected HKCU:\..."
}

function Update-UserPath([string] $action, [string] $binDir) {
  $subKey = Get-RegistrySubKey $PathRegistryKey
  $key = if ($action -eq "upsert") {
    [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($subKey)
  } else {
    [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($subKey, $true)
  }
  if ($null -eq $key) { return $false }

  try {
    # Preserve unexpanded REG_EXPAND_SZ variables like %USERPROFILE%\...
    $rawPath = $key.GetValue("Path", $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $existingKind = [Microsoft.Win32.RegistryValueKind]::ExpandString
    if ($null -ne $rawPath) {
      try { $existingKind = $key.GetValueKind("Path") } catch {}
    } else {
      $rawPath = ""
    }

    $targetKey = Normalize-PathEntry $binDir
    $entries = New-Object System.Collections.Generic.List[string]
    foreach ($part in ([string]$rawPath -split ';')) {
      $trimmed = $part.Trim()
      if ($trimmed.Length -eq 0) { continue }
      if ((Normalize-PathEntry $trimmed) -eq $targetKey) { continue }
      $entries.Add($trimmed)
    }

    if ($action -eq "upsert") {
      $nextEntries = @($binDir) + $entries.ToArray()
    } else {
      $nextEntries = $entries.ToArray()
    }
    $nextPath = $nextEntries -join ';'

    if ($nextPath -eq [string]$rawPath) {
      return $false
    }

    $writeKind = if ($existingKind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString -or $nextPath.Contains('%')) {
      [Microsoft.Win32.RegistryValueKind]::ExpandString
    } else {
      [Microsoft.Win32.RegistryValueKind]::String
    }
    $key.SetValue("Path", $nextPath, $writeKind)
    Broadcast-EnvironmentChange
    return $true
  } finally {
    $key.Dispose()
  }
}

function Sweep-OldBinaries([string] $dir) {
  if (-not (Test-Path $dir)) { return }
  Get-ChildItem -LiteralPath $dir -Filter ".old-*" -Force -ErrorAction SilentlyContinue | ForEach-Object {
    Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
  }
}

# Rename-then-copy lets a running Windows executable stay mapped while the new binary takes its path
# with a fresh file identity so SelfRestart picks it up once idle.
function Install-FileIfChanged([string] $src, [string] $dest, [string] $stagingDir) {
  $destDir = Split-Path -Parent $dest
  New-Item -ItemType Directory -Force -Path $destDir | Out-Null
  if (Test-Path -LiteralPath $dest) {
    $srcHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $src).Hash
    $destHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $dest).Hash
    if ($srcHash -eq $destHash) {
      return $false
    }
  }
  $leaf = Split-Path -Leaf $dest
  $staged = Join-Path $stagingDir ("$leaf." + [IO.Path]::GetRandomFileName())
  Copy-Item -LiteralPath $src -Destination $staged -Force
  if (Test-Path -LiteralPath $dest) {
    $oldPath = Join-Path $destDir (".old-$leaf.$PID." + [DateTime]::UtcNow.Ticks)
    Move-Item -LiteralPath $dest -Destination $oldPath -Force
    try {
      Move-Item -LiteralPath $staged -Destination $dest -Force
    } catch {
      Move-Item -LiteralPath $oldPath -Destination $dest -Force -ErrorAction SilentlyContinue
      throw
    }
    Remove-Item -LiteralPath $oldPath -Force -ErrorAction SilentlyContinue
  } else {
    Move-Item -LiteralPath $staged -Destination $dest -Force
  }
  return $true
}

function Write-TextIfChanged([string] $target, [string] $content, [System.Text.Encoding] $encoding) {
  $dir = Split-Path -Parent $target
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $desiredBytes = $encoding.GetPreamble() + $encoding.GetBytes($content)
  if (Test-Path -LiteralPath $target) {
    $existingBytes = [IO.File]::ReadAllBytes($target)
    if ($existingBytes.Length -eq $desiredBytes.Length) {
      $same = $true
      for ($i = 0; $i -lt $existingBytes.Length; $i++) {
        if ($existingBytes[$i] -ne $desiredBytes[$i]) { $same = $false; break }
      }
      if ($same) { return $false }
    }
  }
  $tmp = Join-Path $dir (".tmp-" + [IO.Path]::GetRandomFileName())
  try {
    [IO.File]::WriteAllBytes($tmp, $desiredBytes)
    if (Test-Path -LiteralPath $target) {
      Remove-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
    }
    Move-Item -LiteralPath $tmp -Destination $target -Force
    return $true
  } finally {
    if (Test-Path -LiteralPath $tmp) {
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
  }
}

function Render-BuildsTaskXml([string] $buildsT3Path, [string] $logPath) {
  $userId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $workDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { $t3Home }
  $taskArgs = (@($buildsT3Path, "build-service", "--log-file", $logPath) | ForEach-Object { Quote-WinArg $_ }) -join " "
  $enabledLines = if ($DisableBuildsTask) { @('    <Enabled>false</Enabled>') } else { @() }
  # conhost --headless hides the console window and reports exit 0 regardless of the child exit code,
  # so a 1-minute repeating TimeTrigger with IgnoreNew brings the service back after both crashes
  # and idle self-restarts on executable replacement (same pattern as the server boot task).
  return (@(
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">'
    '  <RegistrationInfo>'
    '    <Description>Moorage Next build service</Description>'
    '  </RegistrationInfo>'
    '  <Triggers>'
    '    <LogonTrigger>'
    "      <UserId>$(Escape-XmlText $userId)</UserId>"
    '    </LogonTrigger>'
    '    <TimeTrigger>'
    '      <StartBoundary>2000-01-01T00:00:00</StartBoundary>'
    '      <Repetition>'
    '        <Interval>PT1M</Interval>'
    '      </Repetition>'
    '    </TimeTrigger>'
    '  </Triggers>'
    '  <Principals>'
    '    <Principal id="Author">'
    "      <UserId>$(Escape-XmlText $userId)</UserId>"
    '      <LogonType>InteractiveToken</LogonType>'
    '      <RunLevel>LeastPrivilege</RunLevel>'
    '    </Principal>'
    '  </Principals>'
    '  <Settings>'
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>'
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>'
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>'
  ) + $enabledLines + @(
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>'
    '    <RestartOnFailure>'
    '      <Interval>PT1M</Interval>'
    '      <Count>3</Count>'
    '    </RestartOnFailure>'
    '    <Priority>5</Priority>'
    '  </Settings>'
    '  <Actions Context="Author">'
    '    <Exec>'
    "      <Command>$(Escape-XmlText $conhost)</Command>"
    "      <Arguments>--headless $(Escape-XmlText $taskArgs)</Arguments>"
    "      <WorkingDirectory>$(Escape-XmlText $workDir)</WorkingDirectory>"
    '    </Exec>'
    '  </Actions>'
    '</Task>'
    ''
  )) -join "`r`n"
}

function Install-Builds([string] $runtimeDir, [string] $ver) {
  $sourceT3 = Join-Path $runtimeDir "t3.exe"
  $sourceShim = Join-Path $runtimeDir "build-shim\t3-build-shim.exe"
  if (-not (Test-Path -LiteralPath $sourceT3)) { throw "Missing $sourceT3" }
  if (-not (Test-Path -LiteralPath $sourceShim)) { throw "Missing $sourceShim" }

  New-Item -ItemType Directory -Force -Path $buildsRuntime, $buildsBin, (Split-Path -Parent $buildsLog) | Out-Null

  Get-ChildItem -LiteralPath $buildsRuntime -Filter ".staging-*" -Force -ErrorAction SilentlyContinue | ForEach-Object {
    Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
  }
  Sweep-OldBinaries $buildsRuntime
  Sweep-OldBinaries $buildsBin

  $staging = Join-Path $buildsRuntime (".staging-" + [IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Force -Path $staging | Out-Null
  try {
    $buildsT3 = Join-Path $buildsRuntime "t3.exe"
    $buildsShim = Join-Path $buildsRuntime "t3-build-shim.exe"
    $cargoShim = Join-Path $buildsBin "cargo.exe"
    $dotnetShim = Join-Path $buildsBin "dotnet.exe"
    $cliWrapper = Join-Path $buildsBin "t3-build-service.cmd"
    $sentinel = Join-Path $buildsRuntime ".install-complete"

    [void](Install-FileIfChanged $sourceT3 $buildsT3 $staging)
    [void](Install-FileIfChanged $sourceShim $buildsShim $staging)
    [void](Install-FileIfChanged $sourceShim $cargoShim $staging)
    [void](Install-FileIfChanged $sourceShim $dotnetShim $staging)

    $wrapperContent = "@echo off`r`n`"%~dp0..\t3.exe`" build-service %*`r`n"
    [void](Write-TextIfChanged $cliWrapper $wrapperContent ([System.Text.UTF8Encoding]::new($false)))
    [void](Write-TextIfChanged $sentinel "$ver`n" ([System.Text.UTF8Encoding]::new($false)))

    [void](Update-UserPath "upsert" $buildsBin)

    $xmlContent = Render-BuildsTaskXml $buildsT3 $buildsLog
    $taskXmlChanged = Write-TextIfChanged $buildsTaskXml $xmlContent ([System.Text.UnicodeEncoding]::new($false, $true))

    $createRes = Invoke-NativeQuiet $schtasks @("/Create", "/XML", $buildsTaskXml, "/TN", $BuildsTaskName, "/F")
    if ($createRes.ExitCode -ne 0) {
      throw "schtasks /Create failed ($($createRes.ExitCode)): $($createRes.Output -join ' ')"
    }

    if (-not $SkipStartBuildsTask -and -not $DisableBuildsTask) {
      $task = Get-ScheduledTask -TaskName $BuildsTaskName -ErrorAction SilentlyContinue
      if ($null -eq $task -or $task.State -ne "Running") {
        $runRes = Invoke-NativeQuiet $schtasks @("/Run", "/TN", $BuildsTaskName)
        if ($runRes.ExitCode -ne 0) {
          throw "schtasks /Run failed ($($runRes.ExitCode)): $($runRes.Output -join ' ')"
        }
      } elseif ($taskXmlChanged) {
        $statusRes = Invoke-NativeQuiet $buildsT3 @("build-service", "queue", "status")
        if ($statusRes.ExitCode -eq 0 -and ($statusRes.Output -contains "running: 0") -and ($statusRes.Output -contains "waiting: 0")) {
          [void](Invoke-NativeQuiet $schtasks @("/End", "/TN", $BuildsTaskName))
          Wait-BuildsStopped
          $restartRes = Invoke-NativeQuiet $schtasks @("/Run", "/TN", $BuildsTaskName)
          if ($restartRes.ExitCode -ne 0) {
            throw "schtasks /Run failed ($($restartRes.ExitCode)): $($restartRes.Output -join ' ')"
          }
        } else {
          Write-Host "Moorage Next build service ($BuildsTaskName) task updated; left running while builds are active."
        }
      }
    }
  } finally {
    Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  }
}

function Uninstall-Builds {
  $task = Get-ScheduledTask -TaskName $BuildsTaskName -ErrorAction SilentlyContinue
  if ($null -ne $task) {
    Disable-ScheduledTask -TaskName $BuildsTaskName -ErrorAction SilentlyContinue | Out-Null
    Stop-ScheduledTask -TaskName $BuildsTaskName -ErrorAction SilentlyContinue
    Wait-BuildsStopped
    Unregister-ScheduledTask -TaskName $BuildsTaskName -Confirm:$false
  } else {
    Wait-BuildsStopped
  }

  [void](Update-UserPath "remove" $buildsBin)

  if (Test-Path -LiteralPath $buildsRuntime) {
    for ($attempt = 0; $attempt -lt 5; $attempt++) {
      try {
        Remove-Item -LiteralPath $buildsRuntime -Recurse -Force
        break
      } catch {
        if ($attempt -eq 4) {
          Write-Warning "Could not remove all files in $buildsRuntime ($($_.Exception.Message))."
        } else {
          Start-Sleep -Seconds 1
        }
      }
    }
  }

  $stateDir = if ($env:MOORAGE_BUILD_ROOT) { $env:MOORAGE_BUILD_ROOT } else { Join-Path $env:LOCALAPPDATA "moorage-builds" }
  Write-Host "Removed Moorage Next build service ($BuildsTaskName), shims, and PATH entry."
  Write-Host "Build history remains in $stateDir."
  Write-Host "Open a new shell (or sign out and back in) to drop the removed PATH entry."
}

if ($UninstallBuilds) {
  Uninstall-Builds
  exit 0
}

if ($BuildsOnly) {
  if (-not $ReleaseDir) { Fail "-BuildsOnly requires -ReleaseDir." }
  $ver = if ($ReleaseVersion) { $ReleaseVersion } else { Split-Path -Leaf $ReleaseDir }
  if (-not (Test-Path -LiteralPath (Join-Path $ReleaseDir "build-shim\t3-build-shim.exe"))) {
    Write-Host "Release $ver does not include the build service; skipping build service setup."
    exit 0
  }
  try {
    Install-Builds -runtimeDir $ReleaseDir -ver $ver
    Write-BuildsInstalledNote
  } catch {
    Write-Warning "Moorage Next: build service setup failed ($($_.Exception.Message)); Moorage Next server was left running. Re-run install-windows.ps1 to retry."
  }
  exit 0
}

if ($env:PROCESSOR_ARCHITECTURE -ne "AMD64" -and $env:PROCESSOR_ARCHITEW6432 -ne "AMD64") {
  Fail "releases are only built for Windows x64."
}

Write-Host "Looking for the newest release..."
$releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$repository/releases?per_page=100" -Headers @{ "User-Agent" = "moorage-next-install" }
# GitHub does not list releases in version order (.9 above .24), so compare the numbers.
$tag = ($releases | Where-Object { -not $_.draft -and $_.tag_name -match '^v(\d+\.\d+\.\d+)-nightly\.(\d{8})\.(\d+)$' } |
  Sort-Object -Descending { [version]($_.tag_name -replace '^v([\d.]+)-.*$', '$1') }, { [int]($_.tag_name -replace '^.*\.(\d{8})\.\d+$', '$1') }, { [int]($_.tag_name -replace '^.*\.(\d+)$', '$1') } |
  Select-Object -First 1).tag_name
if (-not $tag) { Fail "found no release of $repository." }
$version = $tag.Substring(1)

# The layout the service launcher and its updates use: <home>\runtime\versions\<version>\t3.exe.
$runtime = Join-Path $versions $version
$marker = Join-Path $runtime ".install-complete"
if (-not ((Test-Path $marker) -and (Get-Content $marker -Raw).Trim() -eq $version)) {
  Write-Host "Downloading Moorage Next $version (about 200 MB)..."
  $staging = Join-Path $versions (".staging-" + [IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Force -Path (Join-Path $staging "t3") | Out-Null
  $name = "t3-$version-win32-x64.zip"
  $archive = Join-Path $staging $name
  $sums = Join-Path $staging "SHA256SUMS"
  foreach ($file in $sums, $archive) {
    $url = "https://github.com/$repository/releases/download/$tag/" + (Split-Path $file -Leaf)
    & (Join-Path $system32 "curl.exe") -fL --silent --show-error --retry 3 -o $file $url
    if ($LASTEXITCODE -ne 0) { Fail "could not download $url." }
  }
  $line = Get-Content $sums | Where-Object { $_.EndsWith(" $name") } | Select-Object -First 1
  if (-not $line) { Fail "$name is not in the release's checksums." }
  if ((Get-FileHash -Algorithm SHA256 $archive).Hash -ne ($line -split "\s+")[0]) { Fail "the download is damaged. Run this again." }
  # Windows' own tar; Expand-Archive takes minutes on this many files.
  & (Join-Path $system32 "tar.exe") -xf $archive -C (Join-Path $staging "t3") --strip-components=1
  if ($LASTEXITCODE -ne 0) { Fail "could not unpack the download." }
  & (Join-Path $staging "t3\t3.exe") --version | Out-Null
  if ($LASTEXITCODE -ne 0) { Fail "the server does not run on this PC (exit code $LASTEXITCODE)." }
  [IO.File]::WriteAllText((Join-Path $staging "t3\.install-complete"), $version)
  if (Test-Path $runtime) { Remove-Item $runtime -Recurse -Force }
  Move-Item (Join-Path $staging "t3") $runtime
  Remove-Item $staging -Recurse -Force
}
$t3 = Join-Path $runtime "t3.exe"

# The launcher reads these on every start, also after an update.
$serviceEnv = Join-Path $t3Home "service.env"
if (-not (Test-Path $serviceEnv)) {
  [IO.File]::WriteAllText($serviceEnv, "T3CODE_HOST=127.0.0.1`nT3CODE_PORT=$port`nDO_NOT_TRACK=1`n")
}

$fresh = -not (Test-Path $userdata)
$moving = [bool](Get-ScheduledTask -TaskName $oldTask -ErrorAction SilentlyContinue)
if ($moving) {
  Write-Host "Moving the existing setup; its backup is $backup."
  # Disabled first, or its repeating trigger starts the server again within a minute.
  Disable-ScheduledTask -TaskName $oldTask | Out-Null
  Stop-ScheduledTask -TaskName $oldTask
  Wait-Stopped
  New-Item -ItemType Directory -Path $backup | Out-Null
  if (-not $fresh) { Copy-Item $userdata (Join-Path $backup "userdata") -Recurse -Force }
}

function Restore-Old([string] $message) {
  if (-not $moving) { Fail $message }
  Write-Host "Moorage Next: $message Putting the old setup back." -ForegroundColor Red
  & $t3 service uninstall --base-dir $t3Home
  Wait-Stopped
  if (Test-Path (Join-Path $backup "userdata")) {
    Move-Item $userdata (Join-Path $backup "userdata-failed")
    Copy-Item (Join-Path $backup "userdata") $userdata -Recurse -Force
  }
  Enable-ScheduledTask -TaskName $oldTask | Out-Null
  Start-ScheduledTask -TaskName $oldTask
  if (Test-Answers) { Fail "the old setup runs again. Send the messages above." }
  Fail "the old setup does not answer either. Its data is in $backup."
}

# Ready before `service install` starts the server, which prepends builds\bin to its PATH if it exists.
$hasBuildShim = Test-Path -LiteralPath (Join-Path $runtime "build-shim\t3-build-shim.exe")
if ($hasBuildShim) {
  New-Item -ItemType Directory -Force -Path $buildsBin | Out-Null
}

# A T3CODE_* variable from this window would end up in the service.
Get-ChildItem env: | Where-Object { $_.Name -like "T3*" } | ForEach-Object { Remove-Item "env:$($_.Name)" }
$env:DO_NOT_TRACK = "1"
Write-Host "Starting Moorage Next $version..."
& $t3 service install --base-dir $t3Home
if ($LASTEXITCODE -ne 0) { Restore-Old "the service could not be set up." }
if (-not (Test-Answers)) { Restore-Old "the server did not answer on port $port." }
if ($moving) { Unregister-ScheduledTask -TaskName $oldTask -Confirm:$false }

if ($fresh) {
  $tailscale = Join-Path $env:ProgramFiles "Tailscale\tailscale.exe"
  if (Test-Path $tailscale) { $env:Path = "$env:Path;$(Split-Path $tailscale)" }
  $env:T3CODE_HOME = $t3Home
  # Opens the PC's tailnet address and prints a link that works once, for an hour.
  & $t3 pair --tailscale --tailscale-serve-port $tailnetPort --ttl 1h --label "Main server on Linux"
  if ($LASTEXITCODE -ne 0) { Fail "the server runs, but it could not be reached over Tailscale; the message above says why." }
  Write-Host "Now open Moorage Next on the main server: Settings > Environments > Linked environments > Link,"
  Write-Host "and enter this PC's address and the code shown above."
}
Write-Host "Moorage Next $version runs on this PC, starts when you sign in, and updates itself." -ForegroundColor Green

if ($hasBuildShim) {
  try {
    Install-Builds -runtimeDir $runtime -ver $version
    Write-BuildsInstalledNote
  } catch {
    Write-Warning "Moorage Next: build service setup failed ($($_.Exception.Message)); Moorage Next server was left running. Re-run install-windows.ps1 to retry."
  }
} else {
  Write-Host "Release $version does not include the build service; skipping build service setup."
}
