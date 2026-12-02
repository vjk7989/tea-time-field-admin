# Stops the throwaway cluster (safe if not running).
$bin  = 'C:\Program Files\PostgreSQL\17\bin'
$data = 'G:\field-assist\.pgtest\data'
if (Test-Path (Join-Path $data 'PG_VERSION')) { & "$bin\pg_ctl.exe" -D $data -m fast -w stop }
