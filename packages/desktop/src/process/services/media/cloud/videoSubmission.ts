import { z } from 'zod';

// One deadline per durable reservation, shared by all readers and MCP processes.
export const VIDEO_SUBMISSION_LIMIT_MS = 310_000;
export const withdrawalReason = z.string().regex(/^CLOUD_[A-Z0-9_]{1,80}$/);
/** Legacy video dimensions must both be positive and at most 4096. */
export function validLegacyVideoSize(size: string | undefined) {
  return (
    size === undefined ||
    (/^[1-9]\d{0,3}x[1-9]\d{0,3}$/.test(size) && size.split('x').every((dimension) => Number(dimension) <= 4096))
  );
}
const notice = z.discriminatedUnion('state', [
  z.object({ state: z.literal('checking'), deadline: z.number().finite() }),
  z.object({ state: z.literal('not_sent'), reason: withdrawalReason }),
]);

/** Neither a pending reservation nor its withdrawal has a public job ID. */
export class VideoSubmissionNotice extends Error {
  constructor(readonly details: z.infer<typeof notice>) {
    super(details.state === 'checking' ? 'CLOUD_VIDEO_SUBMISSION_PENDING' : 'CLOUD_VIDEO_SUBMISSION_NOT_SENT');
  }
  static fromResponse(value: unknown) {
    const parsed = notice.safeParse(value);
    if (parsed.success) return new VideoSubmissionNotice(parsed.data);
  }
}
