import type { IConfirmation } from '@/common/chat/chatLib';
import { isAlwaysPermissionValue } from '@/common/chat/approval/approvalTypes';

type PendingPetConfirmation = IConfirmation<unknown> & { conversation_id: string };
type PetResponse = { conversation_id: string; msg_id: string; call_id: string; data: unknown };
type ConfirmationRequest = PetResponse & { always_allow: boolean };
type ResponseContext = {
  pending: Map<string, PendingPetConfirmation>;
  invoke: (request: ConfirmationRequest) => Promise<void>;
  accepted: (target: { conversation_id: string; id: string }) => void;
  failed: (confirmation: PendingPetConfirmation, error: unknown) => void;
};

/** Keep a pet prompt retryable until Core accepts its exact confirmation generation. */
export async function submitPetConfirmationResponse(data: PetResponse, context: ResponseContext): Promise<void> {
  const confirmation = context.pending.get(data.msg_id);
  const matched =
    confirmation?.call_id === data.call_id && confirmation.conversation_id === data.conversation_id
      ? confirmation
      : undefined;
  try {
    await context.invoke({
      ...data,
      data: {
        ...(typeof data.data === 'object' && data.data !== null ? data.data : { value: data.data }),
        confirmation_id: data.msg_id,
      },
      always_allow:
        matched?.options.find((option) => option.value === data.data)?.kind === 'allow_always' ||
        isAlwaysPermissionValue(data.data),
    });
    if (matched && context.pending.get(matched.id) === matched) {
      context.pending.delete(matched.id);
      context.accepted({ conversation_id: matched.conversation_id, id: matched.id });
    }
  } catch (error) {
    if (matched && context.pending.get(matched.id) === matched) {
      const hasReplacement = [...context.pending.values()].some(
        (item) =>
          item.id !== matched.id && item.call_id === matched.call_id && item.conversation_id === matched.conversation_id
      );
      if (!hasReplacement) context.failed(matched, error);
    }
  }
}
