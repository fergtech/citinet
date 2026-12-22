# citinet - one command for looking after this hub.
#
# Lives in the hub's own folder (next to docker-compose.yml), so there are no
# paths to remember:   .\citinet.ps1 <command>
#   (if scripts are blocked:  powershell -ExecutionPolicy Bypass -File .\citinet.ps1 <command>)
#
#   status            what is running, and is it healthy
#   diagnose          check everything that commonly goes wrong; says what to run next
#   fix               safe repair: start anything that should be running (never touches data)
#   logs [svc] [-f]   recent logs for one service (or all); -f to follow
#   restart [svc|all] restart a service (default: all)
#   start | stop      start / stop the whole hub
#   update [svc]      update to the latest version: backs up first, can roll back
#   rollback [svc]    go back to the version from before the last update
#   backup-now        take a backup right now
#   restore-test      prove the newest backup can really be restored
#   support-bundle    collect logs + settings (secrets removed) into one zip to send for help
#   auto-address [off] keep the hub reachable when this machine's network address changes (on by default)
#   heal-address      one repair pass of the above (what the scheduled task runs)
#   vault <cmd> <folder>  offline Knowledge Vault on any drive: create | init | check | import
#   info              where things live
#
# Services: api db storage caddy backup admin livekit ollama
# Compatible with Windows PowerShell 5.1 and PowerShell 7.

$ErrorActionPreference = 'Continue'
$HubDir = if ($env:CITINET_HUB_DIR) { $env:CITINET_HUB_DIR } else { $PSScriptRoot }
Set-Location -LiteralPath $HubDir

$Command = if ($args.Count -gt 0) { [string]$args[0] } else { 'help' }
$Rest = @(); if ($args.Count -gt 1) { $Rest = @($args[1..($args.Count - 1)]) }

# -- output helpers ------------------------------------------------------------
function Die($m)   { Write-Host "x $m" -ForegroundColor Red; exit 1 }
function Say($m)   { Write-Host $m }
function Head1($m) { Write-Host ''; Write-Host $m -ForegroundColor White }
$script:Pass = 0; $script:Warn = 0; $script:Fail = 0
function Ok($m)    { $script:Pass++; Write-Host '  ' -NoNewline; Write-Host 'ok' -ForegroundColor Green -NoNewline; Write-Host " $m" }
function Warn2($m, $hint) { $script:Warn++; Write-Host '  ' -NoNewline; Write-Host '!' -ForegroundColor Yellow -NoNewline; Write-Host " $m"; if ($hint) { Write-Host "      -> $hint" -ForegroundColor DarkGray } }
function Bad($m, $hint)   { $script:Fail++; Write-Host '  ' -NoNewline; Write-Host 'x' -ForegroundColor Red -NoNewline; Write-Host " $m"; if ($hint) { Write-Host "      -> $hint" -ForegroundColor DarkGray } }

if (-not (Test-Path -LiteralPath (Join-Path $HubDir 'docker-compose.yml'))) { Die "No docker-compose.yml in $HubDir - run this from your hub's folder." }
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Die 'Docker is not installed or not on PATH.' }

$script:UseV1 = $false
$null = docker compose version 2>$null
if ($LASTEXITCODE -ne 0) {
  if (Get-Command docker-compose -ErrorAction SilentlyContinue) { $script:UseV1 = $true } else { Die "Neither 'docker compose' nor 'docker-compose' is available." }
}
function Dc { if ($script:UseV1) { & docker-compose @args } else { & docker compose @args } }

function EnvGet($key) {
  $f = Join-Path $HubDir '.env'
  if (-not (Test-Path -LiteralPath $f)) { return '' }
  $line = Get-Content -LiteralPath $f | Where-Object { $_ -match "^$([regex]::Escape($key))=" } | Select-Object -Last 1
  if ($line) { return ($line -replace "^$([regex]::Escape($key))=", '').Trim() }
  return ''
}
$HubName = EnvGet 'HUB_NAME'
$ApiPort = EnvGet 'API_PORT'; if (-not $ApiPort) { $ApiPort = '9090' }

