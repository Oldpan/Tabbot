import { App, LogLevel } from '@slack/bolt';
import type { WebClient } from '@slack/web-api';

import type { GatewayRouter, OutboundSink } from '../gateway/router.js';
import type { AppConfig } from '../config.js';
import { log } from '../logging.js';
import {
  SHARED_CHAT_SCOPE_USER_ID,
  type ConversationKey,
} from '../gateway/sessionStore.js';
import { createSlackSink } from './slackSink.js';

export type SlackController = {
  createSink: (
    channelId: string,
    threadTs: string | null,
    userId: string,
  ) => OutboundSink & { flush: () => Promise<void> };
};

/* c8 ignore start */
export async function startSlack(
  router: GatewayRouter,
  config: AppConfig,
): Promise<SlackController | null> {
  if (!config.slackBotToken || !config.slackAppToken) {
    log.info('Slack disabled: missing slackBotToken or slackAppToken');
    return null;
  }

  const app = new App({
    token: config.slackBotToken,
    appToken: config.slackAppToken,
    socketMode: true,
    logLevel: LogLevel.WARN,
  });

  // Handle interactive button actions (permission UI).
  app.action(/^acpperm:/, async ({ action, ack, body, client }) => {
    await ack();

    const actionId = (action as { action_id: string }).action_id;
    const parts = actionId.split(':');
    const sessionKey = parts[1] ?? '';
    const requestId = parts[2] ?? '';
    const decision = parts[3] as 'allow' | 'allow_always' | 'deny' | undefined;

    if (!sessionKey || !requestId || (decision !== 'allow' && decision !== 'allow_always' && decision !== 'deny')) {
      return;
    }

    const actorUserId = body.user.id;

    const res = await router.handlePermissionUi({
      platform: 'slack',
      sessionKey,
      requestId,
      decision,
      actorUserId,
    });

    const channelId = (body as { channel?: { id?: string } }).channel?.id;
    const msgTs = (body as { message?: { ts?: string } }).message?.ts;
    const threadTs = (body as { message?: { thread_ts?: string } }).message?.thread_ts;

    // Remove the action buttons from the permission card.
    if (res.ok && channelId && msgTs) {
      try {
        const originalText =
          (body as { message?: { text?: string } }).message?.text ?? '';
        const outcome =
          decision === 'allow_always'
            ? '✅ Always Allowed'
            : decision === 'allow'
              ? '✅ Allowed'
              : '❌ Denied';
        await client.chat.update({
          channel: channelId,
          ts: msgTs,
          text: `${originalText} _(${outcome} by <@${actorUserId}>)_`,
          blocks: [],
        });
      } catch {
        // best-effort
      }
    }

    // Post a confirmation reply.
    if (channelId) {
      try {
        await client.chat.postMessage({
          channel: channelId,
          text: res.message,
          thread_ts: threadTs ?? msgTs,
        });
      } catch (error) {
        log.error('Slack permission reply error', error);
      }
    }
  });

  // Handle @mentions in channels.
  app.event('app_mention', async ({ event, client }) => {
    try {
      const text = stripMentions(event.text ?? '');
      const channelId = event.channel;
      const userId = (event as { user?: string }).user ?? 'unknown';
      // thread_ts is present when mention is inside an existing thread.
      const threadTs = (event as { thread_ts?: string }).thread_ts ?? null;
      // Reply in the same thread (or start one from this message).
      const replyThreadTs = threadTs ?? (event as { ts: string }).ts;

      if (!text.trim()) return;

      log.info('slack app_mention', {
        channel: channelId,
        user: userId,
        text: text.slice(0, 120),
      });

      const key: ConversationKey = {
        platform: 'slack',
        chatId: channelId,
        threadId: threadTs,
        userId,
        scopeUserId: SHARED_CHAT_SCOPE_USER_ID,
      };

      const rawSink = createSlackSink(client as WebClient, channelId, replyThreadTs, userId);
      const msgTs = (event as { ts: string }).ts;
      let typing: ReturnType<typeof startTypingStatus> | null = null;
      const sink = withTypingTrigger(
        rawSink,
        () => { typing = startTypingStatus(client as WebClient, channelId, replyThreadTs); },
        (status) => { typing?.update(status); },
      );

      await addReaction(client as WebClient, channelId, msgTs, 'thinking_face');

      void router
        .handleUserMessage(key, text, sink)
        .then(async () => {
          typing?.stop();
          await sink.flush();
          await removeReaction(client as WebClient, channelId, msgTs, 'thinking_face');
          await addReaction(client as WebClient, channelId, msgTs, 'white_check_mark');
        })
        .catch(async (error) => {
          typing?.stop();
          log.error('Slack app_mention router error', error);
          await removeReaction(client as WebClient, channelId, msgTs, 'thinking_face');
          await addReaction(client as WebClient, channelId, msgTs, 'x');
        });
    } catch (error) {
      log.error('Slack app_mention handler error', error);
    }
  });

  // Handle DMs (im channel type).
  app.message(async ({ message, client }) => {
    try {
      const msg = message as {
        subtype?: string;
        bot_id?: string;
        channel_type?: string;
        text?: string;
        channel: string;
        user?: string;
        ts: string;
        thread_ts?: string;
      };

      // Ignore bot messages, edits, deletes, etc.
      if (msg.subtype || msg.bot_id) return;
      // Only handle DMs here; channel messages are covered by app_mention.
      if (msg.channel_type !== 'im') return;

      const text = (msg.text ?? '').trim();
      const channelId = msg.channel;
      const userId = msg.user ?? 'unknown';
      const threadTs = msg.thread_ts ?? null;

      if (!text) return;

      log.info('slack DM', {
        channel: channelId,
        user: userId,
        text: text.slice(0, 120),
      });

      const key: ConversationKey = {
        platform: 'slack',
        chatId: channelId,
        threadId: threadTs,
        userId,
        scopeUserId: null, // DMs: isolated per user
      };

      const rawSink = createSlackSink(client as WebClient, channelId, threadTs, userId);
      const statusThreadTs = msg.thread_ts ?? msg.ts;
      let typing: ReturnType<typeof startTypingStatus> | null = null;
      const sink = withTypingTrigger(
        rawSink,
        () => { typing = startTypingStatus(client as WebClient, channelId, statusThreadTs); },
        (status) => { typing?.update(status); },
      );

      await addReaction(client as WebClient, channelId, msg.ts, 'thinking_face');

      void router
        .handleUserMessage(key, text, sink)
        .then(async () => {
          typing?.stop();
          await sink.flush();
          await removeReaction(client as WebClient, channelId, msg.ts, 'thinking_face');
          await addReaction(client as WebClient, channelId, msg.ts, 'white_check_mark');
        })
        .catch(async (error) => {
          typing?.stop();
          log.error('Slack DM router error', error);
          await removeReaction(client as WebClient, channelId, msg.ts, 'thinking_face');
          await addReaction(client as WebClient, channelId, msg.ts, 'x');
        });
    } catch (error) {
      log.error('Slack message handler error', error);
    }
  });

  await app.start();
  log.info('Slack socket mode started');

  return {
    createSink: (channelId, threadTs, userId) =>
      createSlackSink(app.client, channelId, threadTs, userId),
  };
}
/* c8 ignore end */

