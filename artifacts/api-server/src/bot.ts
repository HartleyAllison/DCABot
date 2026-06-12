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
  EmbedBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionsBitField,
  type Interaction,
  type TextChannel,
  type Guild,
  type ButtonInteraction,
  type ModalActionRowComponentBuilder,
  type MessageActionRowComponentBuilder,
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
const hasHostingPerms = (i: Interaction) => hasRole(i, HOSTING_PERMS_ROLE_ID);
const hasChatModPerms = (i: Interaction) => hasRole(i, CHAT_MOD_ROLE_ID);

function hasStrikeIssuerPerms(interaction: Interaction): boolean {
  const cfg = loadConfig();
  if (cfg.mpStrikeIssuerRoleId) return hasRole(interaction, cfg.mpStrikeIssuerRoleId);
  return hasChatModPerms(interaction); // fall back to chat mod if not configured yet
}

// ─── File paths ───────────────────────────────────────────────────────────────
const MESSAGE_FILE      = resolve("./scheduled-message.txt");
const CHANNELS_FILE     = resolve("./scheduled-channels.json");
const CONFIG_FILE       = resolve("./bot-config.json");
const LOGS_FILE         = resolve("./event-logs.json");
const MP_WARNS_FILE     = resolve("./mp-warnings.json");
const MP_STRIKES_FILE   = resolve("./mp-strikes.json");
const SRV_WARNS_FILE    = resolve("./server-warnings.json");
const CHAT_STRIKES_FILE = resolve("./chat-strikes.json");
const TEMP_MUTES_FILE   = resolve("./temp-mutes.json");
const PANELS_FILE       = resolve("./panels.json");
const FILTER_FILE       = resolve("./filter-words.json");

// ─── Types ────────────────────────────────────────────────────────────────────
interface StrikePingConfig {
  roleId: string | null;
  channelId: string | null;
}

interface BotConfig {
  paused: boolean;
  scheduledTimes: string[];
  lastPostedDates: Record<string, string>;
  // Per-MP-strike ping configuration (3 separate role+channel combos)
  strikePings: [StrikePingConfig, StrikePingConfig, StrikePingConfig];
  // Role allowed to manually add MP strikes (null = falls back to chat mod)
  mpStrikeIssuerRoleId: string | null;
  // Server warn / temp-mute system
  serverWarnThreshold: number;   // server warns before temp-mute (default 3)
  muteChannelIds: string[];      // channels to apply mutes on
  chatModRoleId: string | null;  // role pinged on 24hr mute
  chatAlertChannelId: string | null; // channel for chat mute alerts
  filterLogChannelId: string | null; // channel for auto-filter deletion logs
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

// ── MP warn/strike types ───
interface MPWarn {
  id: string;
  userId: string;
  username: string;
  reason: string;
  issuedBy: string;
  timestamp: string;
}

interface MPStrike {
  id: string;
  userId: string;
  username: string;
  strikeNumber: number;
  reason: string;
  issuedBy: string; // "auto" or mod tag
  timestamp: string;
}

// ── Server warn/chat-strike types ───
interface ServerWarn {
  id: string;
  userId: string;
  username: string;
  reason: string;
  issuedBy: string;
  timestamp: string;
  deletedMessageId: string | null;
}

interface ChatStrike {
  id: string;
  userId: string;
  username: string;
  reason: string;
  issuedBy: string; // "auto" or mod tag
  timestamp: string;
}

interface TempMute {
  id: string;
  userId: string;
  username: string;
  guildId: string;
  channelIds: string[];
  muteType: "6h" | "24h";
  expiresAt: string; // ISO timestamp
  reason: string;
}

interface PanelButton {
  label: string;
  content: string; // shown ephemerally when clicked
}

interface Panel {
  id: string;          // short unique ID embedded in button customIds
  channelId: string;
  messageId: string;
  buttons: PanelButton[];
  createdAt: string;
}

const MP_WARN_TTL_MS  = 7 * 24 * 60 * 60 * 1000;
const SRV_WARN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHAT_STRIKE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ─── Defaults ─────────────────────────────────────────────────────────────────
const DEFAULT_MESSAGE = `Upon finishing an event, insert the log as shown:

**Host**: Your Code-Name
**Event type:** MISSION/HARDCORE/OPERATION/TRAINING
**Attendees:** @them
**Feedback:** bried feedback

|| <@&1514024607001084107> ||`;

const DEFAULT_CHANNELS: string[] = ["1513658932705628383"];
const DEFAULT_STRIKE_PING: StrikePingConfig = { roleId: null, channelId: null };
const DEFAULT_CONFIG: BotConfig = {
  paused: false,
  scheduledTimes: [],
  lastPostedDates: {},
  strikePings: [{ ...DEFAULT_STRIKE_PING }, { ...DEFAULT_STRIKE_PING }, { ...DEFAULT_STRIKE_PING }],
  mpStrikeIssuerRoleId: null,
  serverWarnThreshold: 3,
  muteChannelIds: [],
  chatModRoleId: null,
  chatAlertChannelId: null,
  filterLogChannelId: null,
};

// ─── Persistence helpers ──────────────────────────────────────────────────────
function loadMessage(): string {
  if (existsSync(MESSAGE_FILE)) return readFileSync(MESSAGE_FILE, "utf-8");
  saveMessage(DEFAULT_MESSAGE); return DEFAULT_MESSAGE;
}
function saveMessage(t: string) { writeFileSync(MESSAGE_FILE, t, "utf-8"); }

function loadChannels(): string[] {
  if (existsSync(CHANNELS_FILE)) return JSON.parse(readFileSync(CHANNELS_FILE, "utf-8"));
  saveChannels(DEFAULT_CHANNELS); return DEFAULT_CHANNELS;
}
function saveChannels(ids: string[]) { writeFileSync(CHANNELS_FILE, JSON.stringify(ids), "utf-8"); }

function loadConfig(): BotConfig {
  if (!existsSync(CONFIG_FILE)) { saveConfig(DEFAULT_CONFIG); return DEFAULT_CONFIG; }
  const raw = JSON.parse(readFileSync(CONFIG_FILE, "utf-8"));
  // Migrate old mpAlertRoleId/mpAlertChannelId to strikePings[2]
  const merged: BotConfig = { ...DEFAULT_CONFIG, ...raw };
  if (!merged.strikePings) merged.strikePings = [{ ...DEFAULT_STRIKE_PING }, { ...DEFAULT_STRIKE_PING }, { ...DEFAULT_STRIKE_PING }];
  if (raw.mpAlertRoleId && !merged.strikePings[2].roleId)    merged.strikePings[2].roleId    = raw.mpAlertRoleId;
  if (raw.mpAlertChannelId && !merged.strikePings[2].channelId) merged.strikePings[2].channelId = raw.mpAlertChannelId;
  return merged;
}
function saveConfig(cfg: BotConfig) { writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf-8"); }

function loadLogs(): EventLog[] {
  if (existsSync(LOGS_FILE)) return JSON.parse(readFileSync(LOGS_FILE, "utf-8")); return [];
}
function saveLogs(logs: EventLog[]) { writeFileSync(LOGS_FILE, JSON.stringify(logs, null, 2), "utf-8"); }
function appendLog(e: EventLog) { const l = loadLogs(); l.push(e); saveLogs(l); }

// ─── MP Warn helpers ──────────────────────────────────────────────────────────
function loadMPWarns(): MPWarn[] {
  if (existsSync(MP_WARNS_FILE)) return JSON.parse(readFileSync(MP_WARNS_FILE, "utf-8"));
  // Migrate from old warnings.json if present
  const OLD = resolve("./warnings.json");
  if (existsSync(OLD)) { const d = JSON.parse(readFileSync(OLD, "utf-8")); saveMPWarns(d); return d; }
  return [];
}
function saveMPWarns(w: MPWarn[]) { writeFileSync(MP_WARNS_FILE, JSON.stringify(w, null, 2), "utf-8"); }
function getActiveMPWarns(userId: string): MPWarn[] {
  const now = Date.now();
  return loadMPWarns().filter((w) => w.userId === userId && now - new Date(w.timestamp).getTime() < MP_WARN_TTL_MS);
}
function getAllMPWarns(userId: string): MPWarn[] {
  return loadMPWarns().filter((w) => w.userId === userId);
}
function addMPWarn(e: MPWarn) { const w = loadMPWarns(); w.push(e); saveMPWarns(w); }
function removeLatestMPWarn(userId: string): MPWarn | null {
  const all = loadMPWarns(), now = Date.now();
  const idx = all.map((w, i) => ({ w, i }))
    .filter(({ w }) => w.userId === userId && now - new Date(w.timestamp).getTime() < MP_WARN_TTL_MS)
    .sort((a, b) => new Date(b.w.timestamp).getTime() - new Date(a.w.timestamp).getTime());
  if (!idx.length) return null;
  const removed = idx[0]!.w;
  all.splice(idx[0]!.i, 1); saveMPWarns(all); return removed;
}
function clearAllMPWarns(userId: string): number {
  const all = loadMPWarns(), kept = all.filter((w) => w.userId !== userId);
  saveMPWarns(kept); return all.length - kept.length;
}

// ─── MP Strike helpers ────────────────────────────────────────────────────────
function loadMPStrikes(): MPStrike[] {
  if (existsSync(MP_STRIKES_FILE)) return JSON.parse(readFileSync(MP_STRIKES_FILE, "utf-8"));
  const OLD = resolve("./strikes.json");
  if (existsSync(OLD)) { const d = JSON.parse(readFileSync(OLD, "utf-8")); saveMPStrikes(d); return d; }
  return [];
}
function saveMPStrikes(s: MPStrike[]) { writeFileSync(MP_STRIKES_FILE, JSON.stringify(s, null, 2), "utf-8"); }
function getActiveMPStrikes(userId: string): MPStrike[] {
  return loadMPStrikes().filter((s) => s.userId === userId);
}
function addMPStrike(e: MPStrike) { const s = loadMPStrikes(); s.push(e); saveMPStrikes(s); }
function removeLatestMPStrike(userId: string): MPStrike | null {
  const all = loadMPStrikes();
  const idx = all.map((s, i) => ({ s, i })).filter(({ s }) => s.userId === userId)
    .sort((a, b) => new Date(b.s.timestamp).getTime() - new Date(a.s.timestamp).getTime());
  if (!idx.length) return null;
  const removed = idx[0]!.s;
  all.splice(idx[0]!.i, 1); saveMPStrikes(all); return removed;
}
function clearAllMPStrikes(userId: string): number {
  const all = loadMPStrikes(), kept = all.filter((s) => s.userId !== userId);
  saveMPStrikes(kept); return all.length - kept.length;
}
function isInMPPunishment(userId: string): boolean { return getActiveMPStrikes(userId).length >= 3; }

// ─── Server Warn helpers ──────────────────────────────────────────────────────
function loadSrvWarns(): ServerWarn[] {
  if (existsSync(SRV_WARNS_FILE)) return JSON.parse(readFileSync(SRV_WARNS_FILE, "utf-8")); return [];
}
function saveSrvWarns(w: ServerWarn[]) { writeFileSync(SRV_WARNS_FILE, JSON.stringify(w, null, 2), "utf-8"); }
function getActiveSrvWarns(userId: string): ServerWarn[] {
  const now = Date.now();
  return loadSrvWarns().filter((w) => w.userId === userId && now - new Date(w.timestamp).getTime() < SRV_WARN_TTL_MS);
}
function getAllSrvWarns(userId: string): ServerWarn[] {
  return loadSrvWarns().filter((w) => w.userId === userId);
}
function addSrvWarn(e: ServerWarn) { const w = loadSrvWarns(); w.push(e); saveSrvWarns(w); }

// ─── Chat Strike helpers ──────────────────────────────────────────────────────
function loadChatStrikes(): ChatStrike[] {
  if (existsSync(CHAT_STRIKES_FILE)) return JSON.parse(readFileSync(CHAT_STRIKES_FILE, "utf-8")); return [];
}
function saveChatStrikes(s: ChatStrike[]) { writeFileSync(CHAT_STRIKES_FILE, JSON.stringify(s, null, 2), "utf-8"); }
function getActiveChatStrikes(userId: string): ChatStrike[] {
  const now = Date.now();
  return loadChatStrikes().filter((s) => s.userId === userId && now - new Date(s.timestamp).getTime() < CHAT_STRIKE_TTL_MS);
}
function getAllChatStrikes(userId: string): ChatStrike[] {
  return loadChatStrikes().filter((s) => s.userId === userId);
}
function addChatStrike(e: ChatStrike) { const s = loadChatStrikes(); s.push(e); saveChatStrikes(s); }
function removeLatestChatStrike(userId: string): ChatStrike | null {
  const all = loadChatStrikes();
  const idx = all.map((s, i) => ({ s, i })).filter(({ s }) => s.userId === userId)
    .sort((a, b) => new Date(b.s.timestamp).getTime() - new Date(a.s.timestamp).getTime());
  if (!idx.length) return null;
  const removed = idx[0]!.s;
  all.splice(idx[0]!.i, 1); saveChatStrikes(all); return removed;
}

// ─── Filter word system ───────────────────────────────────────────────────────
// Baseline list — hardcoded slurs that are always active regardless of custom list
const BASELINE_SLURS: string[] = [
  "nigger","nigga","nigg","niga","negro","negroid",
  "chink","coon","kike","spic","spick","wetback","beaner",
  "gook","jap","zipperhead","slant","towelhead","raghead","sandnigger",
  "cracker","honky","whitey",
  "faggot","fag","dyke","tranny","shemale","trannies",
  "retard","retarded","mongoloid","cripple",
  "cholo","halfbreed","mulatto","porch monkey","tar baby","jungle bunny",
  "abo","boong","guido","wop","dago","kraut","gypsy","gypo",
];

function loadFilterWords(): string[] {
  if (existsSync(FILTER_FILE)) return JSON.parse(readFileSync(FILTER_FILE, "utf-8"));
  writeFileSync(FILTER_FILE, JSON.stringify([], null, 2), "utf-8");
  return [];
}
function saveFilterWords(words: string[]) { writeFileSync(FILTER_FILE, JSON.stringify(words, null, 2), "utf-8"); }
function addFilterWord(word: string): boolean {
  const all = loadFilterWords();
  const w = word.toLowerCase().trim();
  if (all.includes(w)) return false;
  all.push(w); saveFilterWords(all); return true;
}
function removeFilterWord(word: string): boolean {
  const all = loadFilterWords();
  const w = word.toLowerCase().trim();
  const next = all.filter((x) => x !== w);
  if (next.length === all.length) return false;
  saveFilterWords(next); return true;
}
function allFilterWords(): string[] {
  const custom = loadFilterWords();
  return [...new Set([...BASELINE_SLURS, ...custom])];
}

// Normalize text to catch basic evasion (leet speak, punctuation gaps, repeated chars)
function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[@4]/g, "a")
    .replace(/[3]/g, "e")
    .replace(/[1!|]/g, "i")
    .replace(/[0]/g, "o")
    .replace(/[5$]/g, "s")
    .replace(/[7]/g, "t")
    .replace(/[vv]/g, "w")  // vv → w
    .replace(/ph/g, "f")
    .replace(/[^a-z]/g, ""); // strip everything non-alpha so "n-i-g-g-e-r" → "nigger"
}

