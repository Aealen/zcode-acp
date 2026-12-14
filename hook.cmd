@echo off
setlocal DisableDelayedExpansion
rem ZCode hook -> zcode-acp HTTP bridge. Never block the agent: always exit 0.
if "%ZCODE_ACP_PORT%"=="" set "ZCODE_ACP_PORT=47831"
"%SystemRoot%\System32\curl.exe" -sS -X POST "http://127.0.0.1:%ZCODE_ACP_PORT%/hook/zcode" --connect-timeout 0.5 --max-time 1.5 --noproxy "127.0.0.1" -H "Content-Type: application/json" --data-binary "@-" >nul 2>&1
exit /b 0