function Norm($n) { if ($n -like 'citinet-*') { return $n } else { return "citinet-$n" } }
function AllServices { @(Dc config --services 2>$null | Where-Object { $_ } | Sort-Object) }
function HasService($s) { (AllServices) -contains $s }
function Cid($s) { $r = Dc ps -aq $s 2>$null; if ($r) { return ([string]($r | Select-Object -First 1)).Trim() } else { return '' } }
function StateOf($c)  { if (-not $c) { return '' }; ([string](docker inspect -f '{{.State.Status}}' $c 2>$null)).Trim() }
function HealthOf($c) { if (-not $c) { return '' }; ([string](docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' $c 2>$null)).Trim() }
function NeedDocker { $null = docker info 2>$null; if ($LASTEXITCODE -ne 0) { Die "Docker isn't running. Start Docker Desktop and wait for it to say 'running', then try again." } }
# -- address pre-flight ---------------------------------------------------------
# docker-compose.yml can publish the API on this machine's LAN / Tailscale address (${LAN_IP},
# ${TAILSCALE_IP} from .env). If that address has gone (moved Ethernet -> Wi-Fi, DHCP changed it,
# Tailscale logged out) Docker can't bind it and the API never starts, with only a cryptic
# "can't bind on the specified endpoint". Catch it first and say what to do.
function LocalIps {
  try { @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop | ForEach-Object { $_.IPAddress }) } catch { @() }
}
# One object per stale address: Fatal = compose publishes on it. Empty when all is fine, or when
# the machine's addresses can't be read.
function AddrProblems {
  $ips = @(LocalIps); if ($ips.Count -eq 0) { return @() }
  $composeText = [System.IO.File]::ReadAllText((Join-Path $HubDir 'docker-compose.yml'))
  $found = @()
  foreach ($name in 'LAN_IP', 'TAILSCALE_IP') {
    $val = (EnvGet $name).Trim('"').Trim("'")
    if (-not $val -or ($ips -contains $val)) { continue }
    $found += [pscustomobject]@{ Name = $name; Value = $val; Fatal = [bool]($composeText -match ('\$\{' + $name + '\}:')) }
  }
  return $found
}
function AddrHint($name) {
  if ($name -eq 'TAILSCALE_IP') { return 'Is Tailscale logged in? Check with: tailscale ip -4 - then set TAILSCALE_IP in .env' }
  return 'Check your current address (run: ipconfig) and set LAN_IP in .env'
}
# Gate for commands that (re)create containers. Returns $false (after explaining) if one can't start.
function PreflightAddrs {
  $ok = $true
  foreach ($p in @(AddrProblems)) {
    if ($p.Fatal) {
      $ok = $false
      Write-Host "x $($p.Name)=$($p.Value) (in $(Join-Path $HubDir '.env')) is not an address on this machine, and docker-compose.yml publishes the API on it." -ForegroundColor Red
      Write-Host "  Addresses present now: $((@(LocalIps) | Where-Object { $_ -notlike '127.*' -and $_ -notlike '169.254.*' }) -join ', ')" -ForegroundColor Red
      Write-Host "  $(AddrHint $p.Name)" -ForegroundColor Red
    } else {
      Write-Host "! $($p.Name)=$($p.Value) is not an address on this machine (not fatal here, but anything using it is stale). $(AddrHint $p.Name)" -ForegroundColor Yellow
    }
  }
  if (-not $ok) { Write-Host '  Fix that, then re-run this command.' -ForegroundColor Red }
  return $ok
}
function ApiHealth { try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri "http://127.0.0.1:$ApiPort/health"; return $r.Content } catch { return $null } }

# -- status ---------------------------------------------------------------------
function Cmd-Status {
  NeedDocker
  $title = if ($HubName) { $HubName } else { 'Hub' }
  Head1 "$title - containers"
  '  {0,-18} {1,-11} {2,-10} {3}' -f 'SERVICE', 'STATE', 'HEALTH', 'SINCE' | Write-Host
  foreach ($s in AllServices) {
    $c = Cid $s
    if (-not $c) { Write-Host ('  {0,-18} ' -f $s) -NoNewline; Write-Host 'not created' -ForegroundColor Red; continue }
    $st = StateOf $c; $h = HealthOf $c
    $since = ([string](docker inspect -f '{{.State.StartedAt}}' $c)).Substring(0, 19).Replace('T', ' ')
    $col = 'Green'; if ($st -ne 'running' -or $h -eq 'unhealthy') { $col = 'Red' }
    Write-Host ('  {0,-18} ' -f $s) -NoNewline; Write-Host ('{0,-11}' -f $st) -ForegroundColor $col -NoNewline
    Write-Host (' {0,-10} {1}' -f $(if ($h) { $h } else { '-' }), $since)
  }
  Head1 'Hub API'
  $out = ApiHealth
  if ($out) { Write-Host "  ok answering on port $ApiPort " -ForegroundColor Green -NoNewline; Write-Host $out.Substring(0, [Math]::Min(80, $out.Length)) -ForegroundColor DarkGray }
  else { Write-Host "  x not answering on port $ApiPort  -> run: .\citinet.ps1 diagnose" -ForegroundColor Red }
}

# -- diagnose -------------------------------------------------------------------
function Cmd-Diagnose {
  NeedDocker
  $script:Pass = 0; $script:Warn = 0; $script:Fail = 0
  Head1 'Settings'
  if (-not (Test-Path -LiteralPath (Join-Path $HubDir '.env'))) { Bad '.env is missing' "Re-run your hub's setup script to recreate it" }
  else {
    $missing = @('DB_PASSWORD', 'JWT_SECRET', 'STORAGE_ACCESS_KEY', 'STORAGE_SECRET_KEY') | Where-Object { -not (EnvGet $_) }
    if (-not $missing) { Ok '.env has its required secrets' } else { Bad (".env has blank values: " + ($missing -join ' ')) 'Blank passwords make services restart forever - restore them from your setup script / password manager' }
    foreach ($p in @(AddrProblems)) {
      if ($p.Fatal) { Bad "$($p.Name)=$($p.Value) is not an address on this machine, and the compose file publishes the API on it - the API can't start" "$(AddrHint $p.Name), then .\citinet.ps1 fix" }
      else { Warn2 "$($p.Name)=$($p.Value) is not an address on this machine, so anything using it is stale" (AddrHint $p.Name) }
    }
  }

  Head1 'Containers'
  foreach ($s in AllServices) {
    $short = $s -replace '^citinet-', ''
    $c = Cid $s
    if (-not $c) { Bad "$s was never created" '.\citinet.ps1 fix'; continue }
    $st = StateOf $c; $h = HealthOf $c
    $rc = [int](docker inspect -f '{{.RestartCount}}' $c); $err = ([string](docker inspect -f '{{.State.Error}}' $c)).Trim(); $code = ([string](docker inspect -f '{{.State.ExitCode}}' $c)).Trim()
    if ($st -eq 'running' -and $h -eq 'unhealthy') { Bad "$s is running but failing its health check" ".\citinet.ps1 logs $short" }
    elseif ($st -eq 'running' -and $rc -ge 5) { Warn2 "$s has restarted $rc times" ".\citinet.ps1 logs $short" }
    elseif ($st -eq 'running') { Ok "$s is running" }
    elseif ($st -eq 'restarting') { Bad "$s is stuck restarting" ".\citinet.ps1 logs $short" }
    else { $extra = ''; if ($err) { $extra = " ($err)" }; Bad "$s is $st$extra - exit code $code" ".\citinet.ps1 fix   (then .\citinet.ps1 logs $short if it keeps stopping)" }
  }

  Head1 'Network'
  if (ApiHealth) { Ok "API answers on port $ApiPort" } else { Bad "API does not answer on port $ApiPort" '.\citinet.ps1 logs api' }
  if ((HasService 'citinet-caddy') -and (StateOf (Cid 'citinet-caddy')) -ne 'running') {
    foreach ($p in 443, 80) {
      $conn = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($conn) {
        $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
        Warn2 "Port $p is already in use by $(if ($proc) { $proc.ProcessName } else { "process $($conn.OwningProcess)" })" 'Stop that program (or another hub using this port), then: .\citinet.ps1 fix'
      }
    }
  }

  Head1 'Disk & backups'
  $dataRoot = EnvGet 'FILES_DIR'; if (-not $dataRoot -or -not (Test-Path -LiteralPath $dataRoot)) { $dataRoot = $HubDir }
  try {
    $drive = (Get-Item -LiteralPath $dataRoot).PSDrive
    if ($drive -and $null -ne $drive.Free) {
      $total = $drive.Used + $drive.Free; $usePct = [int](100 * $drive.Used / $total); $freeGb = [int]($drive.Free / 1GB)
      if ($usePct -ge 95) { Bad "Disk is $usePct% full ($freeGb GB free)" 'Free space now - a full disk stops the database and uploads' }
      elseif ($usePct -ge 85) { Warn2 "Disk is $usePct% full ($freeGb GB free)" 'Plan to free space or move the data folder' }
      else { Ok "Disk has room ($usePct% used, $freeGb GB free)" }
    }
  } catch { }
  $bc = Cid 'citinet-backup'
  if ($bc -and (StateOf $bc) -eq 'running') {
    $nAll = [int](([string](Dc exec -T citinet-backup sh -c 'ls /backups/db-*.sql.gz 2>/dev/null | wc -l')).Trim())
    $nNew = [int](([string](Dc exec -T citinet-backup sh -c "find /backups -maxdepth 1 -name 'db-*.sql.gz' -mtime -2 2>/dev/null | wc -l")).Trim())
    if ($nNew -gt 0) { Ok "A database backup exists from the last 2 days ($nAll kept)" }
    elseif ($nAll -gt 0) { Warn2 'Newest database backup is older than 2 days' '.\citinet.ps1 backup-now   (then .\citinet.ps1 logs backup)' }
    else { Warn2 'No database backups found yet' '.\citinet.ps1 backup-now' }
  }
  elseif (HasService 'citinet-backup') { Bad 'Backup service is not running, so nothing is being backed up' '.\citinet.ps1 fix' }
  else { Warn2 'This hub has no backup service' 'Re-run the hub setup script to add one' }
  if (EnvGet 'RESTIC_REPOSITORY') { Ok 'Off-site backup is configured' } else { Warn2 'Off-site backup is not set up' "Local backups can't help if this machine is lost - see Hub Management -> Off-site Backup" }

  Head1 'Summary'
  Write-Host "  $($script:Pass) ok   $($script:Warn) to look at   $($script:Fail) problems"
  if ($script:Fail -gt 0) { Say ''; Say '  Most problems clear with:  .\citinet.ps1 fix'; Say '  Still stuck? Run .\citinet.ps1 support-bundle and send the zip to whoever is helping you.' }
}

# -- fix ------------------------------------------------------------------------
function Cmd-Fix {
  NeedDocker
  if (-not (PreflightAddrs)) { Say ''; Cmd-Diagnose; exit 1 }
  Say 'Starting anything that should be running (your data is never touched)...'
  Dc up -d
  Say ''; Cmd-Diagnose
}

# -- logs / restart / start / stop ---------------------------------------------
function Cmd-Logs {
  NeedDocker; $svc = ''; $follow = $false; $n = 150
  for ($i = 0; $i -lt $Rest.Count; $i++) {
    switch ($Rest[$i]) { '-f' { $follow = $true } '--follow' { $follow = $true } '-n' { $i++; $n = $Rest[$i] } default { $svc = Norm $Rest[$i] } }
  }
  if ($svc -and -not (HasService $svc)) { Die "No such service: $svc (try: $(((AllServices) -replace '^citinet-', '') -join ' '))" }
  $a = @('logs', '--tail', "$n"); if ($follow) { $a += '-f' }; if ($svc) { $a += $svc }
  Dc @a
}
function Cmd-Restart {
  NeedDocker; $t = if ($Rest.Count) { $Rest[0] } else { 'all' }
  if ($t -eq 'all') { Say 'Restarting every service...'; Dc restart }
  else { $s = Norm $t; if (-not (HasService $s)) { Die "No such service: $s" }; Say "Restarting $s..."; Dc restart $s }
}
function Cmd-Start { NeedDocker; if (-not (PreflightAddrs)) { exit 1 }; Dc up -d }
function Cmd-Stop {
  NeedDocker; $a = Read-Host 'Stop the whole hub? Members will be disconnected. [y/N]'
  if ($a -match '^(y|yes)$') { Dc stop } else { Say 'Cancelled.' }
}

# -- backups ---------------------------------------------------------------------
function Do-BackupNow {
  if (-not (HasService 'citinet-backup')) { Say '  (no backup service on this hub)'; return $false }
  Say 'Taking a backup now (the backup service runs one the moment it starts)...'
  $since = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  Dc restart citinet-backup *> $null
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 3
    $out = (Dc logs --since $since citinet-backup 2>&1 | Out-String)
    if ($out -match '\[backup\] db ok') {
      Write-Host '  ok database backup done' -ForegroundColor Green
      if ($out -match 'storage ok') { Write-Host '  ok file backup done' -ForegroundColor Green }
      if ($out -match 'off-site \(restic\) ok') { Write-Host '  ok off-site copy done' -ForegroundColor Green }
      return $true
    }
    if ($out -match '\[backup\] db FAILED') { Write-Host '  x database backup failed:' -ForegroundColor Red; ($out -split "`n" | Select-String -Pattern 'FAILED' -Context 0, 3 | Out-String) | Write-Host; return $false }
  }
  Write-Host '  ! Still running after 3 minutes - check: .\citinet.ps1 logs backup' -ForegroundColor Yellow; return $false
}
function Cmd-BackupNow { NeedDocker; $null = Do-BackupNow }

