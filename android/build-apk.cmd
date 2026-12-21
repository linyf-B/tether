@echo off
setlocal
cd /d "%~dp0"

if not defined JAVA_HOME (
  echo JAVA_HOME is not set. Point it to JDK 17 and retry.
  exit /b 1
)
if not defined ANDROID_HOME if defined ANDROID_SDK_ROOT set "ANDROID_HOME=%ANDROID_SDK_ROOT%"
if not defined ANDROID_HOME (
  echo ANDROID_HOME or ANDROID_SDK_ROOT is not set.
  exit /b 1
)
set "ANDROID_SDK_ROOT=%ANDROID_HOME%"
set "PATH=%JAVA_HOME%\bin;%PATH%"

if not exist local.properties (
  echo local.properties is missing. Create it with:
  echo sdk.dir=YOUR_ANDROID_SDK_PATH
  exit /b 1
)

if not exist gradle\wrapper\gradle-wrapper.jar (
  echo Gradle wrapper jar is missing.
  exit /b 1
)

echo Building debug APK...
call gradlew.bat assembleDebug --no-daemon
if errorlevel 1 exit /b 1

set "OUT=app\build\outputs\apk\debug"
if exist "%OUT%\app-debug.apk" (
  copy /Y "%OUT%\app-debug.apk" "%OUT%\tether-debug.apk" >nul
  echo.
  echo APK: %CD%\%OUT%\tether-debug.apk
  echo Install: adb install -r "%OUT%\tether-debug.apk"
) else (
  echo Build finished but APK not found under %OUT%
  exit /b 1
)
endlocal
