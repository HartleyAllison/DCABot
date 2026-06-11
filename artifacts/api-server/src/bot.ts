import {
  Client,
  GatewayIntentBits,
  Events,
  REST,
  Routes,
  SlashCommandBuilder,
  type Interaction,
} from "discord.js";
import { logger } from "./lib/logger";

const token = process.env["DISCORD_BOT_TOKEN"];

if (!token) {
  throw new Error("DISCORD_BOT_TOKEN environment variable is required.");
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
].map((cmd) => cmd.toJSON());

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

client.once(Events.ClientReady, async (c) => {
  logger.info({ tag: c.user.tag }, "Discord bot is online!");

  const rest = new REST({ version: "10" }).setToken(token!);
  try {
    await rest.put(Routes.applicationCommands(c.user.id), { body: commands });
    logger.info("Slash commands registered globally.");
  } catch (err) {
    logger.error({ err }, "Failed to register slash commands");
  }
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
