import { createFileRoute } from "@tanstack/react-router";

import { SlashCommandsSettingsPanel } from "../components/settings/SlashCommandsSettings";

export const Route = createFileRoute("/_chat/settings/slash-commands")({
  component: SlashCommandsSettingsPanel,
});
