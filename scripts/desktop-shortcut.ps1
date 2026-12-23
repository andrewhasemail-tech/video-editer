# Builds Video Generating App and puts a "Video Generating App" shortcut with its icon on the Windows desktop.
# Run from the repository folder:  powershell -ExecutionPolicy Bypass -File scripts\desktop-shortcut.ps1
# Run it again after pulling a new version, so the shortcut opens the latest build.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

npm run build
if ($LASTEXITCODE -ne 0) { throw 'npm run build failed' }

$electron = Join-Path $repo 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $electron)) { throw "Electron is missing at $electron. Run npm install first." }

$desktop = [Environment]::GetFolderPath('Desktop')
$link = Join-Path $desktop 'Video Generating App.lnk'
# The app used to be called Storyframe, then Story Creator: remove its old shortcuts.
foreach ($name in 'Storyframe.lnk', 'Story Creator.lnk') {
  $old = Join-Path $desktop $name
  if (Test-Path $old) { Remove-Item $old }
}
$shell = New-Object -ComObject WScript.Shell
$sc = $shell.CreateShortcut($link)
$sc.TargetPath = $electron
$sc.Arguments = '"' + $repo + '"'
$sc.WorkingDirectory = $repo
$sc.IconLocation = (Join-Path $repo 'resources\icon.ico') + ',0'
$sc.Description = 'Video Generating App: write, plan shots, block the camera'
$sc.Save()
Write-Host "Shortcut created: $link"
