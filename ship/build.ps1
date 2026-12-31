# Builds a Blood program on Windows, self-bootstrapping the pinned Blood toolchain.
# Needs Visual Studio Build Tools (C++ workload), Clang 16+, and a Git newer than 2.56.0.windows.1 when fetching packages.
param(
    [Parameter(Mandatory = $true)][string]$SourceDir,
    [Parameter(Mandatory = $true)][string]$Entry,
    [Parameter(Mandatory = $true)][string]$Out,
    [string]$Version = '0.0.28',
    [string]$Sum = '096ab95093b94792736121437f43f5eed7a240d14030196c126db79dd1f6aa0b',
    [string]$CacheDir = (Join-Path $env:USERPROFILE '.cache\blood')
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$toolchain = Join-Path $CacheDir "toolchain-$Version"
if (-not (Test-Path "$toolchain\bin\blood.exe")) {
    $fresh = Join-Path $CacheDir "fresh-$Version.$PID"
    New-Item -ItemType Directory -Force $fresh | Out-Null
    try {
        curl.exe -fsSL --retry 3 -o "$fresh\blood.zip" "https://github.com/anomalyco/blood/releases/download/v$Version/blood-$Version-windows-x86_64.zip"
        if ($LASTEXITCODE) { throw "Could not download Blood $Version." }
        if ((Get-FileHash "$fresh\blood.zip" -Algorithm SHA256).Hash -ne $Sum) { throw "The archive of Blood $Version has another checksum." }
        Expand-Archive -Path "$fresh\blood.zip" -DestinationPath "$fresh\out" -Force
        $bloodExe = Get-ChildItem "$fresh\out" -Recurse -Filter blood.exe | Select-Object -First 1
        if (-not $bloodExe) { throw "blood.exe was not found in the Blood $Version archive." }
        if (Test-Path $toolchain) { Remove-Item -Recurse -Force $toolchain }
        Move-Item $bloodExe.Directory.Parent.FullName $toolchain
    } finally {
        if (Test-Path $fresh) { Remove-Item -Recurse -Force $fresh }
    }
}

$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = if (Test-Path $vswhere) { & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath }
if (-not $vs) { throw 'Visual C++ is missing: install the Visual Studio Build Tools with the C++ workload.' }

# The Clang of Visual Studio fits its C++ library; another one can be too old for it.
$clangCandidates = @("$vs\VC\Tools\Llvm\x64\bin", "$env:ProgramFiles\LLVM\bin")
$clangCmd = Get-Command clang.exe -ErrorAction Ignore
if ($clangCmd) { $clangCandidates += Split-Path $clangCmd.Source }
$clang = $clangCandidates | Where-Object { $_ -and (Test-Path "$_\clang.exe") } | Select-Object -First 1
if (-not $clang) { throw 'Clang is missing: install LLVM, or the Clang component of Visual Studio.' }

# Git up to 2.56.0.windows.1 cannot fetch the packages.
$gits = @(@($env:BLOOD_GIT) + @(Get-Command git.exe -All -ErrorAction Ignore | ForEach-Object Source) + @("$env:ProgramFiles\Git\cmd\git.exe", "$env:LOCALAPPDATA\Programs\Git\cmd\git.exe") | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique)
$git = $gits | Where-Object { "$(& $_ --version)" -match '(\d+)\.(\d+)\.(\d+)\.windows\.(\d+)' -and [version]"$($Matches[1]).$($Matches[2]).$($Matches[3]).$($Matches[4])" -gt [version]'2.56.0.1' } | Select-Object -First 1
$gitHelp = 'No Git newer than 2.56.0.windows.1 was found (tried: ' + ($gits -join ', ') + '). It is needed when the packages are not in the cache yet: update Git, or set BLOOD_GIT to the git.exe of a newer one (MinGit is enough).'

$Out = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Out)
New-Item -ItemType Directory -Force (Split-Path $Out) | Out-Null
$before = @{ PATH = $env:PATH }
$self = Get-Process -Id $PID
$priority = $self.PriorityClass
try {
    $vcEnv = cmd /c "`"$vs\VC\Auxiliary\Build\vcvars64.bat`" >nul 2>nul && set"
    if ($LASTEXITCODE) { throw "Failed to initialize Visual Studio Build Tools environment ($vs)." }
    $vcEnv | ForEach-Object {
        if ($_ -match '^(INCLUDE|LIB|LIBPATH|PATH|VCINSTALLDIR|VCToolsInstallDir)=(.*)$') {
            if (-not $before.ContainsKey($Matches[1])) { $before[$Matches[1]] = [Environment]::GetEnvironmentVariable($Matches[1]) }
            Set-Item "env:$($Matches[1])" $Matches[2]
        }
    }
    $env:PATH = "$toolchain\bin;$clang;$(if ($git) { "$(Split-Path $git);" })$env:PATH"
    # The compiler and the linker inherit it.
    $self.PriorityClass = 'BelowNormal'
    Push-Location $SourceDir
    try { & "$toolchain\bin\blood.exe" build $Entry -o $Out } finally { Pop-Location }
    if ($LASTEXITCODE -or -not (Test-Path $Out)) { throw "Blood did not build $Entry.$(if (-not $git) { " $gitHelp" })" }
} finally {
    $self.PriorityClass = $priority
    foreach ($k in $before.Keys) { if ($null -eq $before[$k]) { Remove-Item "env:$k" -ErrorAction Ignore } else { Set-Item "env:$k" $before[$k] } }
}
