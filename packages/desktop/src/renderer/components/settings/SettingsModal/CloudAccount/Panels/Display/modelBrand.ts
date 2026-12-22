import openai from '@/renderer/assets/logos/models/chat/openai.svg';
import grok from '@/renderer/assets/logos/models/chat/grok.svg';
import claude from '@/renderer/assets/logos/models/chat/claude.svg';
import gemini from '@/renderer/assets/logos/models/chat/gemini.svg';
import deepseek from '@/renderer/assets/logos/models/chat/deepseek.svg';
import qwen from '@/renderer/assets/logos/models/chat/qwen.svg';
import kimi from '@/renderer/assets/logos/models/chat/kimi.svg';
import zhipu from '@/renderer/assets/logos/models/chat/zhipu.svg';
import mistral from '@/renderer/assets/logos/models/chat/mistral.svg';
import stepfun from '@/renderer/assets/logos/models/chat/stepfun.svg';
import nanobanana from '@/renderer/assets/logos/models/creation/nanobanana.svg';
import hailuo from '@/renderer/assets/logos/models/creation/hailuo.svg';
import minimax from '@/renderer/assets/logos/models/creation/minimax.svg';
import kling from '@/renderer/assets/logos/models/creation/kling.svg';
import bytedance from '@/renderer/assets/logos/models/creation/bytedance.svg';
import sora from '@/renderer/assets/logos/models/creation/sora.svg';
import vidu from '@/renderer/assets/logos/models/creation/vidu.svg';
import volcengine from '@/renderer/assets/logos/models/creation/volcengine.svg';
import doubao from '@/renderer/assets/logos/models/creation/doubao.svg';
import alibaba from '@/renderer/assets/logos/models/platform/alibaba.svg';
import baidu from '@/renderer/assets/logos/models/platform/baidu.svg';
import tencent from '@/renderer/assets/logos/models/platform/tencent.svg';
import hunyuan from '@/renderer/assets/logos/models/platform/hunyuan.svg';
import pika from '@/renderer/assets/logos/models/platform/pika.svg';
import jimeng from '@/renderer/assets/logos/models/platform/jimeng.svg';
import flux from '@/renderer/assets/logos/models/platform/flux.svg';
import midjourney from '@/renderer/assets/logos/models/platform/midjourney.svg';
import google from '@/renderer/assets/logos/models/platform/google.svg';
import runway from '@/renderer/assets/logos/models/platform/runway.svg';

const brands: [RegExp, string][] = [
  [/^(?:gpt|chatgpt|openai|o[134]|dall-e|codex)(?:$|[-.\s_/])/, openai],
  [/^(?:grok|x[.-]?ai)/, grok],
  [/^(?:claude|anthropic)/, claude],
  [/^gemini/, gemini],
  [/^(?:google|imagen|veo)/, google],
  [/^runway/, runway],
  [/^deepseek/, deepseek],
  [/^(?:qwen|qwq|qvq|通义千问)/, qwen],
  [/^(?:kimi|moonshot)/, kimi],
  [/^(?:glm|zhipu|cogvideo|cogview|智谱)/, zhipu],
  [/^(?:mistral|mixtral|codestral)/, mistral],
  [/^(?:stepfun|step-)/, stepfun],
  [/^nano[-_ ]?banana/, nanobanana],
  [/^(?:hailuo|海螺)/, hailuo],
  [/^minimax/, minimax],
  [/^(?:kling|可灵)/, kling],
  [/^(?:seedance|seedream|bytedance|字节跳动)/, bytedance],
  [/^sora/, sora],
  [/^vidu/, vidu],
  [/^volcengine/, volcengine],
  [/^(?:doubao|豆包)/, doubao],
  [/^(?:alibaba|wan[-.\d]|通义万相)/, alibaba],
  [/^(?:flux|black-forest-labs)/, flux],
  [/^midjourney/, midjourney],
  [/^(?:ernie|baidu)/, baidu],
  [/^tencent/, tencent],
  [/^hunyuan/, hunyuan],
  [/^pika/, pika],
  [/^(?:jimeng|即梦)/, jimeng],
];

/** Resolve a bundled model family first, then try the provider label. */
export function modelBrand(model: string, display?: string, provider?: string): string | undefined {
  const parts = model.split('/');
  for (const candidate of [parts.at(-1), display, provider, parts.length > 1 ? parts[0] : undefined]) {
    if (!candidate) continue;
    const normalized = candidate.trim().toLowerCase();
    const path = brands.find(([family]) => family.test(normalized))?.[1];
    if (path) return path;
  }
  return undefined;
}
