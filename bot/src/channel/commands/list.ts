import type { BotCommandSpec } from "../../telegram/port.ts";

export const COMMANDS: readonly BotCommandSpec[] = [
	{ command: "new", description: "Start a fresh context (history is kept)" },
	{ command: "clear", description: "Delete recent messages here and start a fresh context" },
	{ command: "stop", description: "Stop the current run; queued messages continue" },
	{ command: "compact", description: "Compact the context, optionally with instructions" },
	{ command: "model", description: "Choose the model for this chat" },
	{ command: "thinking", description: "Choose how hard the model thinks" },
	{ command: "jobs", description: "Scheduled jobs and routines: run, pause or delete" },
	{ command: "status", description: "Model, context, spend and queue" },
	{ command: "help", description: "What this bot does" },
];
