@echo off
REM Looks up PCGS numbers from the cert for PCGS coins the workbook has none for (mostly the old-LLC sheet),
REM so the price refresh can price them.
REM 80 a day (PCGS allows ~100 a day): run once a day until it says "All done".
cd /d "%~dp0..\engine"
node fill-pcgs-numbers.js
echo.
pause
