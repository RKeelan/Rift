<#
.SYNOPSIS
Starts a Claude Code session with Remote Control in a folder, in a Windows
Terminal window on the signed-in user's desktop.

.DESCRIPTION
Rift's RIFT_SESSION_COMMAND can run this script. Rift runs as a service, which
can't open a window on anyone's desktop, so the script registers a one-off
scheduled task that runs as the same user with an interactive logon. Such a
task runs in the user's signed-in desktop session and needs no password. The
task opens Windows Terminal in the folder, running `claude --remote-control`,
and the script deletes the task once it has started.

The session is an ordinary interactive one: it is the terminal window at the
desk, and it appears in the Claude apps' session lists for Remote Control.

The script fails, with a message for Rift to show, when the folder has not
been trusted in Claude Code (the trust prompt would wait on the desktop, out
of reach of Remote Control), when Windows Terminal is missing, or when the task
doesn't start, as when the user is not signed in.

.PARAMETER Path
The folder to start the session in.

.PARAMETER Name
The session's name in the Claude apps. Defaults to the folder's name.

.PARAMETER Title
The title of the Windows Terminal tab. Defaults to the session's name.

.PARAMETER Prompt
What the session is asked to do as it starts. Without one, it waits to be
asked. It can't contain double quotes, which would end the argument early.

.EXAMPLE
pwsh -NoProfile -File scripts\start-claude-session.ps1 -Path C:\src\example -Title "Claude - example"
#>
param(
	[Parameter(Mandatory)]
	[string]$Path,
	[string]$Name,
	[string]$Title,
	[string]$Prompt
)

$ErrorActionPreference = 'Stop'

function Stop-WithMessage([string]$Message) {
	[Console]::Error.WriteLine($Message)
	exit 1
}

$Path = (Resolve-Path -LiteralPath $Path).ProviderPath
if (-not $Name) { $Name = Split-Path -Leaf $Path }
if (-not $Title) { $Title = $Name }

# Claude Code records trust in ~/.claude.json, keyed by folder with forward
# slashes, and a trusted folder covers the folders beneath it.
function Test-ClaudeTrust([string]$Folder) {
	$config = Join-Path $HOME '.claude.json'
	if (-not (Test-Path -LiteralPath $config)) { return $false }
	$projects = (Get-Content -LiteralPath $config -Raw | ConvertFrom-Json -AsHashtable).projects
	if (-not $projects) { return $false }
	$trusted = @($projects.Keys | Where-Object { $projects[$_].hasTrustDialogAccepted })
	$current = $Folder.TrimEnd('\')
	while ($current) {
		$key = $current -replace '\\', '/'
		if ($trusted | Where-Object { $_.TrimEnd('/') -ieq $key }) { return $true }
		$parent = Split-Path -Parent $current
		if ($parent -eq $current) { break }
		$current = $parent
	}
	return $false
}

if ($Prompt -match '"') {
	Stop-WithMessage 'The prompt has a double quote in it.'
}

if (-not (Test-ClaudeTrust $Path)) {
	Stop-WithMessage 'Claude Code has not been run in this folder. Run claude there once at the computer and accept the trust prompt.'
}

$terminal = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\wt.exe'
if (-not (Test-Path -LiteralPath $terminal)) {
	Stop-WithMessage 'Windows Terminal is not installed.'
}

# A semicolon separates Windows Terminal commands, so one in the name, the
# title or the prompt is escaped. Claude Code sets the terminal's title as it
# runs, so the tab is told to ignore it and keep the one given here.
$sessionName = $Name -replace ';', '\;'
$tabTitle = $Title -replace ';', '\;'
$claude = "claude --remote-control `"$sessionName`""
if ($Prompt) { $claude += " `"$($Prompt -replace ';', '\;')`"" }
$action = New-ScheduledTaskAction -Execute $terminal `
	-Argument "-d `"$Path`" --title `"$tabTitle`" --suppressApplicationTitle $claude"
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive
$taskName = "Start session $([guid]::NewGuid())"
$taskPath = '\Rift\'

# The task's last result while it has never run.
$notYetRun = 267011

Register-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Action $action -Principal $principal | Out-Null
try {
	Start-ScheduledTask -TaskName $taskName -TaskPath $taskPath
	$deadline = (Get-Date).AddSeconds(10)
	do {
		Start-Sleep -Milliseconds 250
		$info = Get-ScheduledTaskInfo -TaskName $taskName -TaskPath $taskPath
	} while ($info.LastTaskResult -eq $notYetRun -and (Get-Date) -lt $deadline)
	if ($info.LastTaskResult -eq $notYetRun) {
		Stop-WithMessage "The session didn't start. Check that $env:USERNAME is signed in to the computer."
	}
}
finally {
	Unregister-ScheduledTask -TaskName $taskName -TaskPath $taskPath -Confirm:$false
}