# Calls the stack sidecar THROUGH citinet-api, which already holds its token. Single quotes
# only + a backslash-escaped space: Windows PowerShell 5.1 mangles embedded double quotes.
function Sidecar-Call($path, [switch]$Post) {
  $cmd = 'wget -qO- --header=x-admin-token:\ $ADMIN_SIDECAR_TOKEN ' + $(if ($Post) { '--post-data=x ' } else { '' }) + "http://citinet-admin:7070$path"
  [string](Dc exec -T citinet-api sh -c $cmd 2>$null)
}
function Cmd-RestoreTest {
  NeedDocker
  if (-not (HasService 'citinet-admin')) { Die 'This hub has no citinet-admin service - run: .\citinet.ps1 update admin' }
  Say 'Starting a restore test (loads the newest backup into a throwaway database)...'
  $r = Sidecar-Call '/drill' -Post
  if ($r -notmatch 'started') {
    if ($r -match 'already running') { Say '  One is already running - waiting for it.' }
    else { Die "Could not start it: $(if ($r) { $r } else { 'no answer from citinet-admin' }). Is it up to date? Try: .\citinet.ps1 update admin" }
  }
  for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep -Seconds 4
    $h = Sidecar-Call '/health'; if (-not $h) { continue }
    try { $d = ($h | ConvertFrom-Json).backups.drill } catch { continue }
    if ($d.running -or -not $d.lastRunAt) { continue }
    foreach ($x in $d.results) {
      if ($x.ok) { Write-Host ("  ok {0}: restored ({1} tables, {2} accounts)" -f $x.source, $x.tables, $x.users) -ForegroundColor Green }
      else { Write-Host ("  x {0}: {1}" -f $x.source, $x.detail) -ForegroundColor Red }
    }
    if ($d.ok) { Write-Host 'ok Backups restore correctly.' -ForegroundColor Green } else { Write-Host 'x A restore failed - details above.' -ForegroundColor Red }
    return
  }
  Say 'Taking longer than expected - see Hub Management -> System for the result.'
}

