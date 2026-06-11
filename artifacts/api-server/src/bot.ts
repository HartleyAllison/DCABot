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

function hasHostingPerms(interaction: Interaction): boolean {
  return hasRole(interaction, HOSTING_PERMS_ROLE_ID);
}

function hasChatModPerms(interaction: Interaction): boolean {
  return hasRole(interaction, CHAT_MOD_ROLE_ID);
}

// ─── File paths ───────────────────────────────────────────────────────────────
const MESSAGE_FILE   = resolve("./scheduled-message.txt");
const CHANNELS_FILE  = resolve("./scheduled-channels.json");
const CONFIG_FILE    = resolve("./bot-config.json");
const LOGS_FILE      = resolve("./event-logs.json");
const WARNS_FILE     = resolve("./warnings.json");

// ─── Types ────────────────────────────────────────────────────────────────────
interface BotConfig {
  paused: boolean;
  scheduledTimes: string[];           // HH:MM UTC — if empty, use 6hr interval
  lastPostedDates: Record<string, string>; // "HH:MM" → "YYYY-MM-DD"
}

interface EventLog {
  id: string;
  timestamp: string;
  host: string;
  eventType: string;
  attendees: string;       // raw text as entered
  attendeeList: string[];  // parsed individual names (lowercase, trimmed)
  attendeeCount: number;
  feedback: string;
  submittedBy: string;
}

interface Warning {
  id: string;
  userId: string;
  username: string;
  reason: string;
  issuedBy: string;
  timestamp: string;
}

const WARN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ─── Defaults ─────────────────────────────────────────────────────────────────
const DEFAULT_MESSAGE = `Upon finishing an event, insert the log as shown:

**Host**: Your Code-Name
**Event type:** MISSION/HARDCORE/OPERATION/TRAINING
**Attendees:** @them
**Feedback:** bried feedback

|| <@&1514024607001084107> ||`;

const DEFAULT_CHANNELS: string[] = ["1513658932705628383"];
const DEFAULT_CONFIG: BotConfig = { paused: false, scheduledTimes: [], lastPostedDates: {} };

// ─── Persistence helpers ──────────────────────────────────────────────────────
function loadMessage(): string {
  if (existsSync(MESSAGE_FILE)) return readFileSync(MESSAGE_FILE, "utf-8");
  saveMessage(DEFAULT_MESSAGE);
  return DEFAULT_MESSAGE;
}
function saveMessage(text: string) { writeFileSync(MESSAGE_FILE, text, "utf-8"); }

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

function appendLog(entry: EventLog) {
  const logs = loadLogs();
  logs.push(entry);
  saveLogs(logs);
}

function loadWarnings(): Warning[] {
  if (existsSync(WARNS_FILE)) return JSON.parse(readFileSync(WARNS_FILE, "utf-8"));
  return [];
}
function saveWarnings(warns: Warning[]) { writeFileSync(WARNS_FILE, JSON.stringify(warns, null, 2), "utf-8"); }

function getActiveWarnings(userId: string): Warning[] {
  const now = Date.now();
  return loadWarnings().filter(
    (w) => w.userId === userId && now - new Date(w.timestamp).getTime() < WARN_TTL_MS,
  );
}

function addWarning(entry: Warning): void {
  const warns = loadWarnings();
  warns.push(entry);
  saveWarnings(warns);
}

// ─── Scheduler ────────────────────────────────────────────────────────────────
const INTERVAL_MS = 6 * 60 * 60 * 1000;
let intervalTimer: ReturnType<typeof setInterval> | null = null;

function todayUTC(): string {
  return new Date().toISOString().slice(0, 10); // "YYYY-MM-DD"
}

