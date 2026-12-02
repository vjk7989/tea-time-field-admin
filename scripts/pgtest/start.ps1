# Starts a throwaway PostgreSQL 17 cluster on 127.0.0.1:55432 (data in G:\field-assist\.pgtest).
# Idempotent: reuses an existing data dir, no-op if already running. Never touches the system service.
$ErrorActionPreference = 'Stop'
$bin  = 'C:\Program Files\PostgreSQL\17\bin'
$root = 'G:\field-assist\.pgtest'
$data = Join-Path $root 'data'
New-Item -ItemType Directory -Force $root | Out-Null
if (-not (Test-Path (Join-Path $data 'PG_VERSION'))) {
  & "$bin\initdb.exe" -D $data -U postgres --auth=trust -E UTF8 --locale=C
  if ($LASTEXITCODE) { throw 'initdb failed' }
}
& "$bin\pg_ctl.exe" -D $data status *> $null
if ($LASTEXITCODE -ne 0) {
  # Start-Process so the postmaster does not inherit (and hold open) this script's stdout pipe.
  $a = @('-D', "`"$data`"", '-o', '"-p 55432 -c listen_addresses=127.0.0.1"', '-l', "`"$(Join-Path $root 'log.txt')`"", 'start')
  $p = Start-Process -FilePath "$bin\pg_ctl.exe" -ArgumentList $a -WindowStyle Hidden -PassThru
  for ($i=0; $i -lt 60; $i++) { & "$bin/pg_isready.exe" -h 127.0.0.1 -p 55432 *> $null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep 1 }
  if ($LASTEXITCODE -ne 0) { throw "pg_ctl start failed" }
}
Write-Host 'pgtest cluster up on 127.0.0.1:55432'
