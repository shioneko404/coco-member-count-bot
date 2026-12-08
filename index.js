'use strict';

require('dotenv').config();
// 魔女聊天的共用設定（Gemini 金鑰等）放在另一個檔案，.env 的 WITCH_CHAT_ENV 指向它
if (process.env.WITCH_CHAT_ENV) require('dotenv').config({ path: process.env.WITCH_CHAT_ENV });
const {
  Client,
  GatewayIntentBits,
  EmbedBuilder,
  SlashCommandBuilder,
  PermissionsBitField,
  PermissionFlagsBits,
  ChannelType,
  MessageFlags,
  ActivityType,
  REST,
  Routes,
  RateLimitError,
} = require('discord.js');
const config = require('./config.json');
const { getGuildConfig, setGuildConfig } = require('./lib/guildStore');

const { createWitchChat } = require('./lib/witchChat');

// 魔女聊天：有填 Gemini 金鑰才要求 GuildMessages＋MessageContent（被 @ 或回覆時讀對話）
const chatOn = Boolean(process.env.GEMINI_CHAT_API_KEY);
const client = new Client({
  // 看板改名碰到 Discord 的改名限制（同一頻道 10 分鐘最多 2 次）時直接放棄這次，
  // 不要卡在那邊等好幾分鐘，下一輪再更新就好。
  rest: {
    rejectOnRateLimit: (info) =>
      info.method === 'PATCH' && info.route.startsWith('/channels/') && (info.sublimitTimeout > 0 || info.retryAfter > 5000),
  },
  // GuildVoiceStates 用來算「語音中」人數；線上人數和總人數用 REST 的
  // approximate counts 取得，不需要 Presence / Server Members 特權 Intent。
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, ...(chatOn ? [GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] : [])],
});
const chat = createWitchChat(client, { dir: __dirname });

const EPHEMERAL = MessageFlags.Ephemeral;
const BOARD_TYPES = Object.keys(config.boards);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const fill = (tpl, vars) =>
  tpl.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

function applyPresence() {
  try {
    client.user?.setPresence({
      status: 'online',
      activities: [{ name: '同接人數', type: ActivityType.Watching }],
    });
  } catch (err) {
    console.error('setPresence failed:', err.message);
  }
}

// --- 計算人數 -----------------------------------------------------------------

// 一次抓齊三種數字。線上人數／總人數是 Discord 給的「大約」數字
// （跟伺服器邀請連結上顯示的一樣），會有幾分鐘延遲，但不需要特權 Intent。
async function countAll(guild) {
  const fresh = await client.guilds.fetch({ guild: guild.id, withCounts: true, force: true });
  const voice = guild.voiceStates.cache.filter(
    (vs) => vs.channelId && !vs.member?.user?.bot
  ).size;
  return {
    online: fresh.approximatePresenceCount ?? 0,
    members: fresh.approximateMemberCount ?? guild.memberCount ?? 0,
    voice,
  };
}

function boardName(type, count) {
  return fill(config.boards[type].format, { count });
}

// --- 更新看板 -----------------------------------------------------------------

let updating = false;

// Discord 規定同一個頻道 10 分鐘內最多改名 2 次。記下每個看板最近改名的時間，
// 快超過就先跳過，等之後的檢查再改。
const RENAME_WINDOW_MS = 10 * 60_000 + 15_000;
const RENAME_LIMIT = 2;
const renameLog = new Map(); // channelId -> [時間戳記]
const renameBlockedUntil = new Map(); // channelId -> 被 Discord 限速到什麼時候

function canRename(channelId) {
  const now = Date.now();
  if ((renameBlockedUntil.get(channelId) ?? 0) > now) return false;
  const recent = (renameLog.get(channelId) || []).filter((t) => now - t < RENAME_WINDOW_MS);
  renameLog.set(channelId, recent);
  return recent.length < RENAME_LIMIT;
}

async function updateGuild(guild) {
  const gc = getGuildConfig(guild.id);
  const boards = gc.boards || {};
  if (Object.keys(boards).length === 0) return;

  const counts = await countAll(guild);

  for (const [type, board] of Object.entries(boards)) {
    const channel = await guild.channels.fetch(board.channelId).catch(() => null);
    if (!channel) {
      console.error(`伺服器 ${guild.id} 的「${type}」看板頻道不見了，停止更新`);
      const next = { ...boards };
      delete next[type];
      setGuildConfig(guild.id, { boards: next });
      continue;
    }
    const name = boardName(type, counts[type]);
    if (channel.name !== name && canRename(channel.id)) {
      try {
        await channel.setName(name, '沢渡ココ 同接看板更新');
        renameLog.get(channel.id).push(Date.now());
      } catch (err) {
        if (err instanceof RateLimitError) {
          renameBlockedUntil.set(channel.id, Date.now() + (err.sublimitTimeout || err.retryAfter || 600_000));
        } else {
          console.error(`更新看板「${name}」失敗：`, err.message);
        }
      }
    }
  }

  await checkRecord(guild, gc, counts.online);
}

