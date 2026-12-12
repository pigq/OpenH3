import fs from 'node:fs/promises';
import path from 'node:path';
import { test, expect } from '../../fixtures';
import { httpGet, httpPost } from '../../helpers/httpBridge';

type Skill = { name: string; source: string; is_custom: boolean; location: string };

test('startup provisions PaperBanana into writable user data with an imported location descriptor', async ({
  page,
  electronApp,
}) => {
  test.setTimeout(120_000);
  await expect
    .poll(
      async () => {
        try {
          const skills = await httpGet<Skill[]>(page, '/api/skills');
          return skills.find((skill) => skill.name === 'paperbanana');
        } catch {
          return undefined;
        }
      },
      { timeout: 90_000 }
    )
    .toBeTruthy();
  const skills = await httpGet<Skill[]>(page, '/api/skills');
  const installed = skills.filter((skill) => skill.name === 'paperbanana');
  expect(installed).toHaveLength(1);
  const skill = installed[0];
  expect(skill.source).toBe('custom');
  expect(skill.is_custom).toBe(true);
  const importedRoot =
    path.basename(skill.location).toLowerCase() === 'skill.md' ? path.dirname(skill.location) : skill.location;
  const userData = await electronApp.evaluate(({ app }) => app.getPath('userData'));
  const engine = path.join(userData, 'paperbanana', 'engine');
  const descriptor = JSON.parse(await fs.readFile(path.join(importedRoot, 'engine-location.json'), 'utf8')) as {
    engine: string;
    venv: string;
    config: string;
  };
  expect(descriptor).toEqual({
    engine,
    venv: path.join(userData, 'paperbanana', 'venv'),
    config: path.join(engine, 'configs/model_config.yaml'),
  });
  await fs.access(path.join(engine, 'skill/run.py'));
  await fs.access(descriptor.config);
  expect(await fs.readdir(importedRoot)).toEqual(expect.arrayContaining(['SKILL.md', 'engine-location.json']));
  expect(await fs.readdir(importedRoot)).not.toContain('run.py');
  // The Core inventory can appear before desktop verification commits the stamp.
  const stampPath = path.join(userData, 'paperbanana/.stamp.json');
  await expect
    .poll(() =>
      fs.access(stampPath).then(
        () => true,
        () => false
      )
    )
    .toBe(true);
  const stamp = JSON.parse(await fs.readFile(stampPath, 'utf8')) as {
    location: string;
    contentHash: string;
  };
  expect(stamp.location).toBe(skill.location);
  expect(stamp.contentHash).toMatch(/^[a-f0-9]{64}$/);
  const materialized = await httpPost<{ skills: Array<{ name: string; source_path: string }> }>(
    page,
    '/api/skills/materialize-for-agent',
    {
      conversation_id: `e2e-paperbanana-${Date.now()}`,
      skills: ['paperbanana'],
    }
  );
  const runtimeSkill = materialized.skills.find((entry) => entry.name === 'paperbanana');
  expect(runtimeSkill).toBeDefined();
  expect(JSON.parse(await fs.readFile(path.join(runtimeSkill!.source_path, 'engine-location.json'), 'utf8'))).toEqual(
    descriptor
  );
  expect(await fs.readFile(path.join(runtimeSkill!.source_path, 'SKILL.md'), 'utf8')).toContain('engine-location.json');
});
