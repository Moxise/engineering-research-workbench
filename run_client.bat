@echo off
setlocal EnableExtensions
cd /d "%~dp0" || exit /b 1
set "INSTALLED=%LOCALAPPDATA%\Programs\EngineeringResearchWorkbench\ResearchWorkbench.exe"
if exist "%INSTALLED%" (
    start "" "%INSTALLED%" %*
    exit /b 0
)
if exist "ResearchWorkbench.exe" (
    start "" "%CD%\ResearchWorkbench.exe" %*
    exit /b 0
)
if exist "build\.venv\Scripts\pythonw.exe" (
    start "" "%CD%\build\.venv\Scripts\pythonw.exe" "%CD%\client.py" %*
    exit /b 0
)
echo Run build_client.bat first to prepare the Windows desktop application.
pause
exit /b 1
