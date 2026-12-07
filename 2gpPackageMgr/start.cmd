@echo off
setlocal
cd /d "%~dp0"

echo Starting the 2GP Package Manager...
start "" http://localhost:1717
node server.js

endlocal
