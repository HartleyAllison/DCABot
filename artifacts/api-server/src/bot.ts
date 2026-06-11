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

const SCHEDULED_CHANNEL_IDS = ["1513658932705628383"];
const SCHEDULE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MESSAGE_FILE = resolve("./scheduled-message.txt");

const DEFAULT_MESSAGE = `Upon finishing an event, insert the log as shown:

**Host**: Your Code-Name
**Event type:** MISSION/HARDCORE/OPERATION/TRAINING
**Attendees:** @them
**Feedback:** bried feedback

|| <@&1514024607001084107> ||`;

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
].map((cmd) => cmd.toJSON());

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

async function postScheduledMessage(): Promise<void> {
  const message = loadMessage();
  for (const channelId of SCHEDULED_CHANNEL_IDS) {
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
