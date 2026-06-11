import {
  Client,
  GatewayIntentBits,
  Events,
  REST,
  Routes,
  SlashCommandBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
  type Interaction,
  type TextChannel,
  type ModalActionRowComponentBuilder,
} from "discord.js";
import { logger } from "./lib/logger";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const token = process.env["DISCORD_BOT_TOKEN"];
if (!token) throw new Error("DISCORD_BOT_TOKEN environment variable is required.");

// ─── Role IDs ─────────────────────────────────────────────────────────────────
const HOSTING_PERMS_ROLE_ID = "1514021084167540857";
const CHAT_MOD_ROLE_ID      = "1514582681353195571";

function hasRole(interaction: Interaction, roleId: string): boolean {
  if (!interaction.inGuild()) return false;
  const member = interaction.member;
  if (!member) return false;
  const roles = member.roles;
  if (Array.isArray(roles)) return roles.includes(roleId);
  return roles.cache.has(roleId);
}
const hasHostingPerms  = (i: Interaction) => hasRole(i, HOSTING_PERMS_ROLE_ID);
const hasChatModPerms  = (i: Interaction) => hasRole(i, CHAT_MOD_ROLE_ID);

// ─── File paths ───────────────────────────────────────────────────────────────
const MESSAGE_FILE  = resolve("./scheduled-message.txt");
const CHANNELS_FILE = resolve("./scheduled-channels.json");
const CONFIG_FILE   = resolve("./bot-config.json");
const LOGS_FILE     = resolve("./event-logs.json");
const WARNS_FILE    = resolve("./warnings.json");
const STRIKES_FILE  = resolve("./mp-strikes.json");

// ─── Types ────────────────────────────────────────────────────────────────────
interface BotConfig {
  paused: boolean;
  scheduledTimes: string[];
  lastPostedDates: Record<string, string>;
  mpAlertRoleId: string | null;   // role pinged when user hits 3 strikes
  mpAlertChannelId: string | null; // channel where the punishment ping is posted
}

interface EventLog {
  id: string;
  timestamp: string;
  host: string;
  eventType: string;
  attendees: string;
  attendeeList: string[];
  attendeeCount: number;
  feedback: string;
  submittedBy: string;
}

interface Warn {
  id: string;
  userId: string;
  username: string;
  reason: string;
  issuedBy: string;
  timestamp: string; // expires 7 days after this
}

interface MPStrike {
  id: string;
  userId: string;
  username: string;
  strikeNumber: number; // 1 | 2 | 3
  reason: string;       // human-readable trigger description
  issuedBy: string;     // "auto" or mod tag
  timestamp: string;
}

const WARN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // warns expire after 7 days

// ─── Defaults ─────────────────────────────────────────────────────────────────
const DEFAULT_MESSAGE = `Upon finishing an event, insert the log as shown:

**Host**: Your Code-Name
**Event type:** MISSION/HARDCORE/OPERATION/TRAINING
**Attendees:** @them
**Feedback:** bried feedback

|| <@&1514024607001084107> ||`;

const DEFAULT_CHANNELS: string[] = ["1513658932705628383"];
const DEFAULT_CONFIG: BotConfig  = {
  paused: false,
  scheduledTimes: [],
  lastPostedDates: {},
  mpAlertRoleId: null,
  mpAlertChannelId: null,
};

// ─── Persistence helpers ──────────────────────────────────────────────────────
function loadMessage(): string {
  if (existsSync(MESSAGE_FILE)) return readFileSync(MESSAGE_FILE, "utf-8");
  saveMessage(DEFAULT_MESSAGE);
  return DEFAULT_MESSAGE;
}
function saveMessage(t: string) { writeFileSync(MESSAGE_FILE, t, "utf-8"); }

function loadChannels(): string[] {
  if (existsSync(CHANNELS_FILE)) return JSON.parse(readFileSync(CHANNELS_FILE, "utf-8"));
  saveChannels(DEFAULT_CHANNELS);
  return DEFAULT_CHANNELS;
}
function saveChannels(ids: string[]) { writeFileSync(CHANNELS_FILE, JSON.stringify(ids), "utf-8"); }