function detectFilteredWord(text: string): string | null {
  const norm = normalizeText(text);
  for (const word of allFilterWords()) {
    const normWord = normalizeText(word);
    if (norm.includes(normWord)) return word;
  }
  return null;
}

// ─── Panel helpers ────────────────────────────────────────────────────────────
function loadPanels(): Panel[] {
  if (existsSync(PANELS_FILE)) return JSON.parse(readFileSync(PANELS_FILE, "utf-8")); return [];
}
function savePanels(p: Panel[]) { writeFileSync(PANELS_FILE, JSON.stringify(p, null, 2), "utf-8"); }
function getPanel(id: string): Panel | undefined { return loadPanels().find((p) => p.id === id); }
function upsertPanel(panel: Panel): void {
  const all = loadPanels().filter((p) => p.id !== panel.id);
  all.push(panel); savePanels(all);
}

// ─── Temp Mute persistence ────────────────────────────────────────────────────
const activeMuteTimers = new Map<string, ReturnType<typeof setTimeout>>();

function loadTempMutes(): TempMute[] {
  if (existsSync(TEMP_MUTES_FILE)) return JSON.parse(readFileSync(TEMP_MUTES_FILE, "utf-8")); return [];
}
function saveTempMutes(m: TempMute[]) { writeFileSync(TEMP_MUTES_FILE, JSON.stringify(m, null, 2), "utf-8"); }
function addTempMuteRecord(e: TempMute) { const m = loadTempMutes(); m.push(e); saveTempMutes(m); }
function removeTempMuteRecord(userId: string) {
  saveTempMutes(loadTempMutes().filter((m) => m.userId !== userId));
}

async function applyChannelMute(guild: Guild, userId: string, channelIds: string[], deny: boolean): Promise<void> {
  for (const channelId of channelIds) {
    try {
      const channel = await guild.channels.fetch(channelId);
      if (!channel?.isTextBased()) continue;
      const tc = channel as TextChannel;
      if (deny) {
        await tc.permissionOverwrites.edit(userId, { SendMessages: false });
      } else {
        const existing = tc.permissionOverwrites.cache.get(userId);
        if (existing) await tc.permissionOverwrites.delete(userId);
      }
    } catch (err) { logger.error({ err, channelId, userId }, "Failed to apply channel mute"); }
  }
}

async function unmute(muteId: string, guild: Guild): Promise<void> {
  const mutes = loadTempMutes();
  const mute = mutes.find((m) => m.id === muteId);
  if (!mute) return;
  await applyChannelMute(guild, mute.userId, mute.channelIds, false);
  removeTempMuteRecord(mute.userId);
  activeMuteTimers.delete(mute.userId);
  logger.info({ userId: mute.userId, muteType: mute.muteType }, "Temp mute expired and removed");
}

function scheduleMute(mute: TempMute, guild: Guild): void {
  const msLeft = Math.max(0, new Date(mute.expiresAt).getTime() - Date.now());
  const timer = setTimeout(() => unmute(mute.id, guild).catch((err) => logger.error({ err }, "Unmute error")), msLeft);
  activeMuteTimers.set(mute.userId, timer);
}

async function restoreMutes(guild: Guild): Promise<void> {
  const mutes = loadTempMutes();
  const now = Date.now();
  for (const mute of mutes) {
    if (new Date(mute.expiresAt).getTime() <= now) {
      await applyChannelMute(guild, mute.userId, mute.channelIds, false);
      removeTempMuteRecord(mute.userId);
    } else {
      await applyChannelMute(guild, mute.userId, mute.channelIds, true);
      scheduleMute(mute, guild);
    }
  }
}

// ─── MP Strike ping ───────────────────────────────────────────────────────────
async function sendMPStrikeAlert(
  userId: string, username: string, strikeNumber: number, reason: string,
): Promise<void> {
  const cfg = loadConfig();
  const pingCfg = cfg.strikePings[strikeNumber - 1];
  if (!pingCfg) return;
  const roleTag = pingCfg.roleId ? `<@&${pingCfg.roleId}>` : null;
  const channelId = pingCfg.channelId ?? loadChannels()[0];
  if (!channelId) return;
  try {
    const ch = await client.channels.fetch(channelId);
    if (!ch?.isTextBased()) return;
    const isPunishment = strikeNumber >= 3;
    await (ch as TextChannel).send(
      (roleTag ? `${roleTag} ` : "") +
      `🚨 **MP Strike ${strikeNumber}** issued to **${username}** (<@${userId}>)\n` +
      `Reason: ${reason}` +
      (isPunishment ? `\n\n🔴 This user now has 3 MP strikes and is in **punishment mode**. No further warns or strikes until resolved.` : ""),
    );
  } catch (err) { logger.error({ err }, "Failed to send MP strike alert"); }
}

// ─── Core MP warn-issue logic ─────────────────────────────────────────────────
interface MPWarnResult {
  warn: MPWarn;
  newStrike: MPStrike | null;
  punishmentTriggered: boolean;
}

async function issueMPWarn(userId: string, username: string, reason: string, issuedBy: string): Promise<MPWarnResult> {
  const warn: MPWarn = { id: `mpw_${Date.now()}`, userId, username, reason, issuedBy, timestamp: new Date().toISOString() };
  addMPWarn(warn);
  const weeklyWarns   = getActiveMPWarns(userId);
  const activeStrikes = getActiveMPStrikes(userId);
  const strikeCount   = activeStrikes.length;
  let newStrike: MPStrike | null = null;
  const shouldStrike = (strikeCount === 0 && weeklyWarns.length >= 2) || strikeCount >= 1;
  if (shouldStrike && strikeCount < 3) {
    const nextNumber = strikeCount + 1;
    const strikeReason = strikeCount === 0
      ? "2 warnings in one week"
      : `Warning issued while holding ${strikeCount} MP strike${strikeCount > 1 ? "s" : ""}`;
    newStrike = { id: `mps_${Date.now()}`, userId, username, strikeNumber: nextNumber, reason: strikeReason, issuedBy: "auto", timestamp: new Date().toISOString() };
    addMPStrike(newStrike);
    await sendMPStrikeAlert(userId, username, nextNumber, strikeReason);
  }
  const punishmentTriggered = newStrike !== null && getActiveMPStrikes(userId).length >= 3;
  return { warn, newStrike, punishmentTriggered };
}

