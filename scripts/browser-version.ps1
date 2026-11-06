param([Parameter(Mandatory=$true)][string]$BrowserPath)
$ErrorActionPreference = 'Stop'
[Diagnostics.FileVersionInfo]::GetVersionInfo([IO.Path]::GetFullPath($BrowserPath)).ProductVersion