function stripMentions(text: string): string {
  return text.replace(/<@[A-Z0-9]+>/gi, '').trim();
}

async function addReaction(
  client: WebClient,
  channel: string,
  timestamp: string,
  name: string,
): Promise<void> {
  try {
    await client.reactions.add({ channel, timestamp, name });
  } catch {
    // best-effort
  }
}

async function removeReaction(
  client: WebClient,
  channel: string,
  timestamp: string,
  name: string,
): Promise<void> {
  try {
    await client.reactions.remove({ channel, timestamp, name });
  } catch {
    // best-effort
  }
}

async function setThreadStatus(
  client: WebClient,
  channelId: string,
  threadTs: string,
  status: string,
): Promise<void> {
  try {
    await (client as unknown as { apiCall: (method: string, args: Record<string, unknown>) => Promise<unknown> })
      .apiCall('assistant.threads.setStatus', { channel_id: channelId, thread_ts: threadTs, status });
  } catch {
    // best-effort: requires assistant feature enabled on the Slack app
  }
}

function withTypingTrigger(
  sink: OutboundSink & { flush: () => Promise<void> },
  onFirstOutput: () => void,
  onStatusUpdate?: (status: string) => void,
): OutboundSink & { flush: () => Promise<void> } {
  let triggered = false;
  const trigger = () => {
    if (!triggered) {
      triggered = true;
      onFirstOutput();
    }
  };
  return {
    ...sink,
    sendText: async (text) => { trigger(); return sink.sendText(text); },
    sendAgentText: sink.sendAgentText
      ? async (text) => { trigger(); onStatusUpdate?.('is typing...'); return sink.sendAgentText!(text); }
      : undefined,
    sendUi: sink.sendUi
      ? async (event) => {
          trigger();
          if (event.kind === 'tool' && onStatusUpdate) {
            if (event.stage === 'complete') {
              onStatusUpdate('is typing...');
            } else {
              const label = extractToolStatusLabel(event.title);
              onStatusUpdate(label);
            }
          }
          return sink.sendUi!(event);
        }
      : undefined,
    requestPermission: sink.requestPermission
      ? async (req) => { trigger(); return sink.requestPermission!(req); }
      : undefined,
  };
}

function extractToolStatusLabel(title: string): string {
  // title 格式通常是 "search · running" 或 "read /path · started"
  const base = title.split('·')[0].trim().toLowerCase();
  if (!base || base === 'tool_call') return 'is typing...';
  // 截断防止太长
  return base.length > 40 ? base.slice(0, 40) + '...' : base;
}

function startTypingStatus(
  client: WebClient,
  channelId: string,
  threadTs: string,
): { stop: () => void; update: (status: string) => void } {
  let currentStatus = 'is typing...';
  void setThreadStatus(client, channelId, threadTs, currentStatus);
  const interval = setInterval(() => {
    void setThreadStatus(client, channelId, threadTs, currentStatus);
  }, 3000);
  return {
    stop: () => {
      clearInterval(interval);
      void setThreadStatus(client, channelId, threadTs, '');
    },
    update: (status: string) => {
      currentStatus = status || 'is typing...';
      void setThreadStatus(client, channelId, threadTs, currentStatus);
    },
  };
}
