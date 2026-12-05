# Pack a hub folder into one zip to move it to another machine. Stops the hub cleanly first (a consistent database
# copy needs Postgres shut down), zips everything, then starts the hub again unless -NoRestart.
#   .\pack-hub.ps1 -HubDir H:\citinet-hubs\alder-creek -Out D:\alder-creek-move.zip
param([Parameter(Mandatory)][string]$HubDir, [Parameter(Mandatory)][string]$Out, [switch]$NoRestart)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path "$HubDir\docker-compose.yml")) { throw "No docker-compose.yml in $HubDir" }
if (Test-Path $Out) { throw "$Out already exists" }
Push-Location $HubDir
try {
  Write-Host 'Stopping the hub cleanly...'
  docker compose stop
  if ($LASTEXITCODE) { throw 'docker compose stop failed' }
  Write-Host "Zipping $HubDir -> $Out (this can take a minute)..."
  Compress-Archive -Path "$HubDir\*" -DestinationPath $Out -CompressionLevel Fastest
  Write-Host ("Done: {0:N1} MB" -f ((Get-Item $Out).Length / 1MB))
} finally {
  if (-not $NoRestart) { Write-Host 'Starting the hub again...'; docker compose start }
  Pop-Location
}
Write-Host 'The zip holds passwords and recovery phrases. Move it privately and delete it after.'