function loadConfig(): BotConfig {
  if (existsSync(CONFIG_FILE)) return { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(CONFIG_FILE, "utf-8")) };
  saveConfig(DEFAULT_CONFIG);
  return DEFAULT_CONFIG;
}
function saveConfig(cfg: BotConfig) { writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf-8"); }

function loadLogs(): EventLog[] {
  if (existsSync(LOGS_FILE)) return JSON.parse(readFileSync(LOGS_FILE, "utf-8"));
  return [];
}
function saveLogs(logs: EventLog[]) { writeFileSync(LOGS_FILE, JSON.stringify(logs, null, 2), "utf-8"); }
function appendLog(e: EventLog) { const l = loadLogs(); l.push(e); saveLogs(l); }

// ─── Warn helpers ─────────────────────────────────────────────────────────────
function loadWarns(): Warn[] {
  if (existsSync(WARNS_FILE)) return JSON.parse(readFileSync(WARNS_FILE, "utf-8"));
  return [];
}
function saveWarns(w: Warn[]) { writeFileSync(WARNS_FILE, JSON.stringify(w, null, 2), "utf-8"); }

function getActiveWarns(userId: string): Warn[] {
  const now = Date.now();
  return loadWarns().filter((w) => w.userId === userId && now - new Date(w.timestamp).getTime() < WARN_TTL_MS);
}

function getWeeklyWarns(userId: string): Warn[] {
  return getActiveWarns(userId); // warns already expire after 7 days = same as weekly window
}

function addWarn(entry: Warn): void { const w = loadWarns(); w.push(entry); saveWarns(w); }

function removeLatestWarn(userId: string): Warn | null {
  const all = loadWarns();
  const now = Date.now();
  const active = all
    .map((w, i) => ({ w, i }))
    .filter(({ w }) => w.userId === userId && now - new Date(w.timestamp).getTime() < WARN_TTL_MS)
    .sort((a, b) => new Date(b.w.timestamp).getTime() - new Date(a.w.timestamp).getTime());
  if (!active.length) return null;
  const removed = active[0]!.w;
  all.splice(active[0]!.i, 1);
  saveWarns(all);
  return removed;
}

function clearAllWarns(userId: string): number {
  const all = loadWarns();
  const kept = all.filter((w) => w.userId !== userId);
  saveWarns(kept);
  return all.length - kept.length;
}

// ─── MP Strike helpers ────────────────────────────────────────────────────────
function loadStrikes(): MPStrike[] {
  if (existsSync(STRIKES_FILE)) return JSON.parse(readFileSync(STRIKES_FILE, "utf-8"));
  return [];
}
function saveStrikes(s: MPStrike[]) { writeFileSync(STRIKES_FILE, JSON.stringify(s, null, 2), "utf-8"); }

function getActiveStrikes(userId: string): MPStrike[] {
  return loadStrikes().filter((s) => s.userId === userId);
}

function addStrike(entry: MPStrike): void { const s = loadStrikes(); s.push(entry); saveStrikes(s); }

function removeLatestStrike(userId: string): MPStrike | null {
  const all = loadStrikes();
  const userStrikes = all
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s.userId === userId)
    .sort((a, b) => new Date(b.s.timestamp).getTime() - new Date(a.s.timestamp).getTime());
  if (!userStrikes.length) return null;
  const removed = userStrikes[0]!.s;
  all.splice(userStrikes[0]!.i, 1);
  saveStrikes(all);
  return removed;
}

function clearAllStrikes(userId: string): number {
  const all = loadStrikes();
  const kept = all.filter((s) => s.userId !== userId);
  saveStrikes(kept);
  return all.length - kept.length;
}

function isInPunishment(userId: string): boolean {
  return getActiveStrikes(userId).length >= 3;
}

// ─── Punishment ping ──────────────────────────────────────────────────────────
async function sendPunishmentAlert(userId: string, username: string): Promise<void> {
  const cfg = loadConfig();
  const roleTag   = cfg.mpAlertRoleId    ? `<@&${cfg.mpAlertRoleId}>` : "@MP Team";
  const channelId = cfg.mpAlertChannelId ?? loadChannels()[0];
  if (!channelId) return;
  try {
    const ch = await client.channels.fetch(channelId);
    if (!ch?.isTextBased()) return;
    await (ch as TextChannel).send(
      `🚨 ${roleTag} — **${username}** (<@${userId}>) has received their **3rd MP Strike** and is now in punishment.\n` +
      `They cannot receive further warns or strikes until punishment is resolved.`,
    );
  } catch (err) {
    logger.error({ err }, "Failed to send punishment alert");
  }
}

// ─── Core warn-issue logic ────────────────────────────────────────────────────
interface WarnResult {
  warn: Warn;
  newStrike: MPStrike | null;
  punishmentTriggered: boolean;
}

async function issueWarn(
  userId: string,
  username: string,
  reason: string,
  issuedBy: string,
): Promise<WarnResult> {
  const warn: Warn = {
    id: `w_${Date.now()}`,
    userId,
    username,
    reason,
    issuedBy,
    timestamp: new Date().toISOString(),
  };
  addWarn(warn);

  const weeklyWarns  = getWeeklyWarns(userId);   // includes the one just added
  const activeStrikes = getActiveStrikes(userId);
  const strikeCount  = activeStrikes.length;

  let newStrike: MPStrike | null = null;

  // Trigger a new strike?
  const shouldStrike =
    (strikeCount === 0 && weeklyWarns.length >= 2) || // 2nd warn this week → first strike
    (strikeCount >= 1);                                // any warn while already has strikes

  if (shouldStrike && strikeCount < 3) {
    const nextNumber = strikeCount + 1;
    const strikeReason =
      strikeCount === 0
        ? "2 warnings issued in one week"
        : `Warning issued while holding ${strikeCount} MP strike${strikeCount > 1 ? "s" : ""}`;

    newStrike = {
      id: `s_${Date.now()}`,
      userId,
      username,
      strikeNumber: nextNumber,
      reason: strikeReason,
      issuedBy: "auto",
      timestamp: new Date().toISOString(),
    };
    addStrike(newStrike);
  }

  const punishmentTriggered = newStrike !== null && getActiveStrikes(userId).length >= 3;
  if (punishmentTriggered) {
    await sendPunishmentAlert(userId, username);
  }

  return { warn, newStrike, punishmentTriggered };
}