// 用台灣時間的日期判斷「同一天」
const taipeiDate = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });

// 同接（線上人數）破紀錄時，在指定頻道慶祝（沒設定頻道就只默默記錄）。
// 一天（台灣時間）最多慶祝一次；同一天再破紀錄只更新紀錄，不再發訊息。
async function checkRecord(guild, gc, online) {
  const record = gc.record;
  if (!record) {
    setGuildConfig(guild.id, { record: { count: online, at: new Date().toISOString() } });
    return;
  }
  if (online <= record.count) return;

  setGuildConfig(guild.id, { record: { count: online, at: new Date().toISOString() } });
  if (!gc.recordChannelId) return;
  if (gc.lastCelebratedAt && taipeiDate(gc.lastCelebratedAt) === taipeiDate(Date.now())) return;
  const channel = await guild.channels.fetch(gc.recordChannelId).catch(() => null);
  if (!channel?.isTextBased()) return;
  const embed = new EmbedBuilder()
    .setColor(config.color)
    .setAuthor({ name: '沢渡ココ', iconURL: client.user?.displayAvatarURL() })
    .setDescription(fill(pick(config.recordLines), { count: online }))
    .setFooter({ text: `上一次紀錄：${record.count} 人` })
    .setTimestamp();
  try {
    await channel.send({ embeds: [embed] });
    setGuildConfig(guild.id, { lastCelebratedAt: new Date().toISOString() });
  } catch (err) {
    console.error('發送破紀錄訊息失敗：', err.message);
  }
}

async function updateAll() {
  if (updating) return; // 上一輪還沒跑完（例如被 Discord 限速）就跳過這輪
  updating = true;
  try {
    for (const guild of client.guilds.cache.values()) {
      await updateGuild(guild).catch((err) => {
        console.error(`更新伺服器 ${guild.id} 的看板失敗：`, err.message);
      });
    }
  } finally {
    updating = false;
  }
}

// --- 斜線指令 -----------------------------------------------------------------

const typeChoices = BOARD_TYPES.map((t) => ({ name: config.boards[t].label, value: t }));

const commands = [
  new SlashCommandBuilder()
    .setName('coco-board')
    .setDescription('同接人數看板（僅限管理員）')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((s) =>
      s
        .setName('create')
        .setDescription('開一個人數看板（會在最上面開一個不能進去的語音頻道當看板）')
        .addStringOption((o) =>
          o.setName('類型').setDescription('要顯示什麼人數').setRequired(true).addChoices(...typeChoices)
        )
        .addChannelOption((o) =>
          o
            .setName('頻道')
            .setDescription('（選填）改用現有的頻道當看板，不另外開新的')
            .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice)
        )
    )
    .addSubcommand((s) =>
      s
        .setName('remove')
        .setDescription('收掉人數看板')
        .addStringOption((o) =>
          o.setName('類型').setDescription('要收掉哪個看板').setRequired(true).addChoices(...typeChoices)
        )
    )
    .addSubcommand((s) => s.setName('list').setDescription('查看目前的看板和同接最高紀錄'))
    .addSubcommand((s) =>
      s
        .setName('record-channel')
        .setDescription('同接破紀錄時要在哪個頻道慶祝，一天最多一次（不填 = 不慶祝）')
        .addChannelOption((o) =>
          o
            .setName('頻道')
            .setDescription('慶祝訊息要發在哪')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        )
    ),
];

async function registerCommands() {
  try {
    const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
    await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), {
      body: commands.map((c) => c.toJSON()),
    });
    console.log('已註冊斜線指令：/coco-board');
  } catch (err) {
    console.error('註冊指令失敗：', err.message);
  }
}

async function safeRespond(interaction, content) {
  try {
    if (interaction.deferred) await interaction.editReply({ content });
    else if (interaction.replied) await interaction.followUp({ content, flags: EPHEMERAL });
    else await interaction.reply({ content, flags: EPHEMERAL });
  } catch (err) {
    console.error('回覆 /coco-board 失敗：', err.code || err.message);
  }
}