// ─── Server warn + chat-strike logic ─────────────────────────────────────────
interface SrvWarnResult {
  warn: ServerWarn;
  activeCount: number;
  tempMuteApplied: "6h" | "24h" | null;
  chatStrikeIssued: boolean;
}

async function issueSrvWarn(
  guild: Guild, userId: string, username: string,
  reason: string, issuedBy: string, messageId: string | null,
): Promise<SrvWarnResult> {
  const warn: ServerWarn = {
    id: `sw_${Date.now()}`, userId, username, reason, issuedBy,
    timestamp: new Date().toISOString(), deletedMessageId: messageId,
  };
  addSrvWarn(warn);
  const activeWarns = getActiveSrvWarns(userId);
  const cfg = loadConfig();
  const threshold = cfg.serverWarnThreshold;
  let tempMuteApplied: "6h" | "24h" | null = null;
  let chatStrikeIssued = false;

  if (activeWarns.length >= threshold && cfg.muteChannelIds.length > 0) {
    // Check if user already has a recent chat strike → escalate to 24hr
    const recentChatStrikes = getActiveChatStrikes(userId);
    const muteType: "6h" | "24h" = recentChatStrikes.length > 0 ? "24h" : "6h";
    const muteMs = muteType === "6h" ? 6 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
    const expiresAt = new Date(Date.now() + muteMs).toISOString();
    const muteReason = muteType === "24h"
      ? `${threshold}+ server warns while holding a recent chat strike`
      : `${threshold}+ server warns in one week`;

    const mute: TempMute = {
      id: `tm_${Date.now()}`, userId, username,
      guildId: guild.id, channelIds: cfg.muteChannelIds,
      muteType, expiresAt, reason: muteReason,
    };

    await applyChannelMute(guild, userId, cfg.muteChannelIds, true);
    addTempMuteRecord(mute);
    scheduleMute(mute, guild);
    tempMuteApplied = muteType;

    // Auto-issue a chat strike
    const chatStrike: ChatStrike = {
      id: `cs_${Date.now()}`, userId, username,
      reason: `${muteType} temp-mute applied (${muteReason})`,
      issuedBy: "auto", timestamp: new Date().toISOString(),
    };
    addChatStrike(chatStrike);
    chatStrikeIssued = true;

    // If 24hr mute, ping the chat mod role
    if (muteType === "24h") {
      const alertChannelId = cfg.chatAlertChannelId ?? loadChannels()[0];
      const roleTag = cfg.chatModRoleId ? `<@&${cfg.chatModRoleId}>` : "@Chat Mod";
      if (alertChannelId) {
        try {
          const ch = await client.channels.fetch(alertChannelId);
          if (ch?.isTextBased()) {
            await (ch as TextChannel).send(
              `${roleTag} 🔴 **24-hour channel mute** applied to **${username}** (<@${userId}>)\n` +
              `Reason: ${muteReason}\n` +
              `This user has been muted in ${cfg.muteChannelIds.map((id) => `<#${id}>`).join(", ")} for 24 hours.`,
            );
          }
        } catch (err) { logger.error({ err }, "Failed to send 24hr mute alert"); }
      }
    }
  }

  return { warn, activeCount: activeWarns.length, tempMuteApplied, chatStrikeIssued };
}

// ─── Scheduler ────────────────────────────────────────────────────────────────
const INTERVAL_MS = 6 * 60 * 60 * 1000;
let intervalTimer: ReturnType<typeof setInterval> | null = null;

function todayUTC() { return new Date().toISOString().slice(0, 10); }
function currentTimeUTC() {
  const n = new Date();
  return `${String(n.getUTCHours()).padStart(2, "0")}:${String(n.getUTCMinutes()).padStart(2, "0")}`;
}

function startScheduler(): void {
  if (intervalTimer) clearInterval(intervalTimer);
  const cfg = loadConfig();
  if (cfg.scheduledTimes.length > 0) {
    intervalTimer = setInterval(async () => {
      const c = loadConfig(); if (c.paused) return;
      const now = currentTimeUTC(), today = todayUTC();
      if (c.scheduledTimes.includes(now) && c.lastPostedDates[now] !== today) {
        c.lastPostedDates[now] = today; saveConfig(c);
        await postScheduledMessage().catch((e) => logger.error({ e }, "Scheduled post error"));
      }
    }, 60_000);
    logger.info({ times: cfg.scheduledTimes }, "Scheduler on fixed times (UTC)");
  } else {
    intervalTimer = setInterval(async () => {
      if (!loadConfig().paused) await postScheduledMessage().catch((e) => logger.error({ e }, "Scheduled post error"));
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
      if (ch?.isTextBased()) { await (ch as TextChannel).send(msg); logger.info({ channelId: id }, "Posted scheduled message"); }
    } catch (err) { logger.error({ err, channelId: id }, "Failed to post"); }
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
  new SlashCommandBuilder().setName("ping").setDescription("Check response time"),
  new SlashCommandBuilder().setName("help").setDescription("Show available commands"),

  // Scheduling
  new SlashCommandBuilder().setName("setmessage").setDescription("Edit the scheduled reminder"),
  new SlashCommandBuilder().setName("previewmessage").setDescription("Preview the scheduled reminder"),
  new SlashCommandBuilder().setName("postnow").setDescription("Post the reminder immediately"),
  new SlashCommandBuilder().setName("pause").setDescription("Pause scheduled posts"),
  new SlashCommandBuilder().setName("resume").setDescription("Resume scheduled posts"),
  new SlashCommandBuilder().setName("settime")
    .setDescription("Set fixed daily post times in UTC (or 'clear' for 6hr interval)")
    .addStringOption((o) => o.setName("times").setDescription("e.g. 09:00,21:00 or 'clear'").setRequired(true)),

  // Channels
  new SlashCommandBuilder().setName("addchannel").setDescription("Add a channel to the post list")
    .addChannelOption((o) => o.setName("channel").setDescription("Channel to add").setRequired(true)),
  new SlashCommandBuilder().setName("removechannel").setDescription("Remove a channel from the post list")
    .addChannelOption((o) => o.setName("channel").setDescription("Channel to remove").setRequired(true)),
  new SlashCommandBuilder().setName("listchannels").setDescription("List configured posting channels"),

  // Event logs
  new SlashCommandBuilder().setName("log").setDescription("Submit an event log"),
  new SlashCommandBuilder().setName("loghistory").setDescription("Show recent event logs")
    .addIntegerOption((o) => o.setName("count").setDescription("How many (default 5, max 10)").setRequired(false)),
  new SlashCommandBuilder().setName("stats").setDescription("Show event participation stats"),
  new SlashCommandBuilder().setName("hoststats").setDescription("Full event history for one person")
    .addStringOption((o) => o.setName("name").setDescription("Their code-name").setRequired(true)),

  // Announce / purge
  new SlashCommandBuilder().setName("announce").setDescription("Send a one-off message to all channels"),
  new SlashCommandBuilder().setName("purge").setDescription("Delete messages in this channel (skips pinned)")
    .addIntegerOption((o) => o.setName("count").setDescription("Number to delete (max 100)").setRequired(true).setMinValue(1).setMaxValue(100)),

  // ── MP Warn/Strike system ──
  new SlashCommandBuilder().setName("warn").setDescription("Issue an MP warning to a user")
    .addUserOption((o) => o.setName("user").setDescription("User to warn").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason").setRequired(true)),
  new SlashCommandBuilder().setName("warns").setDescription("View a user's MP warns and strikes")
    .addUserOption((o) => o.setName("user").setDescription("User to check").setRequired(true)),
  new SlashCommandBuilder().setName("viewwarns").setDescription("Full moderation summary — MP warns, server warns, chat strikes and active mutes")
    .addUserOption((o) => o.setName("user").setDescription("User to look up").setRequired(true)),
  new SlashCommandBuilder().setName("removewarn").setDescription("Remove the most recent MP warn from a user")
    .addUserOption((o) => o.setName("user").setDescription("User").setRequired(true)),
  new SlashCommandBuilder().setName("clearwarns").setDescription("Remove ALL MP warns from a user")
    .addUserOption((o) => o.setName("user").setDescription("User").setRequired(true)),
  new SlashCommandBuilder().setName("strikes").setDescription("View a user's MP strikes")
    .addUserOption((o) => o.setName("user").setDescription("User to check").setRequired(true)),
  new SlashCommandBuilder().setName("addstrike").setDescription("Manually issue an MP strike")
    .addUserOption((o) => o.setName("user").setDescription("User").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason for the strike").setRequired(true)),
  new SlashCommandBuilder().setName("removestrike").setDescription("Remove the most recent MP strike from a user")
    .addUserOption((o) => o.setName("user").setDescription("User").setRequired(true)),
  new SlashCommandBuilder().setName("clearstrikes").setDescription("Remove ALL MP strikes from a user")
    .addUserOption((o) => o.setName("user").setDescription("User").setRequired(true)),
  new SlashCommandBuilder().setName("warnlog").setDescription("Full audit trail of warns and strikes for a user")
    .addUserOption((o) => o.setName("user").setDescription("User to look up").setRequired(true)),

  // ── MP Strike config ──
  new SlashCommandBuilder().setName("setstrikeconfig")
    .setDescription("Set the role and channel to ping for a specific MP strike number")
    .addIntegerOption((o) => o.setName("strike").setDescription("Strike number (1, 2, or 3)").setRequired(true).setMinValue(1).setMaxValue(3))
    .addRoleOption((o) => o.setName("role").setDescription("Role to ping").setRequired(true))
    .addChannelOption((o) => o.setName("channel").setDescription("Channel to post alert in").setRequired(true)),
  new SlashCommandBuilder().setName("setstrikeissuer")
    .setDescription("Set which role can manually issue MP strikes (/addstrike)")
    .addRoleOption((o) => o.setName("role").setDescription("Role to grant /addstrike access").setRequired(true)),

  // ── Server warn / temp-mute system ──
  new SlashCommandBuilder().setName("serverwarn").setDescription("Issue a server (chat) warning to a user")
    .addUserOption((o) => o.setName("user").setDescription("User to warn").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason for the warning").setRequired(true))
    .addStringOption((o) => o.setName("message_id").setDescription("Message ID to delete (optional)").setRequired(false)),
  new SlashCommandBuilder().setName("serverwarns").setDescription("View a user's server warns and chat strikes")
    .addUserOption((o) => o.setName("user").setDescription("User to check").setRequired(true)),
  new SlashCommandBuilder().setName("removechatstrike").setDescription("Remove the most recent chat strike from a user")
    .addUserOption((o) => o.setName("user").setDescription("User").setRequired(true)),

  // ── Mute config ──
  new SlashCommandBuilder().setName("addmutechannel").setDescription("Add a channel to the temp-mute list")
    .addChannelOption((o) => o.setName("channel").setDescription("Channel to mute on violations").setRequired(true)),
  new SlashCommandBuilder().setName("removemutechannel").setDescription("Remove a channel from the temp-mute list")
    .addChannelOption((o) => o.setName("channel").setDescription("Channel to remove").setRequired(true)),
  new SlashCommandBuilder().setName("listmutechannels").setDescription("List channels used for temp-mutes"),
  new SlashCommandBuilder().setName("setwarnthreshold").setDescription("Set how many server warns trigger a temp-mute")
    .addIntegerOption((o) => o.setName("count").setDescription("Number of warns (default 3)").setRequired(true).setMinValue(1).setMaxValue(10)),
  new SlashCommandBuilder().setName("setchatmod")
    .setDescription("Set the role + channel to ping when a 24-hour mute is applied")
    .addRoleOption((o) => o.setName("role").setDescription("Chat mod role to ping").setRequired(true))
    .addChannelOption((o) => o.setName("channel").setDescription("Channel to post the alert in").setRequired(true)),

  // ── Webhook embed ──
  new SlashCommandBuilder().setName("sendwebhook")
    .setDescription("Send a customisable embed message to a channel (can be pinned)")
    .addChannelOption((o) => o.setName("channel").setDescription("Channel to post the embed in").setRequired(true))
    .addBooleanOption((o) => o.setName("pin").setDescription("Auto-pin the message after sending? (default: false)").setRequired(false)),

  // ── Filter log channel ──
  new SlashCommandBuilder().setName("setfilterlog")
    .setDescription("Set the channel where auto-deleted message logs are posted")
    .addChannelOption((o) => o.setName("channel").setDescription("Channel to receive filter logs").setRequired(true)),

  // ── Filter word management ──
  new SlashCommandBuilder().setName("addfilter")
    .setDescription("Add a word or phrase to the auto-delete filter")
    .addStringOption((o) => o.setName("word").setDescription("Word or phrase to filter").setRequired(true)),
  new SlashCommandBuilder().setName("removefilter")
    .setDescription("Remove a custom word from the filter (baseline slurs cannot be removed)")
    .addStringOption((o) => o.setName("word").setDescription("Word or phrase to remove").setRequired(true)),
  new SlashCommandBuilder().setName("listfilter")
    .setDescription("Show all active filter words (baseline + custom)"),

  // ── Button panel ──
  new SlashCommandBuilder().setName("sendpanel")
    .setDescription("Send an embed with clickable buttons — each button reveals hidden text ephemerally")
    .addChannelOption((o) => o.setName("channel").setDescription("Channel to post the panel in").setRequired(true))
    .addBooleanOption((o) => o.setName("pin").setDescription("Auto-pin the panel? (default: false)").setRequired(false)),
].map((cmd) => cmd.toJSON());

// ─── Client ───────────────────────────────────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // privileged — must be enabled in Dev Portal
  ],
});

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

  // Restore any active temp mutes after restart
  const guild = c.guilds.cache.first();
  if (guild) restoreMutes(guild).catch((err) => logger.error({ err }, "Failed to restore mutes"));
});

