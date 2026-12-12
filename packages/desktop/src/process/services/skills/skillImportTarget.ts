import path from 'node:path';

type BackendRequest = <T>(method: 'GET', endpoint: string) => Promise<T>;

/** Resolve the current Core user's actual destination before a by-name import can replace it. */
export async function skillImportTarget(
  request: BackendRequest,
  name: string
): Promise<{ userId: string; location: string }> {
  const [user, paths] = await Promise.all([
    request<{ id: string }>('GET', '/api/system/current-user'),
    request<{ user_skills_dir: string }>('GET', '/api/skills/paths'),
  ]);
  const userId = user?.id?.trim();
  const directory = userId?.replace(/^user_/, '');
  if (!userId || !directory || !/^[a-zA-Z0-9_-]+$/.test(directory) || !path.isAbsolute(paths?.user_skills_dir ?? ''))
    throw new Error('Skill import identity is unavailable');
  return {
    userId,
    location: path.join(paths.user_skills_dir, 'users', directory, name, 'SKILL.md'),
  };
}
