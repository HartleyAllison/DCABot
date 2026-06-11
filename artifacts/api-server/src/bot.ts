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

if (!token) {
  throw new Error("DISCORD_BOT_TOKEN environment variable is required.");
}

const SCHEDULE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MESSAGE_FILE = resolve("./scheduled-message.txt");
const CHANNELS_FILE = resolve("./scheduled-channels.json");

const DEFAULT_MESSAGE = `Upon finishing an event, insert the log as shown:

**Host**: Your Code-Name
**Event type:** MISSION/HARDCORE/OPERATION/TRAINING
**Attendees:** @them
**Feedback:** bried feedback

|| <@&1514024607001084107> ||`;

const DEFAULT_CHANNELS = ["1513658932705628383"];

function loadMessage(): string {
  if (existsSync(MESSAGE_FILE)) {
    return readFileSync(MESSAGE_FILE, "utf-8");
  }
  saveMessage(DEFAULT_MESSAGE);
  return DEFAULT_MESSAGE;
}

function saveMessage(text: string): void {
  writeFileSync(MESSAGE_FILE, text, "utf-8");
}

function loadChannels(): string[] {
  if (existsSync(CHANNELS_FILE)) {
    return JSON.parse(readFileSync(CHANNELS_FILE, "utf-8")) as string[];
  }
  saveChannels(DEFAULT_CHANNELS);
  return DEFAULT_CHANNELS;
}

function saveChannels(ids: string[]): void {
  writeFileSync(CHANNELS_FILE, JSON.stringify(ids), "utf-8");
}

const commands = [
  new SlashCommandBuilder()
    .setName("hello")
    .setDescription("Say hi to the bot!"),
  new SlashCommandBuilder()
    .setName("ping")
    .setDescription("Check the bot's response time"),
  new SlashCommandBuilder()
    .setName("help")
    .setDescription("Show available commands"),
  new SlashCommandBuilder()
    .setName("setmessage")
    .setDescription("Edit the message the bot posts every 6 hours"),
  new SlashCommandBuilder()
    .setName("previewmessage")
    .setDescription("Preview the current scheduled message"),
  new SlashCommandBuilder()
    .setName("postnow")
    .setDescription("Immediately post the scheduled message to all channels"),
  new SlashCommandBuilder()
    .setName("addchannel")
    .setDescription("Add a channel to the scheduled post list")
    .addChannelOption((opt) =>
      opt
        .setName("channel")
        .setDescription("The channel to add")
        .setRequired(true),
    ),
  new SlashCommandBuilder()
    .setName("removechannel")
    .setDescription("Remove a channel from the scheduled post list")
    .addChannelOption((opt) =>
      opt
        .setName("channel")
        .setDescription("The channel to remove")
        .setRequired(true),
    ),
  new SlashCommandBuilder()
    .setName("listchannels")
    .setDescription("List all channels the bot posts to"),
].map((cmd) => cmd.toJSON());

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

async function postScheduledMessage(): Promise<void> {
  const message = loadMessage();
  const channelIds = loadChannels();
  for (const channelId of channelIds) {
    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel || !channel.isTextBased()) {
        logger.warn({ channelId }, "Channel not found or not text-based");
        continue;
      }
      await (channel as TextChannel).send(message);
      logger.info({ channelId }, "Posted scheduled message");
    } catch (err) {
      logger.error({ err, channelId }, "Failed to post scheduled message");
    }
  }
}

client.once(Events.ClientReady, async (c) => {
  logger.info({ tag: c.user.tag }, "Discord bot is online!");

  const rest = new REST({ version: "10" }).setToken(token!);
  try {
    await rest.put(Routes.applicationCommands(c.user.id), { body: commands });
    logger.info("Slash commands registered globally.");
  } catch (err) {
    logger.error({ err }, "Failed to register slash commands");
  }

  await postScheduledMessage();
  setInterval(() => {
    postScheduledMessage().catch((err) => {
      logger.error({ err }, "Unhandled error in scheduled post");
    });
  }, SCHEDULE_INTERVAL_MS);
});

