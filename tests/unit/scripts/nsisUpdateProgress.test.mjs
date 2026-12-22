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

it.skipIf(!makensis).each(['shell', 'packaged'])(
  'opens and releases the %s progress window only for in-app silent restarts',
  (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'openh3-update-progress-'));
    const harness = join(root, 'test.nsi');
    const exe = join(root, 'test.exe');
    const options = { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true };
    try {
      // Compile the same include twice: once with the packaging toolchain,
      // once without it. Neither fixture touches an installed application.
      writeFileSync(
        harness,
        `Unicode true
Name "OpenH3 progress test"
OutFile "${exe}"
RequestExecutionLevel user
!include LogicLib.nsh
!include FileFunc.nsh
!define VERSION "test-${process.pid}"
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
!ifdef OPENH3_NATIVE_PROGRESS
!macro AssertStage name
  \${If} $OpenH3Chinese == 4
    StrCpy $R6 "\${AIONUI_MSG_UPDATE_\${name}_ZH}"
  \${Else}
    StrCpy $R6 "\${AIONUI_MSG_UPDATE_\${name}_EN}"
  \${EndIf}
  StrCpy $R7 100
  \${Do}
    FindWindow $R8 "Static" "$R6" $R5
    \${If} $R8 P<> 0
      \${ExitDo}
    \${EndIf}
    IntOp $R7 $R7 - 1
    \${If} $R7 == 0
      SetErrorLevel 47
      Quit
    \${EndIf}
    Sleep 10
  \${Loop}
!macroend
!else
!macro AssertStage name
!macroend
!endif
Function .onInit
  \${GetParameters} $R0
  \${GetOptions} $R0 "--updated=" $R1
  \${GetOptions} $R0 "--force-run=" $R2
  \${GetOptions} $R0 "--expect=" $R4
  StrCpy $8 "stage"
  StrCpy $9 "preserved"
  !insertmacro AIONUI_UPDATE_BEGIN
  \${If} $R4 == 1
!ifdef OPENH3_NATIVE_PROGRESS
      FindWindow $R5 "OpenH3UpdateProgress" "OpenH3 \${VERSION}"
      \${If} $OpenH3Native != 1
      \${OrIf} $R5 P= 0
        SetErrorLevel 40
        Quit
      \${EndIf}
      !insertmacro AssertStage PREPARE
    !else
      \${If} $OpenH3Progress P= 0
        SetErrorLevel 41
        Quit
      \${EndIf}
    !endif
  \${Else}
    SetErrorLevel 0
    \${If} $OpenH3Progress P<> 0
    !ifdef OPENH3_NATIVE_PROGRESS
      \${OrIf} $OpenH3Native == 1
    !endif
      SetErrorLevel 42
      Quit
    \${EndIf}
    Quit
  \${EndIf}
FunctionEnd
Section
  !insertmacro AIONUI_UPDATE_STAGE ELEVATE
  !insertmacro AssertStage ELEVATE
  StrCpy $0 "0"
  StrCpy $1 "1"
  StrCpy $2 "0"
  !insertmacro AIONUI_UPDATE_STAGE INSTALL
  !insertmacro AssertStage INSTALL
  !insertmacro AIONUI_UPDATE_STAGE VERIFY
  !insertmacro AssertStage VERIFY
  !insertmacro AIONUI_UPDATE_STAGE RESTART
  !insertmacro AssertStage RESTART
  !insertmacro AIONUI_UPDATE_ELEVATION_RESULT
  !ifdef OPENH3_NATIVE_PROGRESS
    FindWindow $R5 "OpenH3UpdateProgress" "OpenH3 \${VERSION}"
    \${If} $R5 P<> 0
      SetErrorLevel 48
      Quit
    \${EndIf}
  !endif
  \${If} $OpenH3Progress P<> 0
  \${OrIf} $8 != "stage"
  \${OrIf} $9 != "preserved"
  \${OrIf} $0 != 0
  \${OrIf} $1 != 1
  \${OrIf} $2 != 0
  !ifdef OPENH3_NATIVE_PROGRESS
    \${OrIf} $OpenH3Native != 0
  !endif
    SetErrorLevel 43
  \${EndIf}
SectionEnd
`,
        'utf8'
      );
      const project = mode === 'packaged' ? [`/DPROJECT_DIR=${resolve('.')}`] : [];
      const build = spawnSync(makensis, ['/INPUTCHARSET', 'UTF8', ...project, harness], options);
      expect(build.status, build.stdout + build.stderr).toBe(0);
      expect(build.stdout).not.toMatch(/warning 6000/i);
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
