# Moving a hub to another machine

A hub is one folder (compose file, `.env`, `data/`), so moving it is copy, fix the address, start. Accounts, passwords, content and encryption keys all travel with it. Nothing is re-created.

## On the old machine
```powershell
.\tools\new-hub\pack-hub.ps1 -HubDir H:\citinet-hubs\alder-creek -Out D:\alder-creek-move.zip
```
It stops the hub cleanly (so the database copy is consistent), zips the folder, and restarts the hub.

## On the new machine
1. Install Docker Desktop and make sure it is running.
2. Unzip to a folder, for example `C:\citinet-hubs\alder-creek`.
3. In that folder: `.\citinet.ps1 heal-address` (updates `LAN_IP` in `.env` to this machine's address), then `docker compose up -d`.
4. Check `http://localhost:9091/health`, then open `http://localhost:9091` and log in as before.

## Before you start the copy
- **Ports:** if another hub or service on the new machine uses 9091, 8443, 8081 or 9002, change them in `.env` first.
- **Never run both copies against the same public name.** Stop the old one if the hub is ever registered or has a hostname. This demo hub has neither.
- **Same images:** the new machine pulls the current `ghcr.io/fergtech` images. If the database refuses to start after a big version gap, restore from `data/backups` (newest `db-*.sql.gz`) into a fresh hub instead.
- **Cleanup:** delete the zip when done. It contains passwords and recovery phrases.
- **Scheduled task:** the address watcher is on by default; `.\citinet.ps1 auto-address` re-enables it if it was off.
