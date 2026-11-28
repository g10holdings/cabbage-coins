@echo off
REM Step 0 (after entering new purchases): run once the rows are in the purchases tab, copied to inventory or
REM invBullion, and the Zoho PO / invoice is saved. Reads the workbook; changes NOTHING in it.
REM   1. the deal # to type on each new row (the Zoho PO / INV), and deals whose payment isn't entered yet
REM   2. saves CDN CPG / Grey and the PCGS price guide as of the day each coin was bought (Analytics\Intake)
REM   3. checks each row (PCGS cert, grading company, CAC, PCGS #, consign) and flags odd items
REM It first fetches what changed in Zoho Billing (read only), so new invoices and POs are known.
cd /d "%~dp0engine"
node zoho-pull.js > nul
if errorlevel 1 echo (Could not refresh Zoho; using the last saved Zoho data.)
echo.
node intake.js
echo.
pause
