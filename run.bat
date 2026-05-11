@echo off
REM ASCII only - keep CP949 safe (no Korean comments)
REM Monthly: every 10th of month at 13:55, runs index.js for suraksan 14:00 sharp
cd /d "D:\source\JEON2\forest-auto"
set NODE_OPTIONS=--no-deprecation
REM Force real reservation (override any DRY_RUN/TEST_MODE in .env)
set DRY_RUN=false
set TEST_MODE=false
node index.js >> logs\monthly.log 2>&1
