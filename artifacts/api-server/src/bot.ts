import {
  Client,
  GatewayIntentBits,
  Events,
  REST,
  Routes,
  SlashCommandBuilder,
  type Interaction,
  type TextChannel,
} from "discord.js";
import { logger } from "./lib/logger";

const token = process.env["DISCORD_BOT_TOKEN"];

if (!token) {
  throw new Error("DISCORD_BOT_TOKEN environment variable is required.");
}

const SCHEDULED_CHANNEL_IDS = ["1513658932705628383"];
const SCHEDULE_INTERVAL_MS = 6 * 60 * 60 * 1000;

const EVENT_LOG_REMINDER = `Upon finishing an event, insert the log as shown:

**Host**: Your Code-Name
**Event type:** MISSION/HARDCORE/OPERATION/TRAINING
**Attendees:** @them
**Feedback:** bried feedback

|| <@&1514024607001084107> ||`;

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
].map((cmd) => cmd.toJSON());

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

async function postScheduledMessage(): Promise<void> {
  for (const channelId of SCHEDULED_CHANNEL_IDS) {
    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel || !channel.isTextBased()) {
        logger.warn({ channelId }, "Channel not found or not text-based");
        continue;
      }
      await (channel as TextChannel).send(EVENT_LOG_REMINDER);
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
  if (!interaction.isChatInputCommand()) return;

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
        "`/help` — Show this list",
    );
  }
});

export function startBot(): void {
  client.login(token).catch((err) => {
    logger.error({ err }, "Failed to log in to Discord");
    process.exit(1);
  });
}