# -- update / rollback ------------------------------------------------------------
$DefaultUpdate = @('citinet-api', 'citinet-admin')
function ImgOf($svc) {
  $lines = @(Dc config 2>$null); $in = $false
  foreach ($l in $lines) {
    if ($l -match '^  ([A-Za-z0-9_.-]+):\s*$') { $in = ($Matches[1] -eq $svc); continue }
    if ($in -and $l -match '^\s{4}image:\s*(\S+)') { return $Matches[1] }
  }
  return ''
}
function LocalId($img) { ([string](docker image inspect -f '{{.Id}}' $img 2>$null)).Trim() }
function Wait-Healthy($svc, $seconds) {
  $c = Cid $svc; $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) {
    $st = StateOf $c; $h = HealthOf $c
    if ($st -eq 'running' -and (-not $h -or $h -eq 'healthy')) { Start-Sleep -Seconds 2; if ((StateOf $c) -eq 'running') { return $true } }
    Start-Sleep -Seconds 3
  }
  return $false
}
function RollbackTags($repo) { @(docker images --format '{{.Repository}}:{{.Tag}}' 2>$null | Where-Object { $_ -like "${repo}:rollback-*" } | Sort-Object -Descending) }

function Cmd-Update {
  NeedDocker; $dry = $false; $targets = @()
  foreach ($a in $Rest) { if ($a -eq '--dry-run') { $dry = $true } else { $targets += (Norm $a) } }
  if (-not $targets) { $targets = $DefaultUpdate }
  $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
  Head1 'Update plan'
  $plan = @()
  foreach ($s in $targets) {
    if (-not (HasService $s)) { Say "  - ${s}: not part of this hub, skipping"; continue }
    $img = ImgOf $s; if (-not $img) { Say "  - ${s}: no image to pull, skipping"; continue }
    Say "  - $s  ($img)"; $plan += $s
  }
  if (-not $plan) { Die 'Nothing to update.' }
  if ($dry) { Say ''; Say 'Dry run - nothing was changed.'; return }
  if (-not (PreflightAddrs)) { Die 'Update cancelled - nothing changed.' }

  Head1 '1/4  Backing up first'
  if (-not (Do-BackupNow)) { $a = Read-Host '  Backup did not finish cleanly. Continue the update anyway? [y/N]'; if ("$a" -notmatch '^(y|yes)$') { Die 'Update cancelled - nothing changed.' } }

  Head1 '2/4  Saving the current version (so you can roll back)'
  foreach ($s in $plan) { $img = ImgOf $s; $repo = ($img -replace ':[^:/]+$', ''); if (LocalId $img) { docker tag $img "${repo}:rollback-$ts"; Say "  saved ${repo}:rollback-$ts" } }

  Head1 '3/4  Downloading the new version'
  $changed = @()
  foreach ($s in $plan) {
    $img = ImgOf $s; $before = LocalId $img
    Dc pull $s
    if ($before -eq (LocalId $img)) { Say "  $s is already the latest" } else { $changed += $s }
  }
  if (-not $changed) { Say ''; Write-Host 'Everything is already up to date.' -ForegroundColor Green; return }

  Head1 '4/4  Restarting the updated services'
  foreach ($s in $changed) { Dc up -d --no-deps $s }
  $failed = @()
  foreach ($s in $changed) {
    if (Wait-Healthy $s 120) { Write-Host "  ok $s is healthy" -ForegroundColor Green } else { Write-Host "  x $s did not become healthy" -ForegroundColor Red; $failed += $s }
  }
  if ($failed) {
    Say ''; Write-Host 'The new version did not start properly - going back to the previous one.' -ForegroundColor Red
    $script:Rest = @($failed | ForEach-Object { $_ -replace '^citinet-', '' }); Cmd-Rollback; exit 1
  }
  Say ''; Write-Host "ok Updated: $($changed -join ' ')" -ForegroundColor Green
  foreach ($s in $changed) { $img = ImgOf $s; $repo = ($img -replace ':[^:/]+$', ''); RollbackTags $repo | Select-Object -Skip 3 | ForEach-Object { docker rmi $_ *> $null } }
}

