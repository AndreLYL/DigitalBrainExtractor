import type { Collector, CollectorResult, FetchOpts } from '../types.ts';
import { larkCli, checkLarkHealth, getLarkConfig } from './lark-client.ts';
import type { LarkConfig, FeishuBotConfig } from './lark-client.ts';
import { loadCollectorState, saveCollectorState, appendHeartbeat } from '../state.ts';
import { loadConfig } from '../../core/config.ts';

interface DmMessage {
  time: string;
  sender: string;
  text: string;
}

interface DmDay {
  bot_name: string;
  date: string;
  messages: DmMessage[];
}

export function buildDmSlug(botName: string, date: string): string {
  const slug = botName
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 30)
    .replace(/-$/, '') || 'bot';
  return `dm/${slug}/${date}`;
}

export function formatDmPage(dm: DmDay): string {
  const lines: string[] = [
    '---',
    'type: source',
    `title: "私聊记录：${dm.bot_name} ${dm.date}"`,
    'tags: [私聊, Agent]',
    'source: feishu-dm',
    `date: ${dm.date}`,
    '---',
    '',
    `# ${dm.bot_name} — ${dm.date}`,
    '',
  ];

  if (dm.messages.length > 0) {
    lines.push('## 对话');
    lines.push('');
    for (const msg of dm.messages) {
      lines.push(`- **${msg.time}** ${msg.sender}: ${msg.text}`);
    }
    lines.push('');
  }

  lines.push('## Timeline');
  lines.push(`- **${dm.date}** — 与 ${dm.bot_name} 私聊 (${dm.messages.length} 条消息) [Source: feishu-dm]`);
  lines.push('');

  return lines.join('\n');
}

interface LarkMessage {
  content: string;
  create_time: string;
  msg_type: string;
  sender: { name?: string; sender_type: string; id?: string };
}

async function fetchBotDm(
  bot: FeishuBotConfig,
  userOpenId: string,
  since?: string,
): Promise<{ botName: string; messages: LarkMessage[] }> {
  const config: LarkConfig = { app_id: bot.app_id, app_secret: bot.app_secret };

  const allMessages: LarkMessage[] = [];
  let pageToken: string | undefined;
  do {
    const args = ['im', '+chat-messages-list', '--user-id', userOpenId, '--sort', 'desc', '--page-size', '50'];
    if (since) args.push('--start', since);
    if (pageToken) args.push('--page-token', pageToken);

    const data = await larkCli(args, config) as {
      ok: boolean;
      data?: { messages?: LarkMessage[]; has_more?: boolean; page_token?: string };
    };
    const page = data.data;
    if (page?.messages) allMessages.push(...page.messages);
    pageToken = page?.has_more ? page.page_token : undefined;
  } while (pageToken);

  return { botName: bot.name, messages: allMessages };
}

export const feishuDmCollector: Collector = {
  id: 'feishu-dm',
  name: 'Feishu DM',
  description: 'Sync private chat messages with Feishu bots',

  async healthCheck() {
    const config = getLarkConfig(loadConfig());
    return checkLarkHealth(config);
  },

  async fetch(opts: FetchOpts): Promise<CollectorResult[]> {
    const fileConfig = loadConfig();
    const bots = fileConfig?.feishu?.bots;
    const userOpenId = fileConfig?.feishu?.user_open_id;
    if (!bots || bots.length === 0 || !userOpenId) return [];

    const state = loadCollectorState('feishu-dm');
    const since = opts.since || state?.last_sync;
    const results: CollectorResult[] = [];

    for (const bot of bots) {
      try {
        const { botName, messages } = await fetchBotDm(bot, userOpenId, since);

        // Filter out system messages, group by date
        const userMessages = messages.filter(m => m.msg_type !== 'system');
        const byDate = new Map<string, DmMessage[]>();
        for (const m of userMessages) {
          const date = m.create_time.slice(0, 10);
          if (!byDate.has(date)) byDate.set(date, []);
          const senderName = m.sender.name
            || (m.sender.id === bot.app_id ? botName : undefined)
            || m.sender.sender_type
            || 'unknown';
          byDate.get(date)!.push({
            time: m.create_time.slice(11),
            sender: senderName,
            text: m.content,
          });
        }

        for (const [date, msgs] of byDate) {
          const dm: DmDay = { bot_name: botName, date, messages: msgs };
          results.push({
            slug: buildDmSlug(botName, date),
            title: `私聊记录：${botName} ${date}`,
            type: 'source' as const,
            content: formatDmPage(dm),
            tags: ['私聊', 'Agent'],
          });
        }
      } catch {
        // Skip bot if credentials are invalid or API fails
      }
    }

    if (!opts.dryRun && results.length > 0) {
      saveCollectorState('feishu-dm', { last_sync: new Date().toISOString() });
      appendHeartbeat('feishu-dm', { action: 'sync', count: results.length });
    }

    return results;
  },
};
