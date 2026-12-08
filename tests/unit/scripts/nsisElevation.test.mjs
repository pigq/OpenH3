import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { patchNsisElevation } from '../../../scripts/patch-nsis-elevation.js';

const makensis = process.platform === 'win32' ? process.env.MAKENSIS : undefined;

it('instruments the installed assisted NSIS template without changing its stock instructions', () => {
  const require = createRequire(import.meta.url);
  const requireBuilder = createRequire(require.resolve('electron-builder/package.json'));
  const builder = dirname(requireBuilder.resolve('app-builder-lib/package.json'));
  const template = readFileSync(join(builder, 'templates/nsis/installer.nsi'), 'utf8');
  const hookedTemplate = patchNsisElevation(template);
  const hooks =
    /^[ \t]+!ifmacrodef AIONUI_LOG_ELEVATION_(REQUEST|RESULT)\r?\n[ \t]+!insertmacro AIONUI_LOG_ELEVATION_\1\r?\n[ \t]+!endif\r?\n/gm;
  const stock = template.replace(hooks, '');

  expect(hookedTemplate.match(hooks)).toHaveLength(2);
  expect(hookedTemplate.replace(hooks, '')).toBe(stock);
  expect(patchNsisElevation(hookedTemplate)).toBe(hookedTemplate);
  expect(patchNsisElevation(stock.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n')).match(hooks)).toHaveLength(2);
  expect(() => patchNsisElevation(stock.replace('${Switch} $0', '${Switch} $1'))).toThrow(/elevation template changed/);
});

it.skipIf(!makensis)(
  'records NSIS elevation results and links the elevated child to its outer installer',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'openh3-nsis-elevation-'));
    const harness = join(root, 'test.nsi');
    const executable = join(root, 'test.exe');
    const log = join(root, 'elevation.jsonl');
    const observability = join(root, 'installer-observability.nsh');
    try {
      copyFileSync('resources/windows/installer-observability.nsh', observability);
      writeFileSync(
        harness,
        `Unicode true
Name "OpenH3 elevation diagnostics test"
OutFile "${executable}"
RequestExecutionLevel user
SilentInstall silent
!define VERSION "elevation-test"
!define AIONUI_TARGET_ARCH "x64"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!define UAC_IsInnerInstance \`$R7 == "inner"\`
!macro UAC_AsUser_GetGlobal target source
  StrCpy \${target} "11259375"
!macroend
!include "${observability}"

Section
  StrCpy $AionUiSessionId "test-session"
  StrCpy $AionUiSessionLogPath "${log}"
  StrCpy $AionUiIsUpdated "1"
  \${GetParameters} $R0
  \${GetOptions} $R0 "--code=" $R8
  \${GetOptions} $R0 "--mode=" $R7
  \${If} $R7 == "inner"
    !ifmacrodef AIONUI_LOG_ELEVATION_INNER
      !insertmacro AIONUI_LOG_ELEVATION_INNER
    !endif
  \${Else}
    !ifmacrodef AIONUI_LOG_ELEVATION_REQUEST
      !insertmacro AIONUI_LOG_ELEVATION_REQUEST
    !endif
    StrCpy $0 $R8
    StrCpy $1 "1"
    StrCpy $2 "17"
    SetErrors
    !ifmacrodef AIONUI_LOG_ELEVATION_RESULT
      !insertmacro AIONUI_LOG_ELEVATION_RESULT
    !endif
    \${If} $0 != $R8
      SetErrorLevel 29
      Quit
    \${EndIf}
    \${IfNot} \${Errors}
      SetErrorLevel 30
      Quit
    \${EndIf}
  \${EndIf}
SectionEnd
`,
        { encoding: 'utf8' }
      );

      const options = { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true };
      const compile = spawnSync(makensis, [harness], options);
      expect(compile.status, `${compile.stdout}\n${compile.stderr}`).toBe(0);
      for (const code of ['0', '1223', '5']) {
        const run = spawnSync(executable, [`--code=${code}`, '--mode=outer'], options);
        expect(run.status, `result ${code}: ${run.error ?? run.stderr}`).toBe(0);
      }
      const inner = spawnSync(executable, ['--mode=inner'], options);
      expect(inner.status, `${inner.error ?? inner.stderr}`).toBe(0);

      const entries = existsSync(log)
        ? readFileSync(log, 'utf8')
            .trim()
            .replace(/^\uFEFF/, '')
            .split(/\r?\n/)
            .map(JSON.parse)
        : [];
      expect(entries.map((entry) => entry.phase)).toEqual([
        'request',
        'result',
        'request',
        'result',
        'request',
        'result',
        'inner',
      ]);
      const results = entries.filter((entry) => entry.phase === 'result');
      expect(results.map((entry) => [entry.code, entry.outcome, entry.childExitCode])).toEqual([
        [0, 'returned', 17],
        [1223, 'cancelled', undefined],
        [5, 'error', undefined],
      ]);
      for (const [index, result] of results.entries()) {
        expect(result.outerInstaller).toMatch(/^[0-9A-F]{8}$/);
        expect(result.outerInstaller).toBe(entries[index * 2].outerInstaller);
      }
      expect(entries.at(-1).outerInstaller).toBe('00ABCDEF');
      expect(entries.every((entry) => entry.event === 'installer-elevation')).toBe(true);
    } finally {
      // Remove only the files the harness creates in its fresh temporary directory.
      for (const file of [harness, executable, log, observability]) rmSync(file, { force: true });
      rmdirSync(root);
    }
  },
  120000
);