function Cmd-Rollback {
  NeedDocker; $targets = @($Rest | ForEach-Object { Norm $_ }); if (-not $targets) { $targets = $DefaultUpdate }
  if (-not (PreflightAddrs)) { return }
  foreach ($s in $targets) {
    if (-not (HasService $s)) { continue }
    $img = ImgOf $s; $repo = ($img -replace ':[^:/]+$', ''); $prev = RollbackTags $repo | Select-Object -First 1
    if (-not $prev) { Write-Host "  ! ${s}: no saved previous version to go back to" -ForegroundColor Yellow; continue }
    docker tag $prev $img; Dc up -d --no-deps --force-recreate $s
    if (Wait-Healthy $s 120) { Write-Host "  ok $s is back on $prev" -ForegroundColor Green } else { Write-Host "  x $s still unhealthy after rollback - run: .\citinet.ps1 logs $($s -replace '^citinet-', '')" -ForegroundColor Red }
  }
}

# -- support bundle ----------------------------------------------------------------
function Redact([string[]]$lines) {
  $lines | ForEach-Object {
    $l = $_
    $l = [regex]::Replace($l, '((PASS(WORD)?|SECRET|TOKEN|KEY|CERT_SECRET|REPOSITORY|SMTP_[A-Z]*|ACCESS_KEY_ID|USERNAME)[A-Z_]*=).*', '$1***removed***', 'IgnoreCase')
    $l = [regex]::Replace($l, '(Bearer )[A-Za-z0-9._~+/=-]+', '$1***removed***')
    $l = [regex]::Replace($l, '("(password|pass|token|secret|authorization)"\s*:\s*")[^"]*', '$1***removed***', 'IgnoreCase')
    $l
  }
}
function Cmd-SupportBundle {
  NeedDocker; $name = 'citinet-support-' + (Get-Date -Format 'yyyyMMdd-HHmmss'); $out = Join-Path $HubDir $name
  New-Item -ItemType Directory -Path $out | Out-Null
  Say 'Collecting information (secrets are removed)...'
  @("Hub: $HubName ($(EnvGet 'HUB_SLUG'))", (Get-Date).ToUniversalTime().ToString('o'), [System.Environment]::OSVersion.VersionString, ([string](docker version --format 'Docker {{.Server.Version}}' 2>$null))) | Set-Content -LiteralPath (Join-Path $out 'system.txt')
  (Cmd-Status 6>&1 | Out-String) | Set-Content -LiteralPath (Join-Path $out 'status.txt')
  (Cmd-Diagnose 6>&1 | Out-String) | Set-Content -LiteralPath (Join-Path $out 'diagnose.txt')
  if (Test-Path -LiteralPath (Join-Path $HubDir '.env')) { Redact (Get-Content -LiteralPath (Join-Path $HubDir '.env')) | Set-Content -LiteralPath (Join-Path $out 'env-redacted.txt') }
  Redact (Get-Content -LiteralPath (Join-Path $HubDir 'docker-compose.yml')) | Set-Content -LiteralPath (Join-Path $out 'docker-compose-redacted.yml')
  foreach ($s in AllServices) {
    # WriteAllLines (not Set-Content): an empty log must still produce a file, like the bash version.
    $logLines = [string[]]@(Redact (@(Dc logs --tail 300 $s 2>&1 | ForEach-Object { "$_" })))
    [System.IO.File]::WriteAllLines((Join-Path $out ('log-' + ($s -replace '^citinet-', '') + '.txt')), $logLines)
  }
  Compress-Archive -Path $out -DestinationPath "$out.zip" -Force; Remove-Item -Recurse -Force $out
  Write-Host "ok Created $name.zip" -ForegroundColor Green
  Say '  Passwords, keys and tokens were removed, but skim it before sharing publicly.'
}