async function handleCreate(interaction) {
  const guild = interaction.guild;
  const type = interaction.options.getString('類型', true);
  const existing = interaction.options.getChannel('頻道');
  const gc = getGuildConfig(guild.id);
  const boards = { ...(gc.boards || {}) };

  if (boards[type]) {
    return safeRespond(
      interaction,
      `「${config.boards[type].label}」看板已經有了啦：<#${boards[type].channelId}>。要換的話先 \`/coco-board remove\`。`
    );
  }

  const me = guild.members.me ?? (await guild.members.fetchMe());
  if (!me.permissions.has(PermissionFlagsBits.ManageChannels)) {
    return safeRespond(interaction, '可可沒有「管理頻道」權限，改不了頻道名稱啦！先把權限給我。');
  }

  // 改名要打 API、建頻道也要時間，先跟 Discord 說「處理中」避免超過 3 秒失效
  await interaction.deferReply({ flags: EPHEMERAL });
  const counts = await countAll(guild);
  const name = boardName(type, counts[type]);

  let channel = existing;
  let created = false;
  if (channel) {
    await channel.setName(name, '沢渡ココ 同接看板');
  } else {
    if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
      return safeRespond(
        interaction,
        '可可要開一個「大家看得到但進不去」的頻道，需要「管理身分組」權限才能鎖起來。\n不想給的話，可以自己先開好頻道，再用 `頻道` 選項指定給我。'
      );
    }
    channel = await guild.channels.create({
      name,
      type: ChannelType.GuildVoice,
      position: 0,
      permissionOverwrites: [
        { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.Connect] },
        {
          id: me.id,
          allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.ManageChannels],
        },
      ],
      reason: '沢渡ココ 同接看板',
    });
    created = true;
  }

  boards[type] = { channelId: channel.id, created };
  setGuildConfig(guild.id, { boards });
  if (!gc.record) {
    setGuildConfig(guild.id, { record: { count: counts.online, at: new Date().toISOString() } });
  }
  return safeRespond(
    interaction,
    `${fill(pick(config.createdLines), { count: counts[type] })}\n看板：${channel}（每 ${config.updateIntervalMinutes} 分鐘更新一次）`
  );
}

async function handleRemove(interaction) {
  const guild = interaction.guild;
  const type = interaction.options.getString('類型', true);
  const gc = getGuildConfig(guild.id);
  const boards = { ...(gc.boards || {}) };
  const board = boards[type];
  if (!board) {
    return safeRespond(interaction, `「${config.boards[type].label}」看板本來就沒有啦。`);
  }

  delete boards[type];
  setGuildConfig(guild.id, { boards });

  // 只刪可可自己開的頻道；管理員指定的現有頻道只停止更新，不刪
  if (board.created) {
    const channel = await guild.channels.fetch(board.channelId).catch(() => null);
    await channel?.delete('沢渡ココ 收掉同接看板').catch((err) => {
      console.error('刪除看板頻道失敗：', err.message);
    });
  }
  const note = board.created ? '' : '\n（那個頻道是你們自己的，可可只是不再更新它，沒有刪掉。）';
  return safeRespond(interaction, `${pick(config.removedLines)}${note}`);
}

async function handleList(interaction) {
  const gc = getGuildConfig(interaction.guildId);
  const boards = gc.boards || {};
  const lines = BOARD_TYPES.map((t) =>
    boards[t]
      ? `✅ ${config.boards[t].label}：<#${boards[t].channelId}>`
      : `➖ ${config.boards[t].label}：（沒開）`
  );
  const record = gc.record
    ? `${gc.record.count} 人（${new Date(gc.record.at).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' })}）`
    : '（還沒有紀錄）';
  lines.push('', `🏆 同接最高紀錄：${record}`);
  lines.push(`🎉 破紀錄慶祝頻道：${gc.recordChannelId ? `<#${gc.recordChannelId}>（一天最多慶祝一次）` : '（不慶祝）'}`);
  return safeRespond(interaction, lines.join('\n'));
}

async function handleRecordChannel(interaction) {
  const channel = interaction.options.getChannel('頻道');
  setGuildConfig(interaction.guildId, { recordChannelId: channel?.id ?? null });
  return safeRespond(
    interaction,
    channel ? `好～同接破紀錄的時候，可可會在 ${channel} 慶祝！（一天最多一次）` : '好啦，破紀錄也不慶祝了。'
  );
}

const subHandlers = {
  create: handleCreate,
  remove: handleRemove,
  list: handleList,
  'record-channel': handleRecordChannel,
};

async function onInteraction(interaction) {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'coco-board') return;
  if (!interaction.inGuild()) return safeRespond(interaction, '在伺服器裡用啦！');
  if (!interaction.memberPermissions?.has(PermissionsBitField.Flags.ManageGuild)) {
    return safeRespond(interaction, '這是管理員用的～你不行喔。');
  }
  try {
    await subHandlers[interaction.options.getSubcommand()](interaction);
  } catch (err) {
    console.error('/coco-board 失敗：', err);
    await safeRespond(interaction, '咦……出錯了。不是可可的錯喔！再試一次。');
  }
}

// --- 事件綁定 -----------------------------------------------------------------

client.on('interactionCreate', (interaction) => {
  onInteraction(interaction).catch((err) => console.error('處理互動失敗：', err));
});

// --- 魔女聊天（只在開放的伺服器、被 @ 或被回覆時）------------------------------
client.on('messageCreate', (message) => {
  chat.handle(message);
});

client.once('clientReady', async () => {
  console.log(`沢渡ココ 已登入：${client.user.tag}`);
  applyPresence();
  await registerCommands();
  await updateAll();
  setInterval(updateAll, config.updateIntervalMinutes * 60_000);
});

client.on('error', (err) => console.error('Discord client 錯誤：', err));
process.on('unhandledRejection', (err) => console.error('未處理的 Promise 錯誤：', err));

if (require.main === module) {
  client.login(process.env.DISCORD_TOKEN);
}

module.exports = { client, commands, onInteraction, updateAll, countAll };
