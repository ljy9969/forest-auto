@echo off
REM ASCII only - keep CP949 safe (no Korean comments)
REM Hunt cycle: every 30 min, runs scripts\live-reserve.js (4 active resorts batch)
REM Headless: silent background (no browser window)
cd /d "D:\source\JEON2\forest-auto"
set NODE_OPTIONS=--no-deprecation
set HUNT=true
set HEADLESS=true
REM Purge old hunt.log lines BEFORE the redirect lock starts (avoids EBUSY)
node scripts\purge-hunt-log.js
node scripts\live-reserve.js >> logs\hunt.log 2>&1