# -- address self-healing ------------------------------------------------------------
# The hub's network address is not a setting anyone should have to maintain. Wi-Fi <-> Ethernet,
# a DHCP lease change or a router reboot all move it, and when it moves the hub silently becomes
# unreachable (Docker can't bind the old address; the public hostname still points at it).
# `heal-address` runs every couple of minutes from a scheduled task: it works out the machine's
# real address, and only if that has changed (and stayed changed - see below) it updates .env,
# recreates just the containers that publish on it, and restarts the LAN-discovery advertiser.
# The hub API then re-publishes the new address to the hostname's DNS record on startup.
function Get-PrimaryLanIp {
  # The address on the interface that actually carries the default route - not "the first adapter",
  # which is how a disconnected Ethernet port's old address can win over live Wi-Fi.
  try {
    $skip = 'Loopback|vEthernet|Tailscale|VPN|WSL|Bluetooth|Hyper-V|VMware|VirtualBox|Docker'
    $routes = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -AddressFamily IPv4 -ErrorAction Stop |
      Where-Object { $_.NextHop -ne '0.0.0.0' } |
      ForEach-Object {
        $if = Get-NetIPInterface -InterfaceIndex $_.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue
        [pscustomobject]@{ Index = $_.InterfaceIndex; Cost = ($_.RouteMetric + $(if ($if) { $if.InterfaceMetric } else { 0 })) }
      } | Sort-Object Cost
    foreach ($r in $routes) {
      $a = Get-NetIPAddress -InterfaceIndex $r.Index -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.InterfaceAlias -notmatch $skip -and $_.IPAddress -notmatch '^169\.254\.' -and $_.PrefixOrigin -ne 'WellKnown' } |
        Select-Object -First 1
      if ($a) { return [string]$a.IPAddress }
    }
  } catch { }
  return ''
}
function EnvSet($key, $value) {
  $f = Join-Path $HubDir '.env'
  $text = [System.IO.File]::ReadAllText($f)
  if ($text -match "(?m)^$([regex]::Escape($key))=") { $text = [regex]::Replace($text, "(?m)^$([regex]::Escape($key))=.*$", "${key}=$value") }
  else { $text = $text.TrimEnd() + "`r`n${key}=$value`r`n" }
  [System.IO.File]::WriteAllText($f, $text, (New-Object System.Text.UTF8Encoding($false)))
}
function Cmd-HealAddress {
  $log = Join-Path $HubDir 'address-watch.log'
  $stateFile = Join-Path $HubDir '.address-watch.state'
  function WLog($m) { "$(Get-Date -Format o) $m" | Out-File -Append -FilePath $log -Encoding utf8 }
  if ((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -gt 512KB) { Move-Item -LiteralPath $log -Destination "$log.old" -Force }

  $null = docker info 2>$null
  if ($LASTEXITCODE -ne 0) { return }   # Docker not up yet - nothing to repair; next run will look again

  $newLan = Get-PrimaryLanIp
  $newTs = ''
  if (Get-Command tailscale -ErrorAction SilentlyContinue) { $newTs = ([string](tailscale ip -4 2>$null | Select-Object -First 1)).Trim() }

  $changes = @()
  $curLan = (EnvGet 'LAN_IP').Trim('"').Trim("'")
  $curTs  = (EnvGet 'TAILSCALE_IP').Trim('"').Trim("'")
  # No usable address right now (offline, mid-switch)? Do nothing - never blank out a setting.
  if ($newLan -and $newLan -ne $curLan) { $changes += "LAN_IP=$newLan" }
  if ($newTs -and $newTs -match '^\d+\.\d+\.\d+\.\d+$' -and $curTs -and $newTs -ne $curTs) { $changes += "TAILSCALE_IP=$newTs" }

  if ($changes.Count -eq 0) { if (Test-Path -LiteralPath $stateFile) { Remove-Item -LiteralPath $stateFile -Force }; return }

  # Debounce: act only once the same new address has been seen on two runs at least ~60s apart,
  # so a network that is still settling (DHCP renewal, VPN toggling, wake from sleep) can't make
  # the hub's containers bounce back and forth.
  $sig = $changes -join ';'
  $prev = $null
  if (Test-Path -LiteralPath $stateFile) { try { $prev = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json } catch { } }
  if (-not $prev -or $prev.sig -ne $sig) {
    @{ sig = $sig; since = (Get-Date).ToString('o') } | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding UTF8
    WLog "address change noticed ($sig) - waiting to confirm it is stable"
    return
  }
  if (((Get-Date) - [datetime]$prev.since).TotalSeconds -lt 60) { return }

  WLog "address changed ($curLan -> $newLan$(if ($changes -match 'TAILSCALE') { ", tailscale $curTs -> $newTs" })) - healing"
  foreach ($c in $changes) { $k, $v = $c -split '=', 2; EnvSet $k $v }
  $o = Dc up -d 2>&1 | Out-String
  WLog ("docker compose up -d: " + ($o -replace '\s+', ' ').Trim())
  # The LAN-discovery advertiser is a native process bound to the old address; stopping it lets its
  # watchdog (or the next start) bring it back on the new one.
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'mdnsAdvertise\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $stateFile -Force -ErrorAction SilentlyContinue
  WLog 'healed'
}
# One task PER HUB. Scheduled tasks are machine-wide, so a single shared name meant the second hub
# set up on a machine silently re-pointed (-Force) the first hub's task at itself.
$script:LegacyAddrTask = 'CitinetAddressWatch'
$script:AddrTask = $(if (EnvGet 'HUB_SLUG') { 'CitinetAddressWatch-' + (EnvGet 'HUB_SLUG') } else { $script:LegacyAddrTask })
# Older installs registered the shared name. Remove it only when it is THIS hub's task (it runs this
# very script); a legacy task that points at another hub's folder is that hub's and is left alone.
function Remove-LegacyAddrTask {
  if ($script:AddrTask -eq $script:LegacyAddrTask) { return }
  $t = Get-ScheduledTask -TaskName $script:LegacyAddrTask -ErrorAction SilentlyContinue
  if (-not $t) { return }
  $args2 = ($t.Actions | ForEach-Object { [string]$_.Arguments }) -join ' '
  if ($args2.IndexOf($PSCommandPath, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
    Unregister-ScheduledTask -TaskName $script:LegacyAddrTask -Confirm:$false -ErrorAction SilentlyContinue
  }
}
function Cmd-AutoAddress {
  $mode = if ($Rest.Count -gt 0) { [string]$Rest[0] } else { 'on' }
  if ($mode -eq 'off') {
    Unregister-ScheduledTask -TaskName $script:AddrTask -Confirm:$false -ErrorAction SilentlyContinue
    Remove-LegacyAddrTask
    Say 'ok Automatic address repair is off.'; return
  }
  # powershell.exe -WindowStyle Hidden still flashes a console window every run when Windows Terminal
  # is the default terminal host (the Windows 11 default). wscript.exe is a GUI-subsystem host and
  # Run(...,0) starts PowerShell with no window at all, so the 2-minute timer is invisible.
  $vbs = Join-Path $HubDir 'run-hidden.vbs'
  $vbsBody = @'
' Launches a PowerShell script fully hidden (no console flash). Usage: wscript.exe run-hidden.vbs "<script.ps1>" [args...]
Dim cmd, i
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & WScript.Arguments(0) & """"
For i = 1 To WScript.Arguments.Count - 1
  cmd = cmd & " " & WScript.Arguments(i)
Next
CreateObject("WScript.Shell").Run cmd, 0, False
'@
  Set-Content -LiteralPath $vbs -Value $vbsBody -Encoding ASCII
  $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $vbs + '" "' + $PSCommandPath + '" heal-address') -WorkingDirectory $HubDir
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2)
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -Hidden
  Register-ScheduledTask -TaskName $script:AddrTask -Action $action -Trigger $trigger -Settings $settings -Description 'Keeps the Citinet hub reachable when this machine''s network address changes' -Force | Out-Null
  Remove-LegacyAddrTask
  Write-Host 'ok Automatic address repair is on - this hub now follows its network address (checked every 2 minutes).' -ForegroundColor Green
}

# -- info --------------------------------------------------------------------------
function Cmd-Info {
  Head1 $(if ($HubName) { $HubName } else { 'Hub' })
  Say "  Folder:        $HubDir"
  Say "  Address:       $(EnvGet 'TUNNEL_URL')"
  Say "  Local API:     http://127.0.0.1:$ApiPort"
  Say "  Files:         $(EnvGet 'FILES_DIR')"
  Say "  Off-site:      $(if (EnvGet 'RESTIC_REPOSITORY') { 'configured' } else { 'not set up' })"
}
# -- knowledge vault -----------------------------------------------------------------
# Runs the vault tool (api/vaultCli.js) inside the citinet-api image with the chosen folder
# mounted at /vault, so it works with ANY drive or folder - Docker is the only thing that has
# to see the drive. check/import only read it; init/create write to it.
#
# Docker can silently see an EMPTY STAND-IN instead of the real folder (Docker Desktop on Windows
# does this for USB sticks and other drives plugged in after it started). Writing there looks like
# success while the drive stays empty, so every run first proves Docker sees the same folder.
function Test-DockerSees([string]$Dir, [string]$Mount) {
  $name = '.citinet-probe-' + [guid]::NewGuid().ToString('N')
  $probe = Join-Path $Dir $name
  try { [IO.File]::WriteAllText($probe, 'probe') }
  catch { Die "Can't write to $Dir, so there is no way to confirm Docker sees it. Is the drive full or write-protected?" }
  try {
    $null = Dc run --rm --no-deps -T -v "${Mount}:/vault:ro" --entrypoint test citinet-api -f "/vault/$name" 2>$null
    return ($LASTEXITCODE -eq 0)
  } finally { Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue }
}

function Cmd-Vault {
  NeedDocker
  $sub = if ($Rest.Count -gt 0) { [string]$Rest[0] } else { 'help' }
  if ($sub -notin 'check', 'init', 'create', 'import') {
    Say 'Knowledge Vault - offline reference library, carried on any drive or folder.'
    Say ''
    Say '  .\citinet.ps1 vault create <folder> --packs medical,repair   download content onto a drive (resumable)'
    Say '  .\citinet.ps1 vault init   <folder> [--name "..."]      make manifest.json from folders of PDFs/EPUBs/sites/.zim'
    Say '  .\citinet.ps1 vault check  <folder> [--deep]            verify a vault (--deep also checks every checksum)'
    Say '  .\citinet.ps1 vault import <folder>                     put the vault into THIS hub (asks for an admin login)'
    return
  }
  if ($Rest.Count -lt 2) { Die "Which drive or folder?  e.g.  .\citinet.ps1 vault $sub E:\" }
  $dir = [string]$Rest[1]
  if (-not (Test-Path -LiteralPath $dir -PathType Container)) { Die "Folder not found: $dir" }
  $abs = (Resolve-Path -LiteralPath $dir).ProviderPath
  # Docker wants forward slashes, and a trailing backslash would swallow the closing quote.
  $mount = $abs.Replace('\', '/')
  if ($mount.Length -gt 3) { $mount = $mount.TrimEnd('/') }
  $extra = @(); if ($Rest.Count -gt 2) { $extra = @($Rest[2..($Rest.Count - 1)] | ForEach-Object { $_ -join ',' }) }
  # (PowerShell reads  medical,repair  as a list; the -join above puts the comma back.)
  $mode = if ($sub -in 'init', 'create') { 'rw' } else { 'ro' }

  $null = Dc run --rm --no-deps -T --entrypoint test citinet-api -f vaultCli.js 2>$null
  if ($LASTEXITCODE -ne 0) { Die "This hub's software predates the Knowledge Vault. Update it first:  .\citinet.ps1 update api" }

  $envArgs = @()
  foreach ($v in 'CITINET_TOKEN', 'CITINET_ADMIN_USER', 'CITINET_ADMIN_PASSWORD') {
    if ([Environment]::GetEnvironmentVariable($v)) { $envArgs += @('-e', $v) }
  }
  $hubUrl = if ($env:HUB_URL) { $env:HUB_URL } else { 'http://citinet-api:9090' }
  $tty = @(); if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected) { $tty = @('-T') }
  $connected = ''
  $code = 1
  try {
    if (-not (Test-DockerSees $abs $mount)) {
      # Connect the drive to Docker Desktop's Linux VM ourselves, for the length of this command.
      if ($abs -match '^([A-Za-z]):' -and (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
        $letter = $Matches[1].ToLower()
        Say "Docker can't see drive ${letter}: yet - connecting it..."
        wsl.exe -d docker-desktop -e mount -t drvfs "$($letter.ToUpper()):\" "/mnt/host/$letter"
        if ($LASTEXITCODE -eq 0) { $connected = $letter }
      }
      if (-not $connected -or -not (Test-DockerSees $abs $mount)) {
        Die "Docker can't see $abs, so nothing was done. Try restarting Docker Desktop with the drive plugged in, or copy the vault to a folder on this computer's own disk."
      }
    }
    Dc run --rm --no-deps @tty @envArgs -e "HUB_URL=$hubUrl" -v "${mount}:/vault:$mode" --entrypoint node citinet-api vaultCli.js $sub /vault @extra
    $code = $LASTEXITCODE
  } finally {
    # Disconnect again so the drive can be ejected.
    if ($connected) { wsl.exe -d docker-desktop -e umount "/mnt/host/$connected" }
  }
  if ($code -ne 0) { exit $code }
}

function Cmd-Help { Get-Content -LiteralPath $PSCommandPath | Select-Object -First 24 | ForEach-Object { $_ -replace '^# ?', '' } }

switch ($Command) {
  'status'         { Cmd-Status }
  { $_ -in 'diagnose', 'doctor', 'check' } { Cmd-Diagnose }
  { $_ -in 'fix', 'repair' }               { Cmd-Fix }
  'logs'           { Cmd-Logs }
  'restart'        { Cmd-Restart }
  { $_ -in 'start', 'up' }                 { Cmd-Start }
  { $_ -in 'stop', 'down' }                { Cmd-Stop }
  { $_ -in 'update', 'upgrade' }           { Cmd-Update }
  'rollback'       { Cmd-Rollback }
  { $_ -in 'backup-now', 'backup' }        { Cmd-BackupNow }
  'restore-test'   { Cmd-RestoreTest }
  { $_ -in 'support-bundle', 'bundle' }    { Cmd-SupportBundle }
  'heal-address'   { Cmd-HealAddress }
  'auto-address'   { Cmd-AutoAddress }
  'vault'          { Cmd-Vault }
  'info'           { Cmd-Info }
  { $_ -in 'help', '-h', '--help' }        { Cmd-Help }
  default          { Write-Host "Unknown command: $Command"; Write-Host ''; Cmd-Help; exit 1 }
}
