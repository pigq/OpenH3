@echo off
setlocal
rem Both x64 and arm64 packages run the same 32-bit Unicode NSIS host.
rem A machine without C++ build tools uses the stock shell progress dialog.
set "vsroot="
set "finder=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%finder%" goto shell
for /f "usebackq delims=" %%i in (`"%finder%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "vsroot=%%i"
if not defined vsroot goto shell
call "%vsroot%\VC\Auxiliary\Build\vcvarsall.bat" x86 >nul
if errorlevel 1 exit /b 1
mkdir "%~1" || exit /b 1
pushd "%~1" || exit /b 1
cl.exe /nologo /std:c++17 /utf-8 /W4 /WX /O1 /MT /LD /DUNICODE /D_UNICODE /guard:cf "%~dp0progress.cpp" /link /guard:cf /NOIMPLIB /NOEXP /out:OpenH3Progress.dll user32.lib gdi32.lib gdiplus.lib dwmapi.lib uxtheme.lib advapi32.lib
exit /b %errorlevel%

:shell
echo OpenH3: MSVC unavailable. Packaging the Windows Shell progress dialog.
exit /b 0