// ─── Scheduler ────────────────────────────────────────────────────────────────
const INTERVAL_MS = 6 * 60 * 60 * 1000;
let intervalTimer: ReturnType<typeof setInterval> | null = null;

function todayUTC(): string { return new Date().toISOString().slice(0, 10); }
function currentTimeUTC(): string {
  const n = new Date();
  return `${String(n.getUTCHours()).padStart(2, "0")}:${String(n.getUTCMinutes()).padStart(2, "0")}`;
}

function startScheduler(): void {
  if (intervalTimer) clearInterval(intervalTimer);
  const cfg = loadConfig();
  if (cfg.scheduledTimes.length > 0) {
    intervalTimer = setInterval(async () => {
      const c = loadConfig();
      if (c.paused) return;
      const now = currentTimeUTC(), today = todayUTC();
      if (c.scheduledTimes.includes(now) && c.lastPostedDates[now] !== today) {
        c.lastPostedDates[now] = today;
        saveConfig(c);
        await postScheduledMessage().catch((e) => logger.error({ e }, "Scheduled post error"));
      }
    }, 60_000);
    logger.info({ times: cfg.scheduledTimes }, "Scheduler on fixed times (UTC)");
  } else {
    intervalTimer = setInterval(async () => {
      if (!loadConfig().paused)
        await postScheduledMessage().catch((e) => logger.error({ e }, "Scheduled post error"));
    }, INTERVAL_MS);
    logger.info("Scheduler on 6-hour interval");
  }
}

// ─── Post helpers ─────────────────────────────────────────────────────────────
async function postScheduledMessage(): Promise<void> {
  const msg = loadMessage();
  for (const id of loadChannels()) {
    try {
      const ch = await client.channels.fetch(id);
      if (!ch?.isTextBased()) continue;
      await (ch as TextChannel).send(msg);
      logger.info({ channelId: id }, "Posted scheduled message");
    } catch (err) { logger.error({ err, channelId: id }, "Failed to post scheduled message"); }
  }
}

async function postToChannels(content: string): Promise<void> {
  for (const id of loadChannels()) {
    try {
      const ch = await client.channels.fetch(id);
      if (ch?.isTextBased()) await (ch as TextChannel).send(content);
    } catch (err) { logger.error({ err, channelId: id }, "Failed to post to channel"); }
  }
}

// ─── Slash command definitions ────────────────────────────────────────────────
const commands = [
  new SlashCommandBuilder().setName("hello").setDescription("Say hi to the bot!"),
  new SlashCommandBuilder().setName("ping").setDescription("Check the bot's response time"),
  new SlashCommandBuilder().setName("help").setDescription("Show available commands"),

  // Scheduling
  new SlashCommandBuilder().setName("setmessage").setDescription("Edit the message posted on schedule"),
  new SlashCommandBuilder().setName("previewmessage").setDescription("Preview the current scheduled message"),
  new SlashCommandBuilder().setName("postnow").setDescription("Post the scheduled message immediately"),
  new SlashCommandBuilder().setName("pause").setDescription("Pause all scheduled posts"),
  new SlashCommandBuilder().setName("resume").setDescription("Resume scheduled posts"),
  new SlashCommandBuilder()
    .setName("settime")
    .setDescription("Set fixed daily post times in UTC — or type 'clear' to use 6hr interval")
    .addStringOption((o) => o.setName("times").setDescription("e.g. 09:00,21:00 or 'clear'").setRequired(true)),

  // Channels
  new SlashCommandBuilder()
    .setName("addchannel").setDescription("Add a channel to the scheduled post list")
    .addChannelOption((o) => o.setName("channel").setDescription("Channel to add").setRequired(true)),
  new SlashCommandBuilder()
    .setName("removechannel").setDescription("Remove a channel from the scheduled post list")
    .addChannelOption((o) => o.setName("channel").setDescription("Channel to remove").setRequired(true)),
  new SlashCommandBuilder().setName("listchannels").setDescription("List all channels the bot posts to"),

  // Event logs
  new SlashCommandBuilder().setName("log").setDescription("Submit an event log"),
  new SlashCommandBuilder()
    .setName("loghistory").setDescription("Show recent event logs")
    .addIntegerOption((o) => o.setName("count").setDescription("How many (default 5, max 10)").setRequired(false)),
  new SlashCommandBuilder().setName("stats").setDescription("Show event participation stats"),
  new SlashCommandBuilder()
    .setName("hoststats").setDescription("Look up a specific person's full event history")
    .addStringOption((o) => o.setName("name").setDescription("Their code-name").setRequired(true)),

  // Announce / purge
  new SlashCommandBuilder().setName("announce").setDescription("Send a one-off message to all configured channels"),
  new SlashCommandBuilder()
    .setName("purge").setDescription("Delete messages in this channel, skipping pinned ones")
    .addIntegerOption((o) =>
      o.setName("count").setDescription("Number to delete (max 100)").setRequired(true).setMinValue(1).setMaxValue(100)),

  // ── Warn system ──
  new SlashCommandBuilder()
    .setName("warn").setDescription("Issue a warning to a user")
    .addUserOption((o) => o.setName("user").setDescription("User to warn").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason for the warning").setRequired(true)),
  new SlashCommandBuilder()
    .setName("warns").setDescription("View a user's active warnings and MP strikes")
    .addUserOption((o) => o.setName("user").setDescription("User to check").setRequired(true)),
  new SlashCommandBuilder()
    .setName("removewarn").setDescription("Remove the most recent active warning from a user")
    .addUserOption((o) => o.setName("user").setDescription("User").setRequired(true)),
  new SlashCommandBuilder()
    .setName("clearwarns").setDescription("Remove ALL active warnings from a user")
    .addUserOption((o) => o.setName("user").setDescription("User").setRequired(true)),

  // ── MP Strike system ──
  new SlashCommandBuilder()
    .setName("strikes").setDescription("View a user's MP strikes")
    .addUserOption((o) => o.setName("user").setDescription("User to check").setRequired(true)),
  new SlashCommandBuilder()
    .setName("removestrike").setDescription("Remove the most recent MP strike from a user")
    .addUserOption((o) => o.setName("user").setDescription("User").setRequired(true)),
  new SlashCommandBuilder()
    .setName("clearstrikes").setDescription("Remove ALL MP strikes from a user (clears punishment)")
    .addUserOption((o) => o.setName("user").setDescription("User").setRequired(true)),

  // MP alert config
  new SlashCommandBuilder()
    .setName("setmpalert")
    .setDescription("Set the role and channel to ping when a user reaches 3 MP strikes")
    .addRoleOption((o) => o.setName("role").setDescription("Role to ping").setRequired(true))
    .addChannelOption((o) => o.setName("channel").setDescription("Channel to post the alert in").setRequired(true)),
].map((cmd) => cmd.toJSON());

// ─── Client ───────────────────────────────────────────────────────────────────
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages] });