function currentTimeUTC(): string {
  const now = new Date();
  const hh = String(now.getUTCHours()).padStart(2, "0");
  const mm = String(now.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function startScheduler(): void {
  if (intervalTimer) clearInterval(intervalTimer);

  const cfg = loadConfig();

  if (cfg.scheduledTimes.length > 0) {
    // Minute-by-minute check against configured times
    intervalTimer = setInterval(async () => {
      const config = loadConfig();
      if (config.paused) return;
      const now = currentTimeUTC();
      const today = todayUTC();
      if (config.scheduledTimes.includes(now) && config.lastPostedDates[now] !== today) {
        config.lastPostedDates[now] = today;
        saveConfig(config);
        await postScheduledMessage().catch((err) =>
          logger.error({ err }, "Unhandled error in scheduled post"),
        );
      }
    }, 60_000);
    logger.info({ times: cfg.scheduledTimes }, "Scheduler running on fixed times (UTC)");
  } else {
    // Fall back to 6-hour interval
    intervalTimer = setInterval(async () => {
      const config = loadConfig();
      if (config.paused) return;
      await postScheduledMessage().catch((err) =>
        logger.error({ err }, "Unhandled error in scheduled post"),
      );
    }, INTERVAL_MS);
    logger.info("Scheduler running on 6-hour interval");
  }
}

// ─── Post helpers ─────────────────────────────────────────────────────────────
async function postScheduledMessage(): Promise<void> {
  const message = loadMessage();
  const channelIds = loadChannels();
  for (const channelId of channelIds) {
    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel?.isTextBased()) { logger.warn({ channelId }, "Not a text channel"); continue; }
      await (channel as TextChannel).send(message);
      logger.info({ channelId }, "Posted scheduled message");
    } catch (err) {
      logger.error({ err, channelId }, "Failed to post scheduled message");
    }
  }
}

async function postToChannels(content: string): Promise<void> {
  const channelIds = loadChannels();
  for (const channelId of channelIds) {
    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel?.isTextBased()) continue;
      await (channel as TextChannel).send(content);
    } catch (err) {
      logger.error({ err, channelId }, "Failed to post to channel");
    }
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
    .setDescription("Set fixed daily post times in UTC (e.g. 09:00,21:00) — leave blank to use 6hr interval")
    .addStringOption((opt) =>
      opt.setName("times").setDescription("Comma-separated HH:MM UTC times, or 'clear' to reset").setRequired(true),
    ),

  // Channels
  new SlashCommandBuilder()
    .setName("addchannel")
    .setDescription("Add a channel to the scheduled post list")
    .addChannelOption((opt) => opt.setName("channel").setDescription("Channel to add").setRequired(true)),
  new SlashCommandBuilder()
    .setName("removechannel")
    .setDescription("Remove a channel from the scheduled post list")
    .addChannelOption((opt) => opt.setName("channel").setDescription("Channel to remove").setRequired(true)),
  new SlashCommandBuilder().setName("listchannels").setDescription("List all channels the bot posts to"),

  // Event logs
  new SlashCommandBuilder().setName("log").setDescription("Submit an event log"),
  new SlashCommandBuilder()
    .setName("loghistory")
    .setDescription("Show recent event logs")
    .addIntegerOption((opt) =>
      opt.setName("count").setDescription("How many to show (default 5, max 10)").setRequired(false),
    ),
  new SlashCommandBuilder().setName("stats").setDescription("Show event counts by type"),

  // Announce
  new SlashCommandBuilder().setName("announce").setDescription("Send a one-off message to all configured channels"),
  new SlashCommandBuilder()
    .setName("purge")
    .setDescription("Delete messages in this channel, skipping pinned ones")
    .addIntegerOption((opt) =>
      opt.setName("count").setDescription("Number of messages to delete (max 100)").setRequired(true).setMinValue(1).setMaxValue(100),
    ),
  new SlashCommandBuilder()
    .setName("warn")
    .setDescription("Issue a warning to a user (resets after 7 days)")
    .addUserOption((opt) => opt.setName("user").setDescription("User to warn").setRequired(true))
    .addStringOption((opt) => opt.setName("reason").setDescription("Reason for the warning").setRequired(true)),
  new SlashCommandBuilder()
    .setName("warnings")
    .setDescription("Check a user's active warnings")
    .addUserOption((opt) => opt.setName("user").setDescription("User to check").setRequired(true)),
  new SlashCommandBuilder()
    .setName("clearwarns")
    .setDescription("Clear all active warnings for a user")
    .addUserOption((opt) => opt.setName("user").setDescription("User to clear warns for").setRequired(true)),
  new SlashCommandBuilder()
    .setName("hoststats")
    .setDescription("Look up a specific person's full event history")
    .addStringOption((opt) =>
      opt.setName("name").setDescription("Their code-name (must match how it was typed in logs)").setRequired(true),
    ),
].map((cmd) => cmd.toJSON());