client.on(Events.InteractionCreate, async (interaction: Interaction) => {
  if (interaction.isChatInputCommand()) {
    const { commandName } = interaction;

    if (commandName === "hello") {
      await interaction.reply("Hi there! I am alive and so happy to be here!");
    } else if (commandName === "ping") {
      await interaction.reply(`Pong! Latency: ${client.ws.ping}ms`);
    } else if (commandName === "help") {
      await interaction.reply(
        "**Available commands:**\n" +
          "`/hello` — Say hi to me!\n" +
          "`/ping` — Check my response time\n" +
          "`/setmessage` — Edit the scheduled message\n" +
          "`/previewmessage` — Preview the current scheduled message\n" +
          "`/postnow` — Post the scheduled message right now\n" +
          "`/addchannel` — Add a channel to the post list\n" +
          "`/removechannel` — Remove a channel from the post list\n" +
          "`/listchannels` — Show all channels the bot posts to\n" +
          "`/help` — Show this list",
      );
    } else if (commandName === "previewmessage") {
      const current = loadMessage();
      await interaction.reply({
        content: `**Current scheduled message:**\n\n${current}`,
        ephemeral: true,
      });
    } else if (commandName === "postnow") {
      await interaction.deferReply({ ephemeral: true });
      await postScheduledMessage();
      await interaction.editReply("✅ Message posted to all channels!");
    } else if (commandName === "listchannels") {
      const ids = loadChannels();
      if (ids.length === 0) {
        await interaction.reply({
          content: "No channels configured yet. Use `/addchannel` to add one.",
          ephemeral: true,
        });
      } else {
        const list = ids.map((id) => `<#${id}>`).join("\n");
        await interaction.reply({
          content: `**Posting to these channels every 6 hours:**\n${list}`,
          ephemeral: true,
        });
      }
    } else if (commandName === "addchannel") {
      const channel = interaction.options.getChannel("channel", true);
      const ids = loadChannels();
      if (ids.includes(channel.id)) {
        await interaction.reply({
          content: `<#${channel.id}> is already in the list.`,
          ephemeral: true,
        });
      } else {
        ids.push(channel.id);
        saveChannels(ids);
        logger.info({ channelId: channel.id }, "Added channel to schedule");
        await interaction.reply({
          content: `✅ <#${channel.id}> added! The bot will now post there every 6 hours.`,
          ephemeral: true,
        });
      }
    } else if (commandName === "removechannel") {
      const channel = interaction.options.getChannel("channel", true);
      const ids = loadChannels();
      const updated = ids.filter((id) => id !== channel.id);
      if (updated.length === ids.length) {
        await interaction.reply({
          content: `<#${channel.id}> wasn't in the list.`,
          ephemeral: true,
        });
      } else {
        saveChannels(updated);
        logger.info({ channelId: channel.id }, "Removed channel from schedule");
        await interaction.reply({
          content: `✅ <#${channel.id}> removed from the post list.`,
          ephemeral: true,
        });
      }
    } else if (commandName === "setmessage") {
      const modal = new ModalBuilder()
        .setCustomId("setmessage_modal")
        .setTitle("Edit Scheduled Message");

      const input = new TextInputBuilder()
        .setCustomId("message_input")
        .setLabel("New message")
        .setStyle(TextInputStyle.Paragraph)
        .setValue(loadMessage())
        .setMaxLength(2000)
        .setRequired(true);

      const row =
        new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(
          input,
        );

      modal.addComponents(row);
      await interaction.showModal(modal);
    }
  } else if (interaction.isModalSubmit()) {
    if (interaction.customId === "setmessage_modal") {
      const newMessage =
        interaction.fields.getTextInputValue("message_input");
      saveMessage(newMessage);
      logger.info("Scheduled message updated via /setmessage");
      await interaction.reply({
        content: "✅ Message updated! It will be used on the next post.",
        ephemeral: true,
      });
    }
  }
});

export function startBot(): void {
  client.login(token).catch((err) => {
    logger.error({ err }, "Failed to log in to Discord");
    process.exit(1);
  });
}