client.once(Events.ClientReady, async (c) => {
  logger.info({ tag: c.user.tag }, "Discord bot is online!");
  const rest = new REST({ version: "10" }).setToken(token!);
  try {
    await rest.put(Routes.applicationCommands(c.user.id), { body: commands });
    logger.info("Slash commands registered globally.");
  } catch (err) { logger.error({ err }, "Failed to register slash commands"); }
  const cfg = loadConfig();
  if (!cfg.paused) await postScheduledMessage();
  startScheduler();
});

// ─── Interaction handler ──────────────────────────────────────────────────────
client.on(Events.InteractionCreate, async (interaction: Interaction) => {
  if (interaction.isChatInputCommand()) {
    const { commandName } = interaction;

    const HOSTING_ONLY = new Set([
      "log", "announce", "setmessage", "settime",
      "pause", "resume", "postnow", "addchannel", "removechannel", "setmpalert",
    ]);
    const MOD_ONLY = new Set([
      "purge", "warn", "removewarn", "clearwarns",
      "removestrike", "clearstrikes",
    ]);

    if (HOSTING_ONLY.has(commandName) && !hasHostingPerms(interaction)) {
      await interaction.reply({ content: "❌ You need the **hosting perms** role to use this command.", ephemeral: true });
      return;
    }
    if (MOD_ONLY.has(commandName) && !hasChatModPerms(interaction)) {
      await interaction.reply({ content: "❌ You need the **chat moderator** role to use this command.", ephemeral: true });
      return;
    }

    // ── Basic ──────────────────────────────────────────────────────────────────
    if (commandName === "hello") {
      await interaction.reply("Hi there! I am alive and so happy to be here!");

    } else if (commandName === "ping") {
      await interaction.reply(`Pong! Latency: ${client.ws.ping}ms`);

    } else if (commandName === "help") {
      await interaction.reply({
        ephemeral: true,
        content:
          "**— Event Logs —**\n" +
          "`/log` — Submit an event log\n" +
          "`/loghistory` — View recent logs\n" +
          "`/stats` — Participation stats\n" +
          "`/hoststats name` — Full history for one person\n\n" +
          "**— Warn System —**\n" +
          "`/warn @user reason` — Issue a warn (auto-triggers strikes)\n" +
          "`/warns @user` — View warns + strikes for a user\n" +
          "`/removewarn @user` — Remove their most recent warn\n" +
          "`/clearwarns @user` — Remove ALL warns for a user\n\n" +
          "**— MP Strikes —**\n" +
          "`/strikes @user` — View a user's MP strikes\n" +
          "`/removestrike @user` — Remove their most recent strike\n" +
          "`/clearstrikes @user` — Remove ALL strikes (clears punishment)\n" +
          "`/setmpalert @role #channel` — Set punishment ping destination\n\n" +
          "**— Moderation —**\n" +
          "`/purge <count>` — Delete messages, skipping pinned\n\n" +
          "**— Scheduling —**\n" +
          "`/setmessage` · `/previewmessage` · `/postnow` · `/pause` · `/resume` · `/settime`\n\n" +
          "**— Channels —**\n" +
          "`/addchannel` · `/removechannel` · `/listchannels`\n\n" +
          "**— Other —**\n" +
          "`/announce` · `/ping` · `/hello`",
      });

    // ── Scheduling ─────────────────────────────────────────────────────────────
    } else if (commandName === "previewmessage") {
      await interaction.reply({ content: `**Current scheduled message:**\n\n${loadMessage()}`, ephemeral: true });

    } else if (commandName === "postnow") {
      await interaction.deferReply({ ephemeral: true });
      await postScheduledMessage();
      await interaction.editReply("✅ Message posted to all channels!");

    } else if (commandName === "pause") {
      const cfg = loadConfig();
      if (cfg.paused) { await interaction.reply({ content: "Already paused.", ephemeral: true }); return; }
      cfg.paused = true; saveConfig(cfg);
      await interaction.reply({ content: "⏸️ Scheduled posts paused.", ephemeral: true });

    } else if (commandName === "resume") {
      const cfg = loadConfig();
      if (!cfg.paused) { await interaction.reply({ content: "Already running.", ephemeral: true }); return; }
      cfg.paused = false; saveConfig(cfg);
      await interaction.reply({ content: "▶️ Scheduled posts resumed.", ephemeral: true });

    } else if (commandName === "settime") {
      const raw = interaction.options.getString("times", true).trim();
      const cfg = loadConfig();
      if (raw.toLowerCase() === "clear") {
        cfg.scheduledTimes = []; cfg.lastPostedDates = {}; saveConfig(cfg); startScheduler();
        await interaction.reply({ content: "✅ Cleared. Back to 6-hour interval.", ephemeral: true });
      } else {
        const times = raw.split(",").map((t) => t.trim());
        const invalid = times.filter((t) => !/^\d{2}:\d{2}$/.test(t));
        if (invalid.length) {
          await interaction.reply({ content: `❌ Invalid: \`${invalid.join(", ")}\`. Use HH:MM e.g. \`09:00,21:00\`.`, ephemeral: true });
        } else {
          cfg.scheduledTimes = times; cfg.lastPostedDates = {}; saveConfig(cfg); startScheduler();
          await interaction.reply({ content: `✅ Will post daily at **${times.join(", ")} UTC**.`, ephemeral: true });
        }
      }

    } else if (commandName === "setmessage") {
      const modal = new ModalBuilder().setCustomId("setmessage_modal").setTitle("Edit Scheduled Message");
      modal.addComponents(new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("message_input").setLabel("New message")
          .setStyle(TextInputStyle.Paragraph).setValue(loadMessage()).setMaxLength(2000).setRequired(true),
      ));
      await interaction.showModal(modal);

    // ── Channels ───────────────────────────────────────────────────────────────
    } else if (commandName === "listchannels") {
      const ids = loadChannels(), cfg = loadConfig();
      const timeInfo = cfg.scheduledTimes.length ? `Daily at **${cfg.scheduledTimes.join(", ")} UTC**` : `Every **6 hours**`;
      const status = cfg.paused ? " ⏸️ (paused)" : "";
      await interaction.reply({
        content: ids.length
          ? `**Posting ${timeInfo}${status}:**\n${ids.map((id) => `<#${id}>`).join("\n")}`
          : "No channels configured. Use `/addchannel`.",
        ephemeral: true,
      });

    } else if (commandName === "addchannel") {
      const channel = interaction.options.getChannel("channel", true);
      const ids = loadChannels();
      if (ids.includes(channel.id)) {
        await interaction.reply({ content: `<#${channel.id}> is already in the list.`, ephemeral: true });
      } else {
        ids.push(channel.id); saveChannels(ids);
        await interaction.reply({ content: `✅ <#${channel.id}> added!`, ephemeral: true });
      }

    } else if (commandName === "removechannel") {
      const channel = interaction.options.getChannel("channel", true);
      const ids = loadChannels(), updated = ids.filter((id) => id !== channel.id);
      if (updated.length === ids.length) {
        await interaction.reply({ content: `<#${channel.id}> wasn't in the list.`, ephemeral: true });
      } else {
        saveChannels(updated);
        await interaction.reply({ content: `✅ <#${channel.id}> removed.`, ephemeral: true });
      }

    // ── Event logs ─────────────────────────────────────────────────────────────
    } else if (commandName === "log") {
      const modal = new ModalBuilder().setCustomId("log_modal").setTitle("Submit Event Log");
      modal.addComponents(
        new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
          new TextInputBuilder().setCustomId("host").setLabel("Host (your code-name)").setStyle(TextInputStyle.Short).setRequired(true),
        ),
        new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
          new TextInputBuilder().setCustomId("event_type").setLabel("Event type (MISSION/HARDCORE/OPERATION/TRAINING)")
            .setStyle(TextInputStyle.Short).setRequired(true),
        ),
        new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
          new TextInputBuilder().setCustomId("attendees").setLabel("Attendees (comma-separated names)")
            .setStyle(TextInputStyle.Short).setRequired(true).setPlaceholder("Alpha, Bravo, Charlie"),
        ),
        new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
          new TextInputBuilder().setCustomId("feedback").setLabel("Feedback").setStyle(TextInputStyle.Paragraph).setRequired(true),
        ),
      );
      await interaction.showModal(modal);

    } else if (commandName === "loghistory") {
      const count = Math.min(interaction.options.getInteger("count") ?? 5, 10);
      const logs = loadLogs();
      if (!logs.length) {
        await interaction.reply({ content: "No event logs yet.", ephemeral: true });
      } else {
        const recent = logs.slice(-count).reverse();
        const lines = recent.map((l) => {
          const date = new Date(l.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
          const n = l.attendeeCount ?? l.attendeeList?.length ?? 0;
          return `**${date}** — **${l.eventType}** hosted by **${l.host}** · ${n} attendee${n !== 1 ? "s" : ""}\nAttendees: ${l.attendees}\nFeedback: ${l.feedback}`;
        });
        await interaction.reply({ content: `**Last ${recent.length} log(s):**\n\n${lines.join("\n\n")}`, ephemeral: true });
      }

    } else if (commandName === "stats") {
      const logs = loadLogs();
      if (!logs.length) {
        await interaction.reply({ content: "No event logs yet.", ephemeral: true });
      } else {
        const typeCounts: Record<string, number> = {};
        const personHosted: Record<string, number> = {};
        const personAttended: Record<string, number> = {};
        const personTotal: Record<string, number> = {};
        for (const l of logs) {
          const type = l.eventType.toUpperCase();
          typeCounts[type] = (typeCounts[type] ?? 0) + 1;
          const host = l.host.trim();
          personHosted[host] = (personHosted[host] ?? 0) + 1;
          personTotal[host]  = (personTotal[host] ?? 0) + 1;
          for (const a of (l.attendeeList ?? [])) {
            const name = a.trim();
            personAttended[name] = (personAttended[name] ?? 0) + 1;
            if (name.toLowerCase() !== host.toLowerCase()) personTotal[name] = (personTotal[name] ?? 0) + 1;
          }
        }
        const total = logs.reduce((s, l) => s + (l.attendeeCount ?? 0), 0);
        const typeLines = Object.entries(typeCounts).sort((a, b) => b[1] - a[1]).map(([t, n]) => `  **${t}**: ${n}`);
        const partLines = Object.entries(personTotal).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([name, n]) => {
          const h = personHosted[name] ?? 0, att = personAttended[name] ?? 0;
          const parts: string[] = [];
          if (h) parts.push(`${h} hosted`);
          if (att) parts.push(`${att} attended`);
          return `  **${name}**: ${n} event${n !== 1 ? "s" : ""} (${parts.join(", ")})`;
        });
        await interaction.reply({
          content: [
            `**📊 Event Stats — ${logs.length} total · ${total} total attendees**`,
            `\n**By type:**\n${typeLines.join("\n")}`,
            `\n**Participation (hosted + attended):**\n${partLines.join("\n") || "  None yet"}`,
          ].join("\n"),
          ephemeral: true,
        });
      }

    } else if (commandName === "hoststats") {
      const name = interaction.options.getString("name", true).trim();
      const nl = name.toLowerCase();
      const logs = loadLogs();
      const hosted   = logs.filter((l) => l.host.toLowerCase() === nl);
      const attended = logs.filter((l) => l.host.toLowerCase() !== nl && (l.attendeeList ?? []).some((a) => a.toLowerCase() === nl));
      if (!hosted.length && !attended.length) {
        await interaction.reply({ content: `No events found for **${name}**. Check spelling — capitalisation doesn't matter.`, ephemeral: true });
        return;
      }
      const total = hosted.length + attended.length;
      const typeCounts: Record<string, number> = {};
      for (const l of [...hosted, ...attended]) typeCounts[l.eventType] = (typeCounts[l.eventType] ?? 0) + 1;
      const typeBreakdown = Object.entries(typeCounts).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t}: ${n}`).join(" · ");
      const fmtHosted   = hosted.slice(-5).reverse().map((l) => `  ${new Date(l.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })} — **${l.eventType}** (${l.attendeeCount ?? 0} attendees)`);
      const fmtAttended = attended.slice(-5).reverse().map((l) => `  ${new Date(l.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })} — **${l.eventType}** hosted by ${l.host}`);
      await interaction.reply({
        content: [
          `**📋 Stats for ${name} — ${total} event${total !== 1 ? "s" : ""} total**`,
          typeBreakdown,
          `\n**Hosted (${hosted.length}):**`, fmtHosted.join("\n") || "  None",
          `\n**Attended (${attended.length}):**`, fmtAttended.join("\n") || "  None",
        ].join("\n"),
        ephemeral: true,
      });

    // ── Purge ──────────────────────────────────────────────────────────────────
    } else if (commandName === "purge") {
      const count = interaction.options.getInteger("count", true);
      const channel = interaction.channel;
      if (!channel?.isTextBased()) {
        await interaction.reply({ content: "❌ Text channels only.", ephemeral: true }); return;
      }
      await interaction.deferReply({ ephemeral: true });
      const fetched = await channel.messages.fetch({ limit: count });
      const deletable = fetched.filter((m) => !m.pinned);
      if (!deletable.size) { await interaction.editReply("Nothing to delete — all messages are pinned."); return; }
      const deleted = await (channel as TextChannel).bulkDelete(deletable, true);
      const skipped = fetched.size - deleted.size;
      const msg = [`✅ Deleted **${deleted.size}** message${deleted.size !== 1 ? "s" : ""}.`];
      if (skipped) msg.push(`Skipped **${skipped}** (pinned or older than 14 days).`);
      await interaction.editReply(msg.join(" "));
      logger.info({ channelId: channel.id, deleted: deleted.size, skipped }, "Purge completed");

    // ── Warn system ────────────────────────────────────────────────────────────
    } else if (commandName === "warn") {
      const target = interaction.options.getUser("user", true);
      const reason = interaction.options.getString("reason", true);

      if (isInPunishment(target.id)) {
        await interaction.reply({
          content: `❌ **${target.tag}** is currently in punishment (3 MP strikes). Resolve their punishment before issuing more warns.`,
          ephemeral: true,
        });
        return;
      }

      await interaction.deferReply({ ephemeral: true });
      const result = await issueWarn(target.id, target.tag, reason, interaction.user.tag);
      const activeWarns   = getActiveWarns(target.id);
      const activeStrikes = getActiveStrikes(target.id);

      // DM the user
      try {
        let dm = `⚠️ You have received a warning in **${interaction.guild?.name ?? "the server"}**.\n` +
          `**Reason:** ${reason}\n**Issued by:** ${interaction.user.tag}\n\n` +
          `Active warnings this week: **${activeWarns.length}** · MP Strikes: **${activeStrikes.length}**`;
        if (result.newStrike) dm += `\n\n🚨 This warn triggered **MP Strike #${result.newStrike.strikeNumber}** (${result.newStrike.reason}).`;
        if (result.punishmentTriggered) dm += `\n\n🔴 You now have **3 MP strikes** and are in **punishment**. No further warns or strikes can be issued until it is resolved.`;
        dm += "\n\nWarnings reset after 7 days. MP Strikes must be manually removed.";
        await target.send(dm);
      } catch { /* DMs closed */ }

      // Mod reply
      const lines = [
        `⚠️ **${target.tag}** warned — *${reason}*`,
        `Warnings this week: **${activeWarns.length}** · MP Strikes: **${activeStrikes.length}**`,
      ];
      if (result.newStrike) lines.push(`🚨 Auto-triggered **MP Strike #${result.newStrike.strikeNumber}** — ${result.newStrike.reason}`);
      if (result.punishmentTriggered) lines.push(`🔴 **3 strikes reached — punishment mode active.** MP alert has been posted.`);

      logger.info({ userId: target.id, reason, newStrike: result.newStrike?.strikeNumber }, "Warn issued");
      await interaction.editReply(lines.join("\n"));

    } else if (commandName === "warns") {
      const target = interaction.options.getUser("user", true);
      const activeWarns   = getActiveWarns(target.id);
      const activeStrikes = getActiveStrikes(target.id);
      const punishment    = isInPunishment(target.id);

      const header = punishment
        ? `🔴 **${target.tag} — IN PUNISHMENT** (${activeStrikes.length} MP strikes)`
        : `**${target.tag}** — ${activeWarns.length} warn${activeWarns.length !== 1 ? "s" : ""} · ${activeStrikes.length} strike${activeStrikes.length !== 1 ? "s" : ""}`;

      const warnLines = activeWarns.map((w, i) => {
        const date = new Date(w.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
        const daysLeft = Math.ceil((WARN_TTL_MS - (Date.now() - new Date(w.timestamp).getTime())) / 86_400_000);
        return `  **W${i + 1}.** ${w.reason} — by ${w.issuedBy} on ${date} (expires ${daysLeft}d)`;
      });

      const strikeLines = activeStrikes.map((s) => {
        const date = new Date(s.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
        return `  **Strike ${s.strikeNumber}.** ${s.reason} — ${date}`;
      });

      const parts = [header];
      if (warnLines.length) parts.push(`\n**Warns (reset weekly):**\n${warnLines.join("\n")}`);
      if (strikeLines.length) parts.push(`\n**MP Strikes (manual removal only):**\n${strikeLines.join("\n")}`);
      if (!warnLines.length && !strikeLines.length) parts.push("\nNo active warns or strikes.");

      await interaction.reply({ content: parts.join("\n"), ephemeral: true });

    } else if (commandName === "removewarn") {
      const target = interaction.options.getUser("user", true);
      const removed = removeLatestWarn(target.id);
      await interaction.reply({
        content: removed
          ? `✅ Removed warn from **${target.tag}**: *${removed.reason}*`
          : `**${target.tag}** has no active warnings to remove.`,
        ephemeral: true,
      });

    } else if (commandName === "clearwarns") {
      const target = interaction.options.getUser("user", true);
      const n = clearAllWarns(target.id);
      await interaction.reply({
        content: n > 0 ? `✅ Cleared **${n}** warning${n !== 1 ? "s" : ""} for **${target.tag}**.` : `**${target.tag}** had no warnings to clear.`,
        ephemeral: true,
      });

    // ── MP Strike system ───────────────────────────────────────────────────────
    } else if (commandName === "strikes") {
      const target = interaction.options.getUser("user", true);
      const strikes = getActiveStrikes(target.id);
      const punishment = isInPunishment(target.id);
      if (!strikes.length) {
        await interaction.reply({ content: `**${target.tag}** has no MP strikes.`, ephemeral: true });
      } else {
        const lines = strikes
          .sort((a, b) => a.strikeNumber - b.strikeNumber)
          .map((s) => {
            const date = new Date(s.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
            return `  **Strike ${s.strikeNumber}** — ${s.reason} (${date})`;
          });
        const status = punishment ? "🔴 **IN PUNISHMENT**" : "";
        await interaction.reply({
          content: `**${target.tag} — ${strikes.length} MP strike${strikes.length !== 1 ? "s" : ""}** ${status}\n${lines.join("\n")}`,
          ephemeral: true,
        });
      }

    } else if (commandName === "removestrike") {
      const target = interaction.options.getUser("user", true);
      const removed = removeLatestStrike(target.id);
      const remaining = getActiveStrikes(target.id).length;
      await interaction.reply({
        content: removed
          ? `✅ Removed Strike #${removed.strikeNumber} from **${target.tag}**. Remaining strikes: **${remaining}**` +
            (remaining < 3 ? " — punishment lifted." : "")
          : `**${target.tag}** has no MP strikes to remove.`,
        ephemeral: true,
      });

    } else if (commandName === "clearstrikes") {
      const target = interaction.options.getUser("user", true);
      const n = clearAllStrikes(target.id);
      await interaction.reply({
        content: n > 0
          ? `✅ Cleared **${n}** MP strike${n !== 1 ? "s" : ""} for **${target.tag}**. Punishment lifted.`
          : `**${target.tag}** had no MP strikes to clear.`,
        ephemeral: true,
      });

    } else if (commandName === "setmpalert") {
      const role    = interaction.options.getRole("role", true);
      const channel = interaction.options.getChannel("channel", true);
      const cfg = loadConfig();
      cfg.mpAlertRoleId    = role.id;
      cfg.mpAlertChannelId = channel.id;
      saveConfig(cfg);
      await interaction.reply({
        content: `✅ MP alert set — will ping <@&${role.id}> in <#${channel.id}> when a user reaches 3 strikes.`,
        ephemeral: true,
      });

    // ── Announce ───────────────────────────────────────────────────────────────
    } else if (commandName === "announce") {
      const modal = new ModalBuilder().setCustomId("announce_modal").setTitle("Announce to All Channels");
      modal.addComponents(new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("announce_text").setLabel("Message")
          .setStyle(TextInputStyle.Paragraph).setMaxLength(2000).setRequired(true),
      ));
      await interaction.showModal(modal);
    }

  } else if (interaction.isModalSubmit()) {
    if (interaction.customId === "setmessage_modal") {
      saveMessage(interaction.fields.getTextInputValue("message_input"));
      await interaction.reply({ content: "✅ Message updated!", ephemeral: true });

    } else if (interaction.customId === "announce_modal") {
      await interaction.deferReply({ ephemeral: true });
      await postToChannels(interaction.fields.getTextInputValue("announce_text"));
      await interaction.editReply("✅ Announcement sent to all channels!");

    } else if (interaction.customId === "log_modal") {
      const host      = interaction.fields.getTextInputValue("host").trim();
      const eventType = interaction.fields.getTextInputValue("event_type").toUpperCase().trim();
      const attendees = interaction.fields.getTextInputValue("attendees");
      const feedback  = interaction.fields.getTextInputValue("feedback");
      const attendeeList = attendees.split(",").map((a) => a.trim()).filter(Boolean);
      appendLog({
        id: Date.now().toString(), timestamp: new Date().toISOString(),
        host, eventType, attendees, attendeeList, attendeeCount: attendeeList.length,
        feedback, submittedBy: interaction.user.tag,
      });
      await postToChannels(
        `**Host**: ${host}\n**Event type:** ${eventType}\n**Attendees:** ${attendees}\n**Feedback:** ${feedback}\n\n|| <@&1514024607001084107> ||`,
      );
      await interaction.reply({ content: "✅ Event log posted!", ephemeral: true });
    }
  }
});

export function startBot(): void {
  client.login(token).catch((err) => {
    logger.error({ err }, "Failed to log in to Discord");
    process.exit(1);
  });
}
