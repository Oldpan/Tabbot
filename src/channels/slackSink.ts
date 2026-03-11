import type { WebClient } from '@slack/web-api';

import type { OutboundSink } from '../gateway/router.js';
import { createBufferedSink } from './bufferedSink.js';

export function createSlackSink(
  client: WebClient,
  channelId: string,
  threadTs: string | null,
  userId: string,
): OutboundSink & { flush: () => Promise<void> } {
  const toolUiMessageById = new Map<string, string>();

  const buffered = createBufferedSink({
    maxLen: 3800,
    flushIntervalMs: 700,
    send: async (text) => {
      const res = await client.chat.postMessage({
        channel: channelId,
        text,
        thread_ts: threadTs ?? undefined,
      });
      return { id: String(res.ts ?? '') };
    },
    edit: async (id, text) => {
      await client.chat.update({
        channel: channelId,
        ts: id,
        text,
      });
    },
  });

  return {
    sendAgentText: buffered.sendText,
    sendText: buffered.sendText,
    breakTextStream: buffered.breakMessage,
    flush: buffered.flush,
    getDeliveryState: buffered.getState,

    requestPermission: async (req) => {
      const allowActionId = `acpperm:${req.sessionKey}:${req.requestId}:allow`;
      const allowAlwaysActionId = `acpperm:${req.sessionKey}:${req.requestId}:allow_always`;
      const denyActionId = `acpperm:${req.sessionKey}:${req.requestId}:deny`;

      const toolKind = req.toolKind ? ` (${req.toolKind})` : '';
      const prefix =
        req.uiMode === 'summary' ? '[permission]' : 'Permission required:';
      const msgText = `${prefix} *${req.toolTitle}*${toolKind}. Only <@${userId}> can approve.`;

      await client.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs ?? undefined,
        text: msgText,
        blocks: [
          {
            type: 'section',
            text: { type: 'mrkdwn', text: msgText },
          },
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                text: { type: 'plain_text', text: '✅ Allow', emoji: true },
                style: 'primary',
                action_id: allowActionId,
              },
              {
                type: 'button',
                text: { type: 'plain_text', text: '✅ Allow Always', emoji: true },
                action_id: allowAlwaysActionId,
              },
              {
                type: 'button',
                text: { type: 'plain_text', text: '❌ Deny', emoji: true },
                style: 'danger',
                action_id: denyActionId,
              },
            ],
          },
        ],
      });
    },

    sendUi: async (event) => {
      if (event.kind === 'tool') {
        const text = formatToolUiText(event);

        if (event.toolCallId?.trim()) {
          const key = event.toolCallId.trim();
          const existingTs = toolUiMessageById.get(key);

          if (existingTs) {
            try {
              await client.chat.update({ channel: channelId, ts: existingTs, text });
              return;
            } catch {
              // fall through and resend
            }
          }

          const res = await client.chat.postMessage({
            channel: channelId,
            text,
            thread_ts: threadTs ?? undefined,
          });
          if (res.ts) toolUiMessageById.set(key, res.ts as string);
          return;
        }

        await client.chat.postMessage({
          channel: channelId,
          text,
          thread_ts: threadTs ?? undefined,
        });
        return;
      }

      const title = truncate(`[${event.kind}] ${event.title}`, 500);
      let text = `*${title}*`;
      if (event.detail && event.mode === 'verbose') {
        text += `\n\`\`\`\n${truncate(event.detail, 2800)}\n\`\`\``;
      }
      await client.chat.postMessage({
        channel: channelId,
        text,
        thread_ts: threadTs ?? undefined,
      });
    },
  };
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3) + '...';
}

function formatToolUiText(event: {
  title: string;
  detail?: string;
  mode: 'verbose' | 'summary';
}): string {
  const body =
    event.mode === 'verbose' && event.detail
      ? `[tool] ${event.title}\n\n${event.detail}`
      : `[tool] ${event.title}`;
  const safe = body.replace(/```/g, '``\u200b`').trimEnd();
  return `\`\`\`\n${truncate(safe, 3700)}\n\`\`\``;
}