// ─── Client ───────────────────────────────────────────────────────────────────
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages] });

client.once(Events.ClientReady, async (c) => {
  logger.info({ tag: c.user.tag }, "Discord bot is online!");
  const rest = new REST({ version: "10" }).setToken(token!);
  try {
    await rest.put(Routes.applicationCommands(c.user.id), { body: commands });
    logger.info("Slash commands registered globally.");
  } catch (err) {
    logger.error({ err }, "Failed to register slash commands");
  }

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
      "pause", "resume", "postnow",
      "addchannel", "removechannel",
    ]);

    const MOD_ONLY = new Set(["purge", "warn", "clearwarns"]);

    if (HOSTING_ONLY.has(commandName) && !hasHostingPerms(interaction)) {
      await interaction.reply({
        content: "❌ You need the **hosting perms** role to use this command.",
        ephemeral: true,
      });
      return;
    }

    if (MOD_ONLY.has(commandName) && !hasChatModPerms(interaction)) {
      await interaction.reply({
        content: "❌ You need the **chat moderator** role to use this command.",
        ephemeral: true,
      });
      return;
    }

    // ── Basic ──
    if (commandName === "hello") {
      await interaction.reply("Hi there! I am alive and so happy to be here!");

    } else if (commandName === "ping") {
      await interaction.reply(`Pong! Latency: ${client.ws.ping}ms`);

    } else if (commandName === "help") {
      await interaction.reply({
        content:
          "**Available commands:**\n" +
          "`/log` — Submit an event log\n" +
          "`/loghistory` — View recent event logs\n" +
          "`/stats` — Event counts by type\n" +
          "`/announce` — Send a one-off message to all channels\n" +
          "`/setmessage` — Edit the scheduled reminder\n" +
          "`/previewmessage` — Preview the scheduled reminder\n" +
          "`/postnow` — Post the reminder right now\n" +
          "`/pause` — Pause scheduled posts\n" +
          "`/resume` — Resume scheduled posts\n" +
          "`/settime` — Set fixed daily post times (UTC)\n" +
          "`/warn @user reason` — Warn a user (resets after 7 days)\n" +
          "`/warnings @user` — Check a user's active warnings\n" +
          "`/clearwarns @user` — Clear all warnings for a user\n" +
          "`/hoststats name` — Full event history for one person\n" +
          "`/purge <count>` — Delete messages, skipping pinned ones\n" +
          "`/addchannel` — Add a channel to the post list\n" +
          "`/removechannel` — Remove a channel\n" +
          "`/listchannels` — List configured channels\n" +
          "`/ping` — Check response time\n" +
          "`/hello` — Say hi",
        ephemeral: true,
      });

    // ── Scheduling ──
    } else if (commandName === "previewmessage") {
      await interaction.reply({ content: `**Current scheduled message:**\n\n${loadMessage()}`, ephemeral: true });

    } else if (commandName === "postnow") {
      await interaction.deferReply({ ephemeral: true });
      await postScheduledMessage();
      await interaction.editReply("✅ Message posted to all channels!");

    } else if (commandName === "pause") {
      const cfg = loadConfig();
      if (cfg.paused) {
        await interaction.reply({ content: "Already paused.", ephemeral: true });
      } else {
        cfg.paused = true;
        saveConfig(cfg);
        logger.info("Scheduled posts paused");
        await interaction.reply({ content: "⏸️ Scheduled posts paused.", ephemeral: true });
      }

    } else if (commandName === "resume") {
      const cfg = loadConfig();
      if (!cfg.paused) {
        await interaction.reply({ content: "Already running.", ephemeral: true });
      } else {
        cfg.paused = false;
        saveConfig(cfg);
        logger.info("Scheduled posts resumed");
        await interaction.reply({ content: "▶️ Scheduled posts resumed.", ephemeral: true });
      }

    } else if (commandName === "settime") {
      const raw = interaction.options.getString("times", true).trim();
      const cfg = loadConfig();
      if (raw.toLowerCase() === "clear") {
        cfg.scheduledTimes = [];
        cfg.lastPostedDates = {};
        saveConfig(cfg);
        startScheduler();
        await interaction.reply({ content: "✅ Cleared. Back to 6-hour interval.", ephemeral: true });
      } else {
        const times = raw.split(",").map((t) => t.trim());
        const valid = /^\d{2}:\d{2}$/;
        const invalid = times.filter((t) => !valid.test(t));
        if (invalid.length > 0) {
          await interaction.reply({ content: `❌ Invalid format: \`${invalid.join(", ")}\`. Use HH:MM (e.g. \`09:00,21:00\`).`, ephemeral: true });
        } else {
          cfg.scheduledTimes = times;
          cfg.lastPostedDates = {};
          saveConfig(cfg);
          startScheduler();
          await interaction.reply({ content: `✅ Will post daily at: **${times.join(", ")} UTC**.`, ephemeral: true });
        }
      }

    } else if (commandName === "setmessage") {
      const modal = new ModalBuilder().setCustomId("setmessage_modal").setTitle("Edit Scheduled Message");
      const input = new TextInputBuilder()
        .setCustomId("message_input").setLabel("New message")
        .setStyle(TextInputStyle.Paragraph).setValue(loadMessage()).setMaxLength(2000).setRequired(true);
      modal.addComponents(new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(input));
      await interaction.showModal(modal);

    // ── Channels ──
    } else if (commandName === "listchannels") {
      const ids = loadChannels();
      const cfg = loadConfig();
      const timeInfo = cfg.scheduledTimes.length > 0
        ? `Daily at **${cfg.scheduledTimes.join(", ")} UTC**`
        : `Every **6 hours**`;
      const status = cfg.paused ? " ⏸️ (paused)" : "";
      if (ids.length === 0) {
        await interaction.reply({ content: "No channels configured. Use `/addchannel` to add one.", ephemeral: true });
      } else {
        await interaction.reply({
          content: `**Posting ${timeInfo}${status}:**\n${ids.map((id) => `<#${id}>`).join("\n")}`,
          ephemeral: true,
        });
      }

    } else if (commandName === "addchannel") {
      const channel = interaction.options.getChannel("channel", true);
      const ids = loadChannels();
      if (ids.includes(channel.id)) {
        await interaction.reply({ content: `<#${channel.id}> is already in the list.`, ephemeral: true });
      } else {
        ids.push(channel.id);
        saveChannels(ids);
        await interaction.reply({ content: `✅ <#${channel.id}> added!`, ephemeral: true });
      }

    } else if (commandName === "removechannel") {
      const channel = interaction.options.getChannel("channel", true);
      const ids = loadChannels();
      const updated = ids.filter((id) => id !== channel.id);
      if (updated.length === ids.length) {
        await interaction.reply({ content: `<#${channel.id}> wasn't in the list.`, ephemeral: true });
      } else {
        saveChannels(updated);
        await interaction.reply({ content: `✅ <#${channel.id}> removed.`, ephemeral: true });
      }

    // ── Event logs ──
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
          new TextInputBuilder().setCustomId("attendees").setLabel("Attendees (comma-separated names)").setStyle(TextInputStyle.Short).setRequired(true).setPlaceholder("Alpha, Bravo, Charlie"),
        ),
        new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
          new TextInputBuilder().setCustomId("feedback").setLabel("Feedback").setStyle(TextInputStyle.Paragraph).setRequired(true),
        ),
      );
      await interaction.showModal(modal);

    } else if (commandName === "loghistory") {
      const count = Math.min(interaction.options.getInteger("count") ?? 5, 10);
      const logs = loadLogs();
      if (logs.length === 0) {
        await interaction.reply({ content: "No event logs yet.", ephemeral: true });
      } else {
        const recent = logs.slice(-count).reverse();
        const lines = recent.map((l) => {
          const date = new Date(l.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
          const count = l.attendeeCount ?? (l.attendeeList?.length ?? 0);
          return `**${date}** — **${l.eventType}** hosted by **${l.host}** · ${count} attendee${count !== 1 ? "s" : ""}\nAttendees: ${l.attendees}\nFeedback: ${l.feedback}`;
        });
        await interaction.reply({ content: `**Last ${recent.length} event log(s):**\n\n${lines.join("\n\n")}`, ephemeral: true });
      }

    } else if (commandName === "stats") {
      const logs = loadLogs();
      if (logs.length === 0) {
        await interaction.reply({ content: "No event logs yet.", ephemeral: true });
      } else {
        // Event type counts
        const typeCounts: Record<string, number> = {};

        // Per-person: hosted, attended, total participation
        const personHosted: Record<string, number>       = {};
        const personAttended: Record<string, number>     = {};
        const personTotal: Record<string, number>        = {};

        for (const l of logs) {
          const type = l.eventType.toUpperCase();
          typeCounts[type] = (typeCounts[type] ?? 0) + 1;

          const host = l.host.trim();
          personHosted[host]  = (personHosted[host] ?? 0) + 1;
          personTotal[host]   = (personTotal[host] ?? 0) + 1;

          for (const a of (l.attendeeList ?? [])) {
            const name = a.trim();
            personAttended[name] = (personAttended[name] ?? 0) + 1;
            // Only count toward total if they weren't also the host of this event
            if (name.toLowerCase() !== host.toLowerCase()) {
              personTotal[name] = (personTotal[name] ?? 0) + 1;
            }
          }
        }

        const totalAttendees = logs.reduce((s, l) => s + (l.attendeeCount ?? 0), 0);

        const typeLines = Object.entries(typeCounts)
          .sort((a, b) => b[1] - a[1])
          .map(([t, n]) => `  **${t}**: ${n}`);

        const participationLines = Object.entries(personTotal)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 15)
          .map(([name, total]) => {
            const hosted   = personHosted[name] ?? 0;
            const attended = personAttended[name] ?? 0;
            const parts: string[] = [];
            if (hosted)   parts.push(`${hosted} hosted`);
            if (attended) parts.push(`${attended} attended`);
            return `  **${name}**: ${total} event${total !== 1 ? "s" : ""} (${parts.join(", ")})`;
          });

        const output: string[] = [
          `**📊 Event Stats — ${logs.length} total · ${totalAttendees} total attendees**`,
          `\n**By type:**\n${typeLines.join("\n")}`,
          `\n**Participation (hosted + attended):**\n${participationLines.length ? participationLines.join("\n") : "  None yet"}`,
        ];

        await interaction.reply({ content: output.join("\n"), ephemeral: true });
      }

    // ── Purge ──
    } else if (commandName === "purge") {
      const count = interaction.options.getInteger("count", true);
      const channel = interaction.channel;
      if (!channel?.isTextBased()) {
        await interaction.reply({ content: "❌ This command can only be used in a text channel.", ephemeral: true });
        return;
      }
      await interaction.deferReply({ ephemeral: true });
      const fetched = await channel.messages.fetch({ limit: count });
      const deletable = fetched.filter((m) => !m.pinned);
      if (deletable.size === 0) {
        await interaction.editReply("Nothing to delete — all fetched messages are pinned.");
        return;
      }
      const textChannel = channel as TextChannel;
      const deleted = await textChannel.bulkDelete(deletable, true);
      const skipped = fetched.size - deleted.size;
      const parts = [`✅ Deleted **${deleted.size}** message${deleted.size !== 1 ? "s" : ""}.`];
      if (skipped > 0) parts.push(`Skipped **${skipped}** (pinned or older than 14 days).`);
      await interaction.editReply(parts.join(" "));
      logger.info({ channelId: channel.id, deleted: deleted.size, skipped }, "Purge completed");

    // ── Warn ──
    } else if (commandName === "warn") {
      const target = interaction.options.getUser("user", true);
      const reason = interaction.options.getString("reason", true);
      const entry: Warning = {
        id: Date.now().toString(),
        userId: target.id,
        username: target.tag,
        reason,
        issuedBy: interaction.user.tag,
        timestamp: new Date().toISOString(),
      };
      addWarning(entry);
      const active = getActiveWarnings(target.id);
      const warnCount = active.length;
      try {
        await target.send(
          `⚠️ You have received a warning in **${interaction.guild?.name ?? "the server"}**.\n` +
          `**Reason:** ${reason}\n` +
          `**Issued by:** ${interaction.user.tag}\n\n` +
          `You now have **${warnCount}** active warning${warnCount !== 1 ? "s" : ""} (warnings reset after 7 days).`,
        );
      } catch {
        // DMs may be closed — still log the warn
      }
      logger.info({ userId: target.id, reason }, "Warning issued");
      await interaction.reply({
        content:
          `⚠️ **${target.tag}** has been warned.\n` +
          `**Reason:** ${reason}\n` +
          `**Active warnings:** ${warnCount}`,
        ephemeral: true,
      });

    } else if (commandName === "warnings") {
      const target = interaction.options.getUser("user", true);
      const active = getActiveWarnings(target.id);
      if (active.length === 0) {
        await interaction.reply({ content: `**${target.tag}** has no active warnings.`, ephemeral: true });
      } else {
        const lines = active.map((w, i) => {
          const date = new Date(w.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
          const expiresIn = Math.ceil((WARN_TTL_MS - (Date.now() - new Date(w.timestamp).getTime())) / 86_400_000);
          return `**${i + 1}.** ${w.reason} — issued by ${w.issuedBy} on ${date} (expires in ${expiresIn}d)`;
        });
        await interaction.reply({
          content: `**${target.tag} — ${active.length} active warning${active.length !== 1 ? "s" : ""}:**\n${lines.join("\n")}`,
          ephemeral: true,
        });
      }

    // ── Clear warns ──
    } else if (commandName === "clearwarns") {
      const target = interaction.options.getUser("user", true);
      const all = loadWarnings();
      const remaining = all.filter((w) => w.userId !== target.id);
      const cleared = all.length - remaining.length;
      saveWarnings(remaining);
      logger.info({ userId: target.id, cleared }, "Warnings cleared");
      await interaction.reply({
        content: cleared > 0
          ? `✅ Cleared **${cleared}** warning${cleared !== 1 ? "s" : ""} for **${target.tag}**.`
          : `**${target.tag}** had no warnings to clear.`,
        ephemeral: true,
      });

    // ── Host stats ──
    } else if (commandName === "hoststats") {
      const name = interaction.options.getString("name", true).trim();
      const nameLower = name.toLowerCase();
      const logs = loadLogs();

      const hostedLogs  = logs.filter((l) => l.host.toLowerCase() === nameLower);
      const attendedLogs = logs.filter(
        (l) =>
          l.host.toLowerCase() !== nameLower &&
          (l.attendeeList ?? []).some((a) => a.toLowerCase() === nameLower),
      );

      if (hostedLogs.length === 0 && attendedLogs.length === 0) {
        await interaction.reply({
          content: `No events found for **${name}**. Make sure the spelling matches exactly how it was typed in the log.`,
          ephemeral: true,
        });
        return;
      }

      const total = hostedLogs.length + attendedLogs.length;

      // Event type breakdown
      const typeCounts: Record<string, number> = {};
      for (const l of [...hostedLogs, ...attendedLogs]) {
        typeCounts[l.eventType] = (typeCounts[l.eventType] ?? 0) + 1;
      }
      const typeBreakdown = Object.entries(typeCounts)
        .sort((a, b) => b[1] - a[1])
        .map(([t, n]) => `${t}: ${n}`)
        .join(" · ");

      // Recent hosted
      const recentHosted = hostedLogs
        .slice(-5)
        .reverse()
        .map((l) => {
          const date = new Date(l.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
          return `  ${date} — **${l.eventType}** (${l.attendeeCount ?? 0} attendees)`;
        });

      // Recent attended
      const recentAttended = attendedLogs
        .slice(-5)
        .reverse()
        .map((l) => {
          const date = new Date(l.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
          return `  ${date} — **${l.eventType}** hosted by ${l.host}`;
        });

      const parts: string[] = [
        `**📋 Stats for ${name} — ${total} event${total !== 1 ? "s" : ""} total**`,
        `${typeBreakdown}`,
        `\n**Hosted (${hostedLogs.length}):**`,
        recentHosted.length ? recentHosted.join("\n") : "  None",
        `\n**Attended (${attendedLogs.length}):**`,
        recentAttended.length ? recentAttended.join("\n") : "  None",
      ];

      await interaction.reply({ content: parts.join("\n"), ephemeral: true });

    // ── Announce ──
    } else if (commandName === "announce") {
      const modal = new ModalBuilder().setCustomId("announce_modal").setTitle("Announce to All Channels");
      modal.addComponents(
        new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
          new TextInputBuilder().setCustomId("announce_text").setLabel("Message")
            .setStyle(TextInputStyle.Paragraph).setMaxLength(2000).setRequired(true),
        ),
      );
      await interaction.showModal(modal);
    }

  } else if (interaction.isModalSubmit()) {

    if (interaction.customId === "setmessage_modal") {
      saveMessage(interaction.fields.getTextInputValue("message_input"));
      await interaction.reply({ content: "✅ Message updated!", ephemeral: true });

    } else if (interaction.customId === "announce_modal") {
      await interaction.deferReply({ ephemeral: true });
      const text = interaction.fields.getTextInputValue("announce_text");
      await postToChannels(text);
      await interaction.editReply("✅ Announcement sent to all channels!");

    } else if (interaction.customId === "log_modal") {
      const host      = interaction.fields.getTextInputValue("host").trim();
      const eventType = interaction.fields.getTextInputValue("event_type").toUpperCase().trim();
      const attendees = interaction.fields.getTextInputValue("attendees");
      const feedback  = interaction.fields.getTextInputValue("feedback");

      const attendeeList = attendees
        .split(",")
        .map((a) => a.trim())
        .filter((a) => a.length > 0);

      const entry: EventLog = {
        id: Date.now().toString(),
        timestamp: new Date().toISOString(),
        host,
        eventType,
        attendees,
        attendeeList,
        attendeeCount: attendeeList.length,
        feedback,
        submittedBy: interaction.user.tag,
      };
      appendLog(entry);

      const formatted =
        `**Host**: ${host}\n` +
        `**Event type:** ${eventType}\n` +
        `**Attendees:** ${attendees}\n` +
        `**Feedback:** ${feedback}\n\n` +
        `|| <@&1514024607001084107> ||`;

      await postToChannels(formatted);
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
