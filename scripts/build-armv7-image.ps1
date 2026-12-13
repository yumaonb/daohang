[CmdletBinding()]
param(
    [string]$OutputPath = '',
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$CraneVersion = '0.22.1'
$BaseImage = 'arm32v7/alpine:3.22'
$Platform = 'linux/arm/v7'
$RepoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$OriginalLocation = Get-Location
$BuildDirectory = $null
$BuildSucceeded = $false
$SavedGoEnvironment = @{}
$GoEnvironmentNames = @('CGO_ENABLED', 'GOOS', 'GOARCH', 'GOARM')

function Invoke-CheckedCommand {
    param(
        [Parameter(Mandatory = $true)][string]$Executable,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw ('Command failed with exit code {0}: {1} {2}' -f $LASTEXITCODE, $Executable, ($Arguments -join ' '))
    }
}

function Invoke-CheckedCommandWithRetry {
    param(
        [Parameter(Mandatory = $true)][string]$Executable,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [int]$Attempts = 3
    )
    for ($Attempt = 1; $Attempt -le $Attempts; $Attempt++) {
        try {
            Invoke-CheckedCommand $Executable $Arguments
            return
        } catch {
            if ($Attempt -eq $Attempts) {
                throw
            }
            $DelaySeconds = $Attempt * 2
            Write-Warning "Command failed on attempt $Attempt/$Attempts; retrying in $DelaySeconds seconds: $Executable"
            Start-Sleep -Seconds $DelaySeconds
        }
    }
}

function Remove-OwnedBuildDirectory {
    param([string]$Directory)
    if ([string]::IsNullOrWhiteSpace($Directory) -or [string]::IsNullOrWhiteSpace($env:TEMP)) {
        return
    }
    $fullPath = [IO.Path]::GetFullPath($Directory)
    $tempRoot = [IO.Path]::GetFullPath($env:TEMP)
    $parent = [IO.Path]::GetFullPath([IO.Path]::GetDirectoryName($fullPath))
    $leaf = [IO.Path]::GetFileName($fullPath)
    if ($parent -eq $tempRoot -and $leaf -match '^daohang-armv7-build-[0-9a-fA-F-]{36}$') {
        Remove-Item -LiteralPath $fullPath -Recurse -Force
    }
}

try {
    if (-not $env:TEMP) {
        throw 'The TEMP environment variable is not set.'
    }
    if (-not (Get-Command go.exe -ErrorAction SilentlyContinue)) {
        throw 'Go for Windows x64 is required. Install Go, reopen PowerShell, and retry.'
    }
    if (-not (Get-Command tar.exe -ErrorAction SilentlyContinue)) {
        throw 'Windows tar.exe is required to unpack the official Crane release.'
    }

    if ([string]::IsNullOrWhiteSpace($OutputPath)) {
        $OutputPath = Join-Path $RepoRoot 'dist/daohang-armv7-image.tar.gz'
    } elseif (-not [IO.Path]::IsPathRooted($OutputPath)) {
        $OutputPath = Join-Path $RepoRoot $OutputPath
    }
    $OutputPath = [IO.Path]::GetFullPath($OutputPath)
    $OutputDirectory = [IO.Path]::GetDirectoryName($OutputPath)
    if (-not (Test-Path -LiteralPath $OutputDirectory)) {
        New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
    }
    if ((Test-Path -LiteralPath $OutputPath) -and -not $Force) {
        throw "Output already exists; refusing to overwrite it. Choose another -OutputPath or pass -Force: $OutputPath"
    }

    $Guid = [Guid]::NewGuid().ToString()
    $BuildDirectory = Join-Path $env:TEMP "daohang-armv7-build-$Guid"
    New-Item -ItemType Directory -Path $BuildDirectory | Out-Null
    $CraneDirectory = Join-Path $BuildDirectory 'crane'
    New-Item -ItemType Directory -Path $CraneDirectory | Out-Null
    $CraneArchiveName = 'go-containerregistry_Windows_x86_64.tar.gz'
    $CraneArchive = Join-Path $BuildDirectory $CraneArchiveName
    $ChecksumsFile = Join-Path $BuildDirectory 'checksums.txt'
    $Tool = Join-Path $BuildDirectory 'armv7-image-tool.exe'

    # Build the helper for the Windows host first; it provides HTTPS downloads
    # using Go's TLS stack, which avoids older Windows PowerShell TLS issues.
    $ToolGoEnvironment = @{}
    foreach ($Name in $GoEnvironmentNames) {
        $ToolGoEnvironment[$Name] = [Environment]::GetEnvironmentVariable($Name, 'Process')
    }
    try {
        $env:CGO_ENABLED = '0'
        $env:GOOS = 'windows'
        $env:GOARCH = 'amd64'
        $env:GOARM = '7'
        Push-Location $RepoRoot
        try {
            Invoke-CheckedCommand 'go.exe' @('build', '-trimpath', '-o', $Tool, './scripts/armv7-image-builder')
        } finally {
            Pop-Location
        }
    } finally {
        foreach ($Name in $GoEnvironmentNames) {
            [Environment]::SetEnvironmentVariable($Name, $ToolGoEnvironment[$Name], 'Process')
        }
    }

    $ReleaseRoot = "https://github.com/google/go-containerregistry/releases/download/v$CraneVersion"
    Invoke-CheckedCommand $Tool @('download', '-url', "$ReleaseRoot/$CraneArchiveName", '-output', $CraneArchive)
    Invoke-CheckedCommand $Tool @('download', '-url', "$ReleaseRoot/checksums.txt", '-output', $ChecksumsFile)
    $ChecksumLine = Get-Content -LiteralPath $ChecksumsFile | Where-Object {
        $_ -match ('^\s*[0-9a-fA-F]{64}\s+\*?' + [regex]::Escape($CraneArchiveName) + '\s*$')
    } | Select-Object -First 1
    if (-not $ChecksumLine) {
        throw 'The official Crane checksums file did not contain the Windows x86_64 archive.'
    }
    $ExpectedHash = ($ChecksumLine -split '\s+')[0].ToLowerInvariant()
    $ActualHash = (Get-FileHash -LiteralPath $CraneArchive -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualHash -ne $ExpectedHash) {
        throw "Crane checksum mismatch: expected $ExpectedHash, got $ActualHash"
    }
    Invoke-CheckedCommand 'tar.exe' @('-xzf', $CraneArchive, '-C', $CraneDirectory)
    $Crane = Join-Path $CraneDirectory 'crane.exe'
    if (-not (Test-Path -LiteralPath $Crane)) {
        throw 'crane.exe was not present in the downloaded release archive.'
    }
    Invoke-CheckedCommand $Crane @('version')

    Push-Location $RepoRoot
    try {
        $Binary = Join-Path $BuildDirectory 'daohang-armv7'
        $Rootfs = Join-Path $BuildDirectory 'alpine-armv7-rootfs.tar'
        $Layer = Join-Path $BuildDirectory 'daohang-layer.tar'
        $ImageTar = Join-Path $BuildDirectory 'daohang-armv7-image.tar'
        $GoRoot = (& go.exe env GOROOT).Trim()
        if ($LASTEXITCODE -ne 0) {
            throw 'Could not determine GOROOT.'
        }
        $Zoneinfo = Join-Path $GoRoot 'lib/time/zoneinfo.zip'
        if (-not (Test-Path -LiteralPath $Zoneinfo)) {
            throw "Go zoneinfo database was not found: $Zoneinfo"
        }

        foreach ($Name in $GoEnvironmentNames) {
            $SavedGoEnvironment[$Name] = [Environment]::GetEnvironmentVariable($Name, 'Process')
        }
        $env:CGO_ENABLED = '0'
        $env:GOOS = 'linux'
        $env:GOARCH = 'arm'
        $env:GOARM = '7'
        try {
            Invoke-CheckedCommand 'go.exe' @('build', '-trimpath', '-ldflags=-s -w', '-o', $Binary, '.')
        } finally {
            foreach ($Name in $GoEnvironmentNames) {
                [Environment]::SetEnvironmentVariable($Name, $SavedGoEnvironment[$Name], 'Process')
            }
            $SavedGoEnvironment.Clear()
        }

        Invoke-CheckedCommandWithRetry $Crane @('--platform', $Platform, 'export', $BaseImage, $Rootfs)
        Invoke-CheckedCommand $Tool @('layer', '-binary', $Binary, '-rootfs', $Rootfs, '-zoneinfo', $Zoneinfo, '-output', $Layer)
        Invoke-CheckedCommandWithRetry $Crane @('--platform', $Platform, 'append', '--base', $BaseImage, '--new_layer', $Layer, '--new_tag', 'daohang:armv7', '--output', $ImageTar)

        $StagingPath = Join-Path $OutputDirectory ('.' + [IO.Path]::GetFileName($OutputPath) + '.' + $Guid + '.tmp')
        Invoke-CheckedCommand $Tool @('finalize', '-input', $ImageTar, '-output', $StagingPath)
        if ($Force) {
            Move-Item -LiteralPath $StagingPath -Destination $OutputPath -Force
        } else {
            if (Test-Path -LiteralPath $OutputPath) {
                throw "Output appeared during build; refusing to overwrite it: $OutputPath"
            }
            [IO.File]::Move($StagingPath, $OutputPath)
        }
        $BuildSucceeded = $true
        $Hash = (Get-FileHash -LiteralPath $OutputPath -Algorithm SHA256).Hash.ToLowerInvariant()
        $Size = (Get-Item -LiteralPath $OutputPath).Length
        Write-Host "Created: $OutputPath"
        Write-Host "Image: daohang:armv7 ($Platform)"
        Write-Host "Size: $Size bytes"
        Write-Host "SHA256: $Hash"
        Write-Host 'No Docker daemon was used. Load the archive on the ARMv7 device with: gzip -dc daohang-armv7-image.tar.gz | docker load'
    } finally {
        Pop-Location
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.ToString())
    if ($BuildDirectory) {
        Write-Warning "Temporary build files were retained for troubleshooting: $BuildDirectory"
    }
    exit 1
} finally {
    foreach ($Name in $SavedGoEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($Name, $SavedGoEnvironment[$Name], 'Process')
    }
    Set-Location $OriginalLocation
    if ($BuildSucceeded) {
        Remove-OwnedBuildDirectory $BuildDirectory
    }
}
