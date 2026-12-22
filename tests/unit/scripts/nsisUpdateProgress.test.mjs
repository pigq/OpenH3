import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const makensis = process.platform === 'win32' ? process.env.MAKENSIS : undefined;
const windows = resolve('resources/windows');
const source = (file) => readFileSync(join(windows, file), 'utf8');

it('starts progress before slow installer checks and tracks the real install phases', () => {
  const installer = source('installer-update-verify.nsh');
  const init = installer.split('!macro AIONUI_INSTALLER_PREINIT')[1].split('!macroend')[0];
  expect(init).toMatch(/!else[\s\S]*AIONUI_UPDATE_BEGIN[\s\S]*AIONUI_SESSION_BEGIN/);
  expect(source('installer-repair-heal.nsh')).toMatch(/!macro customInit[\s\S]*AIONUI_UPDATE_STAGE INSTALL/);
  expect(installer).toMatch(
    /!macro customInstall\s+!insertmacro AIONUI_UPDATE_STAGE VERIFY\s+!insertmacro AIONUI_VERIFY_CORE_APP_FILES/
  );
  expect(installer).toMatch(
    /"verify-install ok instDir=\$INSTDIR"\s+!insertmacro AIONUI_UPDATE_STAGE RESTART\s+!insertmacro AIONUI_CLEAR_ACTIVE_INSTALLER_MARKER/
  );
  expect(source('installer-errors-sentry.nsh')).toContain('!insertmacro AIONUI_UPDATE_FAILURE');
  const elevation = source('installer-observability.nsh');
  expect(elevation).toContain('!insertmacro AIONUI_UPDATE_STAGE ELEVATE');
  expect(elevation).toContain('!insertmacro AIONUI_UPDATE_ELEVATION_RESULT');
  expect(source('support/update-progress.nsh')).toMatch(
    /\$0 == 1223[\s\S]*AIONUI_CLEAR_ACTIVE_INSTALLER_MARKER[\s\S]*AIONUI_UPDATE_TEXT CANCELLED/
  );
});

it('checks every required file but only starts a logger for failures and the overall result', () => {
  const installer = source('installer-update-verify.nsh');
  const checks = installer.split('!macro AIONUI_VERIFY_CORE_APP_FILES')[1].split('!macroend')[0];
  for (const file of [
    'OpenH3.exe',
    'ffmpeg.dll',
    'libEGL.dll',
    'libGLESv2.dll',
    'd3dcompiler_47.dll',
    'dxcompiler.dll',
    'dxil.dll',
    'vk_swiftshader.dll',
    'vulkan-1.dll',
    'resources\\app.asar',
  ]) {
    expect(checks).toContain('!insertmacro AIONUI_VERIFY_REQUIRED_FILE "$INSTDIR\\' + file + '"');
  }
  expect(installer).toContain('verify-required-file missing label=');
  expect(installer).not.toContain('verify-required-file ok label=');
  expect(installer.match(/verify-install ok /g)).toHaveLength(1);
});

it.skipIf(!makensis)(
  'opens and releases the shell progress dialog only for in-app silent restarts',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'openh3-update-progress-'));
    const harness = join(root, 'test.nsi');
    const exe = join(root, 'test.exe');
    const options = { cwd: root, encoding: 'utf8', timeout: 15000, windowsHide: true };
    try {
      // Use the real NSIS silent switch and COM implementation without touching an installed app.
      writeFileSync(
        harness,
        `Unicode true
Name "OpenH3 progress test"
OutFile "${exe}"
RequestExecutionLevel user
!include LogicLib.nsh
!include FileFunc.nsh
!define VERSION "test"
!define UAC_SYNCREGISTERS 1
!macro AIONUI_CLEAR_ACTIVE_INSTALLER_MARKER
  SetErrorLevel 45
  Quit
!macroend
!macro UAC_AsUser_Call type name flags
  SetErrorLevel 44
  Quit
!macroend
!define isUpdated \`$R1 == "1"\`
!define isForceRun \`$R2 == "1"\`
!define UAC_IsInnerInstance \`$R3 == "inner"\`
!include "${windows}\\installer-messages.nsh"
!include "${windows}\\support\\update-progress.nsh"
Function .onInit
  \${GetParameters} $R0
  \${GetOptions} $R0 "--updated=" $R1
  \${GetOptions} $R0 "--force-run=" $R2
  \${GetOptions} $R0 "--expect=" $R4
  StrCpy $9 "preserved"
  !insertmacro AIONUI_UPDATE_BEGIN
  \${If} $R4 == 1
    \${If} $OpenH3Progress P= 0
      SetErrorLevel 41
      Quit
    \${EndIf}
  \${Else}
    SetErrorLevel 0
    \${If} $OpenH3Progress P<> 0
      SetErrorLevel 42
      Quit
    \${EndIf}
    Quit
  \${EndIf}
FunctionEnd
Section
  !insertmacro AIONUI_UPDATE_STAGE ELEVATE
  StrCpy $0 "0"
  StrCpy $1 "1"
  StrCpy $2 "0"
  !insertmacro AIONUI_UPDATE_STAGE INSTALL
  !insertmacro AIONUI_UPDATE_STAGE VERIFY
  !insertmacro AIONUI_UPDATE_STAGE RESTART
  !insertmacro AIONUI_UPDATE_ELEVATION_RESULT
  \${If} $OpenH3Progress P<> 0
  \${OrIf} $9 != "preserved"
  \${OrIf} $0 != 0
  \${OrIf} $1 != 1
  \${OrIf} $2 != 0
    SetErrorLevel 43
  \${EndIf}
SectionEnd
`,
        'utf8'
      );
      const build = spawnSync(makensis, ['/INPUTCHARSET', 'UTF8', harness], options);
      expect(build.status, build.stdout + build.stderr).toBe(0);
      for (const [flags, visible] of [
        [['/S', '--updated=1', '--force-run=1'], 1],
        [['/S', '--updated=1'], 0],
        [['/S', '--force-run=1'], 0],
        [['/S'], 0],
        [['--updated=1', '--force-run=1'], 0],
      ]) {
        const run = spawnSync(exe, [...flags, '--expect=' + visible], options);
        expect(run.status, flags.join(' ') + ' ' + (run.error ?? run.stderr)).toBe(0);
      }
    } finally {
      for (const file of [harness, exe]) rmSync(file, { force: true });
      rmdirSync(root);
    }
  },
  90000
);