// ─── Interaction handler ──────────────────────────────────────────────────────
client.on(Events.InteractionCreate, async (interaction: Interaction) => {
  // ── Button clicks ─────────────────────────────────────────────────────────
  if (interaction.isButton()) {
    const btn = interaction as ButtonInteraction;
    if (btn.customId.startsWith("panel_btn:")) {
      const parts   = btn.customId.split(":");
      const panelId = parts[1]!;
      const btnIdx  = parseInt(parts[2]!, 10);
      const panel   = getPanel(panelId);
      if (!panel) {
        await btn.reply({ content: "❌ This panel's data was lost (bot may have been reset). Ask a mod to recreate it.", ephemeral: true });
        return;
      }
      const button = panel.buttons[btnIdx];
      if (!button) {
        await btn.reply({ content: "❌ Button not found.", ephemeral: true }); return;
      }
      await btn.reply({ content: button.content, ephemeral: true });
    }
    return;
  }

  if (!interaction.isChatInputCommand()) {
    if (!interaction.isModalSubmit()) return;

    // ── Modal handlers ──────────────────────────────────────────────────────
    if (interaction.customId === "setmessage_modal") {
      saveMessage(interaction.fields.getTextInputValue("message_input"));
      await interaction.reply({ content: "✅ Message updated!", ephemeral: true });

    } else if (interaction.customId === "announce_modal") {
      await interaction.deferReply({ ephemeral: true });
      await postToChannels(interaction.fields.getTextInputValue("announce_text"));
      await interaction.editReply("✅ Announcement sent to all channels!");

    } else if (interaction.customId.startsWith("webhook_modal:")) {
      const [, channelId, pinStr] = interaction.customId.split(":");
      const shouldPin = pinStr === "true";
      await interaction.deferReply({ ephemeral: true });

      const title       = interaction.fields.getTextInputValue("title").trim();
      const description = interaction.fields.getTextInputValue("description").trim();
      const colorRaw    = interaction.fields.getTextInputValue("color").trim();
      const footer      = interaction.fields.getTextInputValue("footer").trim();
      const imageUrl    = interaction.fields.getTextInputValue("image").trim();

      // Parse hex colour — fall back to Discord blurple if invalid/empty
      let colorInt = 0x5865F2;
      if (colorRaw) {
        const hex = colorRaw.replace(/^#/, "");
        const parsed = parseInt(hex, 16);
        if (!isNaN(parsed)) colorInt = parsed;
      }

      const embed = new EmbedBuilder().setTitle(title).setDescription(description).setColor(colorInt);
      if (footer)   embed.setFooter({ text: footer });
      if (imageUrl) embed.setImage(imageUrl);
      embed.setTimestamp();

      try {
        const ch = await client.channels.fetch(channelId!);
        if (!ch?.isTextBased()) { await interaction.editReply("❌ That channel isn't a text channel."); return; }
        const sent = await (ch as TextChannel).send({ embeds: [embed] });
        if (shouldPin) {
          try { await sent.pin(); } catch { /* bot may lack Pin Messages permission */ }
        }
        logger.info({ channelId, pinned: shouldPin }, "Webhook embed sent");
        await interaction.editReply(`✅ Embed posted in <#${channelId}>` + (shouldPin ? " and pinned." : "."));
      } catch (err) {
        logger.error({ err, channelId }, "Failed to send webhook embed");
        await interaction.editReply("❌ Failed to post — check the bot has permission to send messages in that channel.");
      }

    } else if (interaction.customId.startsWith("panel_modal:")) {
      const [, channelId, pinStr] = interaction.customId.split(":");
      const shouldPin = pinStr === "true";
      await interaction.deferReply({ ephemeral: true });

      const title       = interaction.fields.getTextInputValue("title").trim();
      const description = interaction.fields.getTextInputValue("description").trim();
      const colorRaw    = interaction.fields.getTextInputValue("color").trim();
      const buttonsRaw  = interaction.fields.getTextInputValue("buttons").trim();

      // Parse colour
      let colorInt = 0x5865F2;
      if (colorRaw) {
        const parsed = parseInt(colorRaw.replace(/^#/, ""), 16);
        if (!isNaN(parsed)) colorInt = parsed;
      }

      // Parse buttons — each line is "Label | Content"
      const parsedButtons: PanelButton[] = buttonsRaw
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.includes("|"))
        .slice(0, 5) // Discord allows max 5 buttons per row
        .map((line) => {
          const sep = line.indexOf("|");
          return {
            label: line.slice(0, sep).trim().slice(0, 80),   // button label max 80 chars
            content: line.slice(sep + 1).trim(),
          };
        })
        .filter((b) => b.label.length > 0 && b.content.length > 0);

      if (!parsedButtons.length) {
        await interaction.editReply("❌ No valid buttons found. Format each line as `Button Label | Text shown when clicked`.");
        return;
      }

      const panelId = `p${Date.now().toString(36)}`;

      const embed = new EmbedBuilder().setTitle(title).setDescription(description).setColor(colorInt).setTimestamp();

      // Build button row — customId encodes panelId + button index
      const buttonRow = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        ...parsedButtons.map((btn, i) =>
          new ButtonBuilder()
            .setCustomId(`panel_btn:${panelId}:${i}`)
            .setLabel(btn.label)
            .setStyle(ButtonStyle.Secondary),
        ),
      );

      try {
        const ch = await client.channels.fetch(channelId!);
        if (!ch?.isTextBased()) { await interaction.editReply("❌ That channel isn't a text channel."); return; }
        const sent = await (ch as TextChannel).send({ embeds: [embed], components: [buttonRow] });

        // Persist panel so button clicks can look up the content
        upsertPanel({ id: panelId, channelId: channelId!, messageId: sent.id, buttons: parsedButtons, createdAt: new Date().toISOString() });

        if (shouldPin) {
          try { await sent.pin(); } catch { /* missing pin permission */ }
        }
        logger.info({ panelId, buttons: parsedButtons.length, channelId }, "Panel posted");
        await interaction.editReply(`✅ Panel posted in <#${channelId}> with **${parsedButtons.length}** button${parsedButtons.length !== 1 ? "s" : ""}` + (shouldPin ? " and pinned." : "."));
      } catch (err) {
        logger.error({ err, channelId }, "Failed to post panel");
        await interaction.editReply("❌ Failed to post — check the bot has permission to send messages in that channel.");
      }

    } else if (interaction.customId === "log_modal") {
      const host      = interaction.fields.getTextInputValue("host").trim();
      const eventType = interaction.fields.getTextInputValue("event_type").toUpperCase().trim();
      const attendees = interaction.fields.getTextInputValue("attendees");
      const feedback  = interaction.fields.getTextInputValue("feedback");
      const attendeeList = attendees.split(",").map((a) => a.trim()).filter(Boolean);
      appendLog({ id: Date.now().toString(), timestamp: new Date().toISOString(), host, eventType, attendees, attendeeList, attendeeCount: attendeeList.length, feedback, submittedBy: interaction.user.tag });
      await postToChannels(`**Host**: ${host}\n**Event type:** ${eventType}\n**Attendees:** ${attendees}\n**Feedback:** ${feedback}\n\n|| <@&1514024607001084107> ||`);
      await interaction.reply({ content: "✅ Event log posted!", ephemeral: true });
    }
    return;
  }

  const { commandName } = interaction;

  // ── Permission gates ──────────────────────────────────────────────────────
  const HOSTING_ONLY = new Set([
    "log", "announce", "setmessage", "settime", "pause", "resume", "postnow",
    "addchannel", "removechannel", "setstrikeconfig", "setstrikeissuer",
    "addmutechannel", "removemutechannel", "setwarnthreshold", "setchatmod",
  ]);
  const MOD_ONLY = new Set([
    "purge", "warn", "removewarn", "clearwarns",
    "removestrike", "clearstrikes",
    "serverwarn", "removechatstrike",
  ]);
  // addstrike has its own role check below

  if (HOSTING_ONLY.has(commandName) && !hasHostingPerms(interaction)) {
    await interaction.reply({ content: "❌ You need the **hosting perms** role.", ephemeral: true }); return;
  }
  if (MOD_ONLY.has(commandName) && !hasChatModPerms(interaction)) {
    await interaction.reply({ content: "❌ You need the **chat moderator** role.", ephemeral: true }); return;
  }

  // ── Basic ─────────────────────────────────────────────────────────────────
  if (commandName === "hello") {
    await interaction.reply("Hi there! I am alive and so happy to be here!");

  } else if (commandName === "ping") {
    await interaction.reply(`Pong! Latency: ${client.ws.ping}ms`);

  } else if (commandName === "help") {
    await interaction.reply({
      ephemeral: true,
      content:
        "**— Event Logs —**\n" +
        "`/log` · `/loghistory` · `/stats` · `/hoststats name`\n\n" +
        "**— MP Warn System —**\n" +
        "`/warn @user reason` — MP warn (auto-triggers strikes at thresholds)\n" +
        "`/warns @user` — View MP warns + strikes\n" +
        "`/removewarn @user` · `/clearwarns @user`\n" +
        "`/warnlog @user` — Full audit trail (all-time)\n\n" +
        "**— MP Strikes —**\n" +
        "`/strikes @user` — View MP strikes\n" +
        "`/addstrike @user reason` — Manually issue a strike (restricted role)\n" +
        "`/removestrike @user` · `/clearstrikes @user`\n\n" +
        "**— Server Warn / Temp-Mute —**\n" +
        "`/serverwarn @user reason [message_id]` — Issue a server (chat) warning\n" +
        "`/serverwarns @user` — View server warns + chat strikes\n" +
        "`/removechatstrike @user`\n" +
        "> **Auto:** reaching the warn threshold → 6hr mute + chat strike\n" +
        "> **Auto:** warns while having a recent chat strike → 24hr mute + chat mod ping\n\n" +
        "**— Moderation —**\n" +
        "`/purge <count>`\n\n" +
        "**— Setup (hosting perms) —**\n" +
        "`/setstrikeconfig 1|2|3 @role #channel` — Per-strike ping config\n" +
        "`/setstrikeissuer @role` — Who can use /addstrike\n" +
        "`/addmutechannel #channel` · `/removemutechannel #channel` · `/listmutechannels`\n" +
        "`/setwarnthreshold <number>` — Server warns before temp-mute (default 3)\n" +
        "`/setchatmod @role #channel` — 24hr mute ping config\n\n" +
        "**— Scheduling —**\n" +
        "`/setmessage` · `/previewmessage` · `/postnow` · `/pause` · `/resume` · `/settime`\n\n" +
        "**— Channels —**\n" +
        "`/addchannel` · `/removechannel` · `/listchannels` · `/announce`",
    });

  // ── Scheduling ────────────────────────────────────────────────────────────
  } else if (commandName === "previewmessage") {
    await interaction.reply({ content: `**Current scheduled message:**\n\n${loadMessage()}`, ephemeral: true });

  } else if (commandName === "postnow") {
    await interaction.deferReply({ ephemeral: true });
    await postScheduledMessage();
    await interaction.editReply("✅ Message posted to all channels!");

  } else if (commandName === "pause") {
    const cfg = loadConfig(); if (cfg.paused) { await interaction.reply({ content: "Already paused.", ephemeral: true }); return; }
    cfg.paused = true; saveConfig(cfg);
    await interaction.reply({ content: "⏸️ Paused.", ephemeral: true });

  } else if (commandName === "resume") {
    const cfg = loadConfig(); if (!cfg.paused) { await interaction.reply({ content: "Already running.", ephemeral: true }); return; }
    cfg.paused = false; saveConfig(cfg);
    await interaction.reply({ content: "▶️ Resumed.", ephemeral: true });

  } else if (commandName === "settime") {
    const raw = interaction.options.getString("times", true).trim(), cfg = loadConfig();
    if (raw.toLowerCase() === "clear") {
      cfg.scheduledTimes = []; cfg.lastPostedDates = {}; saveConfig(cfg); startScheduler();
      await interaction.reply({ content: "✅ Back to 6-hour interval.", ephemeral: true });
    } else {
      const times = raw.split(",").map((t) => t.trim());
      const invalid = times.filter((t) => !/^\d{2}:\d{2}$/.test(t));
      if (invalid.length) { await interaction.reply({ content: `❌ Invalid: \`${invalid.join(", ")}\`. Use HH:MM.`, ephemeral: true }); return; }
      cfg.scheduledTimes = times; cfg.lastPostedDates = {}; saveConfig(cfg); startScheduler();
      await interaction.reply({ content: `✅ Daily at **${times.join(", ")} UTC**.`, ephemeral: true });
    }

  } else if (commandName === "setmessage") {
    const modal = new ModalBuilder().setCustomId("setmessage_modal").setTitle("Edit Scheduled Message");
    modal.addComponents(new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
      new TextInputBuilder().setCustomId("message_input").setLabel("New message")
        .setStyle(TextInputStyle.Paragraph).setValue(loadMessage()).setMaxLength(2000).setRequired(true),
    ));
    await interaction.showModal(modal);

  // ── Channels ──────────────────────────────────────────────────────────────
  } else if (commandName === "listchannels") {
    const ids = loadChannels(), cfg = loadConfig();
    const timeInfo = cfg.scheduledTimes.length ? `Daily at **${cfg.scheduledTimes.join(", ")} UTC**` : `Every **6 hours**`;
    await interaction.reply({ content: ids.length ? `**Posting ${timeInfo}${cfg.paused ? " ⏸️" : ""}:**\n${ids.map((id) => `<#${id}>`).join("\n")}` : "No channels configured.", ephemeral: true });

  } else if (commandName === "addchannel") {
    const ch = interaction.options.getChannel("channel", true), ids = loadChannels();
    if (ids.includes(ch.id)) { await interaction.reply({ content: `<#${ch.id}> is already in the list.`, ephemeral: true }); return; }
    ids.push(ch.id); saveChannels(ids);
    await interaction.reply({ content: `✅ <#${ch.id}> added!`, ephemeral: true });

  } else if (commandName === "removechannel") {
    const ch = interaction.options.getChannel("channel", true), ids = loadChannels();
    const updated = ids.filter((id) => id !== ch.id);
    if (updated.length === ids.length) { await interaction.reply({ content: `<#${ch.id}> wasn't in the list.`, ephemeral: true }); return; }
    saveChannels(updated);
    await interaction.reply({ content: `✅ <#${ch.id}> removed.`, ephemeral: true });

  // ── Event logs ────────────────────────────────────────────────────────────
  } else if (commandName === "log") {
    const modal = new ModalBuilder().setCustomId("log_modal").setTitle("Submit Event Log");
    modal.addComponents(
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("host").setLabel("Host (code-name)").setStyle(TextInputStyle.Short).setRequired(true)),
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("event_type").setLabel("Event type (MISSION/HARDCORE/OPERATION/TRAINING)").setStyle(TextInputStyle.Short).setRequired(true)),
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("attendees").setLabel("Attendees (comma-separated)").setStyle(TextInputStyle.Short).setRequired(true).setPlaceholder("Alpha, Bravo, Charlie")),
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("feedback").setLabel("Feedback").setStyle(TextInputStyle.Paragraph).setRequired(true)),
    );
    await interaction.showModal(modal);

  } else if (commandName === "loghistory") {
    const n = Math.min(interaction.options.getInteger("count") ?? 5, 10), logs = loadLogs();
    if (!logs.length) { await interaction.reply({ content: "No event logs yet.", ephemeral: true }); return; }
    const recent = logs.slice(-n).reverse();
    const lines = recent.map((l) => {
      const date = new Date(l.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
      return `**${date}** — **${l.eventType}** by **${l.host}** · ${l.attendeeCount ?? 0} attendees\nAttendees: ${l.attendees}\nFeedback: ${l.feedback}`;
    });
    await interaction.reply({ content: `**Last ${recent.length} log(s):**\n\n${lines.join("\n\n")}`, ephemeral: true });

  } else if (commandName === "stats") {
    const logs = loadLogs();
    if (!logs.length) { await interaction.reply({ content: "No event logs yet.", ephemeral: true }); return; }
    const typeCounts: Record<string, number> = {};
    const personHosted: Record<string, number> = {}, personAttended: Record<string, number> = {}, personTotal: Record<string, number> = {};
    for (const l of logs) {
      const type = l.eventType.toUpperCase(); typeCounts[type] = (typeCounts[type] ?? 0) + 1;
      const host = l.host.trim(); personHosted[host] = (personHosted[host] ?? 0) + 1; personTotal[host] = (personTotal[host] ?? 0) + 1;
      for (const a of (l.attendeeList ?? [])) {
        const name = a.trim(); personAttended[name] = (personAttended[name] ?? 0) + 1;
        if (name.toLowerCase() !== host.toLowerCase()) personTotal[name] = (personTotal[name] ?? 0) + 1;
      }
    }
    const total = logs.reduce((s, l) => s + (l.attendeeCount ?? 0), 0);
    const typeLines = Object.entries(typeCounts).sort((a, b) => b[1] - a[1]).map(([t, n]) => `  **${t}**: ${n}`);
    const partLines = Object.entries(personTotal).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([name, n]) => {
      const h = personHosted[name] ?? 0, att = personAttended[name] ?? 0, parts: string[] = [];
      if (h) parts.push(`${h} hosted`); if (att) parts.push(`${att} attended`);
      return `  **${name}**: ${n} event${n !== 1 ? "s" : ""} (${parts.join(", ")})`;
    });
    await interaction.reply({ content: [`**📊 ${logs.length} events · ${total} total attendees**`, `\n**By type:**\n${typeLines.join("\n")}`, `\n**Participation:**\n${partLines.join("\n") || "  None yet"}`].join("\n"), ephemeral: true });

  } else if (commandName === "hoststats") {
    const name = interaction.options.getString("name", true).trim(), nl = name.toLowerCase(), logs = loadLogs();
    const hosted = logs.filter((l) => l.host.toLowerCase() === nl);
    const attended = logs.filter((l) => l.host.toLowerCase() !== nl && (l.attendeeList ?? []).some((a) => a.toLowerCase() === nl));
    if (!hosted.length && !attended.length) { await interaction.reply({ content: `No events found for **${name}**.`, ephemeral: true }); return; }
    const total = hosted.length + attended.length;
    const typeCounts: Record<string, number> = {};
    for (const l of [...hosted, ...attended]) typeCounts[l.eventType] = (typeCounts[l.eventType] ?? 0) + 1;
    const typeBreakdown = Object.entries(typeCounts).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t}: ${n}`).join(" · ");
    const fmtDate = (l: EventLog) => new Date(l.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
    const fmtHosted = hosted.slice(-5).reverse().map((l) => `  ${fmtDate(l)} — **${l.eventType}** (${l.attendeeCount ?? 0} attendees)`);
    const fmtAttended = attended.slice(-5).reverse().map((l) => `  ${fmtDate(l)} — **${l.eventType}** hosted by ${l.host}`);
    await interaction.reply({ content: [`**📋 ${name} — ${total} event${total !== 1 ? "s" : ""} total**`, typeBreakdown, `\n**Hosted (${hosted.length}):**`, fmtHosted.join("\n") || "  None", `\n**Attended (${attended.length}):**`, fmtAttended.join("\n") || "  None"].join("\n"), ephemeral: true });

  // ── Purge ─────────────────────────────────────────────────────────────────
  } else if (commandName === "purge") {
    const count = interaction.options.getInteger("count", true), channel = interaction.channel;
    if (!channel?.isTextBased()) { await interaction.reply({ content: "❌ Text channels only.", ephemeral: true }); return; }
    await interaction.deferReply({ ephemeral: true });
    const fetched = await channel.messages.fetch({ limit: count }), deletable = fetched.filter((m) => !m.pinned);
    if (!deletable.size) { await interaction.editReply("Nothing to delete — all messages are pinned."); return; }
    const deleted = await (channel as TextChannel).bulkDelete(deletable, true), skipped = fetched.size - deleted.size;
    await interaction.editReply(`✅ Deleted **${deleted.size}** message${deleted.size !== 1 ? "s" : ""}` + (skipped ? `. Skipped **${skipped}** (pinned/old).` : "."));
    logger.info({ channelId: channel.id, deleted: deleted.size, skipped }, "Purge");

  // ── MP Warn commands ──────────────────────────────────────────────────────
  } else if (commandName === "warn") {
    const target = interaction.options.getUser("user", true);
    const reason = interaction.options.getString("reason", true);
    if (isInMPPunishment(target.id)) {
      await interaction.reply({ content: `❌ **${target.tag}** is in punishment (3 MP strikes). Resolve their punishment first.`, ephemeral: true }); return;
    }
    await interaction.deferReply({ ephemeral: true });
    const result = await issueMPWarn(target.id, target.tag, reason, interaction.user.tag);
    const activeWarns = getActiveMPWarns(target.id), activeStrikes = getActiveMPStrikes(target.id);
    try {
      let dm = `⚠️ You have received an MP warning in **${interaction.guild?.name ?? "the server"}**.\n**Reason:** ${reason}\n**Issued by:** ${interaction.user.tag}\n\nActive warns this week: **${activeWarns.length}** · MP Strikes: **${activeStrikes.length}**`;
      if (result.newStrike) dm += `\n\n🚨 This triggered **MP Strike #${result.newStrike.strikeNumber}** — ${result.newStrike.reason}`;
      if (result.punishmentTriggered) dm += `\n\n🔴 You now have **3 MP strikes** and are in punishment. No further warns/strikes until resolved.`;
      dm += "\n\nWarns reset after 7 days. MP Strikes must be manually removed.";
      await target.send(dm);
    } catch { /* DMs closed */ }
    const lines = [`⚠️ **${target.tag}** warned — *${reason}*`, `Warns this week: **${activeWarns.length}** · MP Strikes: **${activeStrikes.length}**`];
    if (result.newStrike) lines.push(`🚨 Auto-triggered **MP Strike #${result.newStrike.strikeNumber}** — ${result.newStrike.reason}`);
    if (result.punishmentTriggered) lines.push(`🔴 **3 strikes — punishment active.** Alert posted.`);
    await interaction.editReply(lines.join("\n"));

  } else if (commandName === "warns") {
    const target = interaction.options.getUser("user", true);
    const activeWarns = getActiveMPWarns(target.id), activeStrikes = getActiveMPStrikes(target.id);
    const punishment = isInMPPunishment(target.id);
    const header = punishment ? `🔴 **${target.tag} — IN PUNISHMENT** (${activeStrikes.length} MP strikes)` : `**${target.tag}** — ${activeWarns.length} warn${activeWarns.length !== 1 ? "s" : ""} · ${activeStrikes.length} strike${activeStrikes.length !== 1 ? "s" : ""}`;
    const warnLines = activeWarns.map((w, i) => {
      const date = new Date(w.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
      const daysLeft = Math.ceil((MP_WARN_TTL_MS - (Date.now() - new Date(w.timestamp).getTime())) / 86_400_000);
      return `  **W${i + 1}.** ${w.reason} — by ${w.issuedBy} on ${date} (expires ${daysLeft}d)`;
    });
    const strikeLines = activeStrikes.sort((a, b) => a.strikeNumber - b.strikeNumber).map((s) => {
      const date = new Date(s.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
      return `  **Strike ${s.strikeNumber}.** ${s.reason} — ${date}`;
    });
    const parts = [header];
    if (warnLines.length) parts.push(`\n**Warns (reset weekly):**\n${warnLines.join("\n")}`);
    if (strikeLines.length) parts.push(`\n**MP Strikes:**\n${strikeLines.join("\n")}`);
    if (!warnLines.length && !strikeLines.length) parts.push("\nNo active warns or strikes.");
    await interaction.reply({ content: parts.join("\n"), ephemeral: true });

  } else if (commandName === "viewwarns") {
    if (!hasChatModPerms(interaction)) { await interaction.reply({ content: "❌ Chat Mod role required.", ephemeral: true }); return; }
    const target = interaction.options.getUser("user", true);
    const uid = target.id;

    // MP system
    const mpWarns   = getActiveMPWarns(uid);
    const mpStrikes = getActiveMPStrikes(uid);
    const inPunishment = isInMPPunishment(uid);

    // Server / chat system
    const srvWarns    = getActiveSrvWarns(uid);
    const chatStrikes = getActiveChatStrikes(uid);

    // Active temp mute (first unexpired entry for this user)
    const activeMute = loadTempMutes().find(
      (m) => m.userId === uid && new Date(m.expiresAt).getTime() > Date.now(),
    ) ?? null;

    const fmt = (ts: string) =>
      new Date(ts).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
    const daysLeft = (ts: string) =>
      Math.ceil((7 * 86_400_000 - (Date.now() - new Date(ts).getTime())) / 86_400_000);

    const embed = new EmbedBuilder()
      .setTitle(`📋 Mod Summary — ${target.tag}`)
      .setColor(inPunishment ? 0xFF0000 : activeMute ? 0xFF8800 : chatStrikes.length ? 0xFFAA00 : 0x5865F2)
      .setThumbnail(target.displayAvatarURL())
      .setTimestamp()
      .setFooter({ text: `User ID: ${uid}` });

    // ── MP section ──
    const mpWarnText = mpWarns.length
      ? mpWarns.map((w, i) => `**W${i + 1}.** ${w.reason}\n> by ${w.issuedBy} · ${fmt(w.timestamp)} · expires ${daysLeft(w.timestamp)}d`).join("\n")
      : "*None this week*";
    const mpStrikeText = mpStrikes.length
      ? mpStrikes.sort((a, b) => a.strikeNumber - b.strikeNumber).map((s) => `**Strike ${s.strikeNumber}.** ${s.reason} — ${fmt(s.timestamp)}`).join("\n")
      : "*None*";

    embed.addFields(
      { name: `⚠️ MP Warns (${mpWarns.length}/week)${inPunishment ? " — 🔴 IN PUNISHMENT" : ""}`, value: mpWarnText },
      { name: `🚨 MP Strikes (${mpStrikes.length})`, value: mpStrikeText },
    );

    // ── Server / chat section ──
    const srvWarnText = srvWarns.length
      ? srvWarns.map((w, i) => `**W${i + 1}.** ${w.reason}\n> by ${w.issuedBy} · ${fmt(w.timestamp)} · expires ${daysLeft(w.timestamp)}d`).join("\n")
      : "*None this week*";
    const chatStrikeText = chatStrikes.length
      ? chatStrikes.map((s, i) => `**Strike ${i + 1}.** ${s.reason} — ${fmt(s.timestamp)}`).join("\n")
      : "*None*";

    embed.addFields(
      { name: `🔇 Server Warns (${srvWarns.length})`, value: srvWarnText },
      { name: `💬 Chat Strikes (${chatStrikes.length})`, value: chatStrikeText },
    );

    // ── Active mute ──
    const muteText = activeMute
      ? `**${activeMute.muteType} mute** — expires <t:${Math.floor(new Date(activeMute.expiresAt).getTime() / 1000)}:R>\nReason: ${activeMute.reason}`
      : "*Not currently muted*";
    embed.addFields({ name: "🔕 Active Temp Mute", value: muteText });

    await interaction.reply({ embeds: [embed], ephemeral: true });

  } else if (commandName === "removewarn") {
    const target = interaction.options.getUser("user", true), removed = removeLatestMPWarn(target.id);
    await interaction.reply({ content: removed ? `✅ Removed warn from **${target.tag}**: *${removed.reason}*` : `**${target.tag}** has no active warns.`, ephemeral: true });

  } else if (commandName === "clearwarns") {
    const target = interaction.options.getUser("user", true), n = clearAllMPWarns(target.id);
    await interaction.reply({ content: n > 0 ? `✅ Cleared **${n}** MP warn${n !== 1 ? "s" : ""} for **${target.tag}**.` : `**${target.tag}** had no warns.`, ephemeral: true });

  // ── MP Strike commands ────────────────────────────────────────────────────
  } else if (commandName === "strikes") {
    const target = interaction.options.getUser("user", true), strikes = getActiveMPStrikes(target.id);
    if (!strikes.length) { await interaction.reply({ content: `**${target.tag}** has no MP strikes.`, ephemeral: true }); return; }
    const lines = strikes.sort((a, b) => a.strikeNumber - b.strikeNumber).map((s) => {
      const date = new Date(s.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
      return `  **Strike ${s.strikeNumber}** — ${s.reason} (${date}) [by ${s.issuedBy}]`;
    });
    await interaction.reply({ content: `**${target.tag} — ${strikes.length} MP strike${strikes.length !== 1 ? "s" : ""}** ${isInMPPunishment(target.id) ? "🔴 IN PUNISHMENT" : ""}\n${lines.join("\n")}`, ephemeral: true });

  } else if (commandName === "addstrike") {
    if (!hasStrikeIssuerPerms(interaction)) {
      await interaction.reply({ content: "❌ You don't have permission to manually issue MP strikes.", ephemeral: true }); return;
    }
    const target = interaction.options.getUser("user", true), reason = interaction.options.getString("reason", true);
    if (isInMPPunishment(target.id)) {
      await interaction.reply({ content: `❌ **${target.tag}** is already in punishment.`, ephemeral: true }); return;
    }
    await interaction.deferReply({ ephemeral: true });
    const existing = getActiveMPStrikes(target.id), nextNumber = existing.length + 1;
    const strike: MPStrike = { id: `mps_${Date.now()}`, userId: target.id, username: target.tag, strikeNumber: nextNumber, reason, issuedBy: interaction.user.tag, timestamp: new Date().toISOString() };
    addMPStrike(strike);
    await sendMPStrikeAlert(target.id, target.tag, nextNumber, reason);
    const punishment = getActiveMPStrikes(target.id).length >= 3;
    try {
      await target.send(`🚨 You have received **MP Strike #${nextNumber}** in **${interaction.guild?.name ?? "the server"}**.\n**Reason:** ${reason}\n**Issued by:** ${interaction.user.tag}` + (punishment ? "\n\n🔴 You are now in **punishment mode**." : ""));
    } catch { /* DMs closed */ }
    await interaction.editReply(`🚨 Issued **Strike #${nextNumber}** to **${target.tag}** — *${reason}*` + (punishment ? "\n🔴 Now in punishment." : ""));

  } else if (commandName === "removestrike") {
    const target = interaction.options.getUser("user", true), removed = removeLatestMPStrike(target.id);
    const remaining = getActiveMPStrikes(target.id).length;
    await interaction.reply({ content: removed ? `✅ Removed Strike #${removed.strikeNumber} from **${target.tag}**. Remaining: **${remaining}**` + (remaining < 3 ? " — punishment lifted." : "") : `**${target.tag}** has no MP strikes.`, ephemeral: true });

  } else if (commandName === "clearstrikes") {
    const target = interaction.options.getUser("user", true), n = clearAllMPStrikes(target.id);
    await interaction.reply({ content: n > 0 ? `✅ Cleared **${n}** MP strike${n !== 1 ? "s" : ""} for **${target.tag}**. Punishment lifted.` : `**${target.tag}** had no strikes.`, ephemeral: true });

  // ── Warn log (full audit trail) ───────────────────────────────────────────
  } else if (commandName === "warnlog") {
    const target = interaction.options.getUser("user", true);
    const allMPWarns    = getAllMPWarns(target.id);
    const allMPStrikes  = getActiveMPStrikes(target.id);
    const allSrvWarns   = getAllSrvWarns(target.id);
    const allChatStrikes = getAllChatStrikes(target.id);
    const now = Date.now();
    const fmtDate = (ts: string) => new Date(ts).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });

    const parts: string[] = [`**📋 Full audit log for ${target.tag}**`];

    // MP warns
    if (allMPWarns.length) {
      const lines = allMPWarns.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()).map((w) => {
        const active = now - new Date(w.timestamp).getTime() < MP_WARN_TTL_MS;
        return `  ${fmtDate(w.timestamp)} — ${w.reason} [by ${w.issuedBy}]${active ? " ✅" : " *(expired)*"}`;
      });
      parts.push(`\n**MP Warns (${allMPWarns.length} total):**\n${lines.join("\n")}`);
    }

    // MP strikes
    if (allMPStrikes.length) {
      const lines = allMPStrikes.sort((a, b) => a.strikeNumber - b.strikeNumber).map((s) =>
        `  Strike ${s.strikeNumber} — ${s.reason} — ${fmtDate(s.timestamp)} [by ${s.issuedBy}]`);
      parts.push(`\n**MP Strikes (${allMPStrikes.length} active):**\n${lines.join("\n")}`);
    }

    // Server warns
    if (allSrvWarns.length) {
      const lines = allSrvWarns.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()).map((w) => {
        const active = now - new Date(w.timestamp).getTime() < SRV_WARN_TTL_MS;
        return `  ${fmtDate(w.timestamp)} — ${w.reason} [by ${w.issuedBy}]${active ? " ✅" : " *(expired)*"}`;
      });
      parts.push(`\n**Server Warns (${allSrvWarns.length} total):**\n${lines.join("\n")}`);
    }

    // Chat strikes
    if (allChatStrikes.length) {
      const lines = allChatStrikes.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()).map((s) => {
        const active = now - new Date(s.timestamp).getTime() < CHAT_STRIKE_TTL_MS;
        return `  ${fmtDate(s.timestamp)} — ${s.reason}${active ? " ✅" : " *(expired)*"}`;
      });
      parts.push(`\n**Chat Strikes (${allChatStrikes.length} total):**\n${lines.join("\n")}`);
    }

    if (parts.length === 1) parts.push("\nNo records found.");
    await interaction.reply({ content: parts.join("\n"), ephemeral: true });

  // ── MP Strike config ──────────────────────────────────────────────────────
  } else if (commandName === "setstrikeconfig") {
    const strikeNum = interaction.options.getInteger("strike", true) as 1 | 2 | 3;
    const role    = interaction.options.getRole("role", true);
    const channel = interaction.options.getChannel("channel", true);
    const cfg = loadConfig();
    cfg.strikePings[strikeNum - 1] = { roleId: role.id, channelId: channel.id };
    saveConfig(cfg);
    await interaction.reply({ content: `✅ Strike **#${strikeNum}** will ping <@&${role.id}> in <#${channel.id}>.`, ephemeral: true });

  } else if (commandName === "setstrikeissuer") {
    const role = interaction.options.getRole("role", true), cfg = loadConfig();
    cfg.mpStrikeIssuerRoleId = role.id; saveConfig(cfg);
    await interaction.reply({ content: `✅ <@&${role.id}> can now manually issue MP strikes with \`/addstrike\`.`, ephemeral: true });

  // ── Server warn commands ──────────────────────────────────────────────────
  } else if (commandName === "serverwarn") {
    const target    = interaction.options.getUser("user", true);
    const reason    = interaction.options.getString("reason", true);
    const messageId = interaction.options.getString("message_id") ?? null;
    const guild     = interaction.guild;
    if (!guild) { await interaction.reply({ content: "❌ Must be used in a server.", ephemeral: true }); return; }
    await interaction.deferReply({ ephemeral: true });

    // Optionally delete the offending message
    if (messageId && interaction.channel?.isTextBased()) {
      try {
        const msg = await (interaction.channel as TextChannel).messages.fetch(messageId);
        await msg.delete();
      } catch { /* Message not found or already deleted */ }
    }

    const result = await issueSrvWarn(guild, target.id, target.tag, reason, interaction.user.tag, messageId);
    const cfg = loadConfig();

    // DM the user
    try {
      let dm = `⚠️ You received a server warning in **${guild.name}**.\n**Reason:** ${reason}\n**Issued by:** ${interaction.user.tag}\n\nActive server warns this week: **${result.activeCount}** / **${cfg.serverWarnThreshold}**`;
      if (result.tempMuteApplied) dm += `\n\n🔇 You have been muted in ${cfg.muteChannelIds.length} channel${cfg.muteChannelIds.length !== 1 ? "s" : ""} for **${result.tempMuteApplied}**.`;
      if (result.chatStrikeIssued) dm += `\n📛 A **chat strike** has been added to your record.`;
      dm += "\nServer warns reset after 7 days.";
      await target.send(dm);
    } catch { /* DMs closed */ }

    const lines = [
      `⚠️ **${target.tag}** received a server warn — *${reason}*`,
      `Active warns this week: **${result.activeCount}** / **${cfg.serverWarnThreshold}**`,
    ];
    if (result.tempMuteApplied) lines.push(`🔇 **${result.tempMuteApplied} temp-mute applied** across ${cfg.muteChannelIds.length} channel(s).`);
    if (result.chatStrikeIssued) lines.push(`📛 Chat strike auto-issued.`);
    if (messageId) lines.push(`🗑️ Message deleted (if it existed).`);
    await interaction.editReply(lines.join("\n"));

  } else if (commandName === "serverwarns") {
    const target = interaction.options.getUser("user", true);
    const activeWarns   = getActiveSrvWarns(target.id);
    const activeChatStr = getActiveChatStrikes(target.id);
    const cfg = loadConfig();
    const parts = [`**${target.tag}** — server warn system`];
    if (activeWarns.length) {
      const lines = activeWarns.map((w, i) => {
        const date = new Date(w.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
        const daysLeft = Math.ceil((SRV_WARN_TTL_MS - (Date.now() - new Date(w.timestamp).getTime())) / 86_400_000);
        return `  **${i + 1}.** ${w.reason} — by ${w.issuedBy} on ${date} (${daysLeft}d left)`;
      });
      parts.push(`\n**Active server warns (${activeWarns.length}/${cfg.serverWarnThreshold} before mute):**\n${lines.join("\n")}`);
    } else parts.push("\nNo active server warns.");
    if (activeChatStr.length) {
      const lines = activeChatStr.map((s, i) => {
        const date = new Date(s.timestamp).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
        return `  **${i + 1}.** ${s.reason} — ${date}`;
      });
      parts.push(`\n**Active chat strikes (${activeChatStr.length}):**\n${lines.join("\n")}`);
    }
    await interaction.reply({ content: parts.join("\n"), ephemeral: true });

  } else if (commandName === "removechatstrike") {
    const target = interaction.options.getUser("user", true), removed = removeLatestChatStrike(target.id);
    await interaction.reply({ content: removed ? `✅ Removed chat strike from **${target.tag}**: *${removed.reason}*` : `**${target.tag}** has no chat strikes.`, ephemeral: true });

  // ── Mute channel config ───────────────────────────────────────────────────
  } else if (commandName === "addmutechannel") {
    const ch = interaction.options.getChannel("channel", true), cfg = loadConfig();
    if (cfg.muteChannelIds.includes(ch.id)) { await interaction.reply({ content: `<#${ch.id}> is already in the mute list.`, ephemeral: true }); return; }
    cfg.muteChannelIds.push(ch.id); saveConfig(cfg);
    await interaction.reply({ content: `✅ <#${ch.id}> added to mute list.`, ephemeral: true });

  } else if (commandName === "removemutechannel") {
    const ch = interaction.options.getChannel("channel", true), cfg = loadConfig();
    const updated = cfg.muteChannelIds.filter((id) => id !== ch.id);
    if (updated.length === cfg.muteChannelIds.length) { await interaction.reply({ content: `<#${ch.id}> wasn't in the mute list.`, ephemeral: true }); return; }
    cfg.muteChannelIds = updated; saveConfig(cfg);
    await interaction.reply({ content: `✅ <#${ch.id}> removed from mute list.`, ephemeral: true });

  } else if (commandName === "listmutechannels") {
    const cfg = loadConfig();
    await interaction.reply({
      content: cfg.muteChannelIds.length
        ? `**Temp-mute channels (${cfg.muteChannelIds.length}) — threshold: ${cfg.serverWarnThreshold} warns:**\n${cfg.muteChannelIds.map((id) => `<#${id}>`).join("\n")}`
        : "No mute channels configured. Use `/addmutechannel`.",
      ephemeral: true,
    });

  } else if (commandName === "setwarnthreshold") {
    const count = interaction.options.getInteger("count", true), cfg = loadConfig();
    cfg.serverWarnThreshold = count; saveConfig(cfg);
    await interaction.reply({ content: `✅ Users will be temp-muted after **${count}** server warn${count !== 1 ? "s" : ""} in one week.`, ephemeral: true });

  } else if (commandName === "setchatmod") {
    const role = interaction.options.getRole("role", true), channel = interaction.options.getChannel("channel", true);
    const cfg = loadConfig(); cfg.chatModRoleId = role.id; cfg.chatAlertChannelId = channel.id; saveConfig(cfg);
    await interaction.reply({ content: `✅ 24hr mutes will ping <@&${role.id}> in <#${channel.id}>.`, ephemeral: true });

  // ── Announce ──────────────────────────────────────────────────────────────
  } else if (commandName === "announce") {
    const modal = new ModalBuilder().setCustomId("announce_modal").setTitle("Announce to All Channels");
    modal.addComponents(new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
      new TextInputBuilder().setCustomId("announce_text").setLabel("Message").setStyle(TextInputStyle.Paragraph).setMaxLength(2000).setRequired(true),
    ));
    await interaction.showModal(modal);

  // ── Send button panel ─────────────────────────────────────────────────────
  } else if (commandName === "sendpanel") {
    const targetChannel = interaction.options.getChannel("channel", true);
    const shouldPin     = interaction.options.getBoolean("pin") ?? false;
    const modal = new ModalBuilder()
      .setCustomId(`panel_modal:${targetChannel.id}:${shouldPin}`)
      .setTitle("Create Button Panel");
    modal.addComponents(
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("title").setLabel("Embed title").setStyle(TextInputStyle.Short).setMaxLength(256).setRequired(true),
      ),
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("description").setLabel("Embed description / body text").setStyle(TextInputStyle.Paragraph).setMaxLength(2000).setRequired(true),
      ),
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("color").setLabel("Colour (hex e.g. #FF0000) — blank = blurple").setStyle(TextInputStyle.Short).setRequired(false).setPlaceholder("#5865F2"),
      ),
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId("buttons")
          .setLabel("Buttons — one per line: Label | Text shown when clicked")
          .setStyle(TextInputStyle.Paragraph)
          .setMaxLength(4000)
          .setRequired(true)
          .setPlaceholder("Chain of Command | The chain of command is...\nRules | Rule 1: No teamkilling..."),
      ),
    );
    await interaction.showModal(modal);

  // ── Send webhook embed ────────────────────────────────────────────────────
  } else if (commandName === "sendwebhook") {
    const targetChannel = interaction.options.getChannel("channel", true);
    const shouldPin     = interaction.options.getBoolean("pin") ?? false;
    // Store target channel + pin preference in the customId so modal submit can use them
    const modal = new ModalBuilder()
      .setCustomId(`webhook_modal:${targetChannel.id}:${shouldPin}`)
      .setTitle("Customise Embed");
    modal.addComponents(
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("title").setLabel("Title").setStyle(TextInputStyle.Short).setMaxLength(256).setRequired(true),
      ),
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("description").setLabel("Description / body text").setStyle(TextInputStyle.Paragraph).setMaxLength(4000).setRequired(true),
      ),
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("color").setLabel("Colour (hex, e.g. #FF0000) — leave blank for default").setStyle(TextInputStyle.Short).setRequired(false).setPlaceholder("#5865F2"),
      ),
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("footer").setLabel("Footer text — leave blank to omit").setStyle(TextInputStyle.Short).setMaxLength(2048).setRequired(false),
      ),
      new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
        new TextInputBuilder().setCustomId("image").setLabel("Image URL — leave blank to omit").setStyle(TextInputStyle.Short).setRequired(false),
      ),
    );
    await interaction.showModal(modal);

  // ── Filter word management commands ───────────────────────────────────────
  } else if (commandName === "setfilterlog") {
    if (!hasChatModPerms(interaction)) { await interaction.reply({ content: "❌ Chat Mod role required.", ephemeral: true }); return; }
    const ch = interaction.options.getChannel("channel", true);
    const cfg = loadConfig(); cfg.filterLogChannelId = ch.id; saveConfig(cfg);
    await interaction.reply({ content: `✅ Filter logs will now be posted in <#${ch.id}>.`, ephemeral: true });

  } else if (commandName === "addfilter") {
    if (!hasChatModPerms(interaction)) { await interaction.reply({ content: "❌ Chat Mod role required.", ephemeral: true }); return; }
    const word = interaction.options.getString("word", true).toLowerCase().trim();
    const added = addFilterWord(word);
    await interaction.reply({ content: added ? `✅ **"${word}"** added to the filter. Messages containing it will now be auto-deleted.` : `ℹ️ **"${word}"** is already in the filter.`, ephemeral: true });

  } else if (commandName === "removefilter") {
    if (!hasChatModPerms(interaction)) { await interaction.reply({ content: "❌ Chat Mod role required.", ephemeral: true }); return; }
    const word = interaction.options.getString("word", true).toLowerCase().trim();
    if (BASELINE_SLURS.includes(word)) { await interaction.reply({ content: `❌ **"${word}"** is in the baseline slur list and cannot be removed.`, ephemeral: true }); return; }
    const removed = removeFilterWord(word);
    await interaction.reply({ content: removed ? `✅ **"${word}"** removed from the custom filter.` : `ℹ️ **"${word}"** wasn't in the custom filter list.`, ephemeral: true });

  } else if (commandName === "listfilter") {
    if (!hasChatModPerms(interaction)) { await interaction.reply({ content: "❌ Chat Mod role required.", ephemeral: true }); return; }
    const custom = loadFilterWords();
    const baselineCount = BASELINE_SLURS.length;
    const lines = [
      `**🔍 Active filter — ${baselineCount + custom.length} words total**`,
      `• **Baseline (${baselineCount}):** ${baselineCount} racial slurs & derogatory terms (hardcoded, always active)`,
      `• **Custom (${custom.length}):** ${custom.length > 0 ? custom.map((w) => `\`${w}\``).join(", ") : "None added yet"}`,
      "",
      "Use `/addfilter` or `/removefilter` to manage the custom list.",
    ];
    await interaction.reply({ content: lines.join("\n"), ephemeral: true });
  }
});

// ─── Message filter — auto-delete + auto server warn ─────────────────────────
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;                    // ignore bots
  if (!message.guild)      return;                   // DMs only if in guild
  if (!message.content)    return;                   // no content to check

  const matched = detectFilteredWord(message.content);
  if (!matched) return;

  // Delete the offending message
  try { await message.delete(); } catch { /* already deleted / no perms */ }

  // Issue an automatic server warn
  const userId   = message.author.id;
  const username = message.author.tag;
  const reason   = `Filtered word detected (auto-moderation)`;

  const result = await issueSrvWarn(message.guild, userId, username, reason, "auto", message.id);

  // DM the user
  try {
    let dm = `🚫 Your message in **${message.guild.name}** was removed — it contained a filtered word.\n**Reason:** ${reason}`;
    if (result.chatStrikeIssued) dm += `\n\n⚠️ This also triggered a **chat strike**.`;
    if (result.tempMuteApplied) dm += `\n🔇 You have been temporarily muted in moderated channels (${result.tempMuteApplied}).`;
    await message.author.send(dm);
  } catch { /* DMs closed */ }

  // Post to filter log channel if configured
  const cfg = loadConfig();
  if (cfg.filterLogChannelId) {
    try {
      const logCh = await client.channels.fetch(cfg.filterLogChannelId);
      if (logCh?.isTextBased()) {
        const preview = message.content.length > 80
          ? message.content.slice(0, 80) + "…"
          : message.content;
        const censored = preview.replace(/[a-zA-Z]/g, (c, i) => i % 3 === 1 ? "*" : c);
        const logEmbed = new EmbedBuilder()
          .setColor(0xFF0000)
          .setTitle("🚫 Message Auto-Deleted")
          .addFields(
            { name: "User", value: `<@${userId}> (${username})`, inline: true },
            { name: "Channel", value: `<#${message.channelId}>`, inline: true },
            { name: "Triggered by", value: `\`${matched}\``, inline: true },
            { name: "Server warn count", value: `${result.activeCount}`, inline: true },
            { name: "Chat strike issued", value: result.chatStrikeIssued ? "Yes" : "No", inline: true },
            { name: "Temp mute applied", value: result.tempMuteApplied ?? "No", inline: true },
            { name: "Message preview (censored)", value: `\`\`\`${censored}\`\`\`` },
          )
          .setFooter({ text: `User ID: ${userId}` })
          .setTimestamp();
        await (logCh as TextChannel).send({ embeds: [logEmbed] });
      }
    } catch (err) { logger.error({ err }, "Failed to post filter log"); }
  }

  logger.info({ userId, username, matched, guildId: message.guild.id }, "Auto-filter: deleted message + issued server warn");
});

export function startBot(): void {
  client.login(token).catch((err) => {
    logger.error({ err }, "Failed to log in to Discord");
    process.exit(1);
  });
}
