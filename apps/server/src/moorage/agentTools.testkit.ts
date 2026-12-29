import * as Tool from "effect/ai/Tool";

import { ArtifactCommentToolkit } from "./artifacts/artifactCommentTools.ts";
import { SnapToolkit } from "./artifacts/SnapTools.ts";
import { InstructionsToolkit } from "./instructions/agent/tools.ts";
import { ProjectCheckoutToolkit } from "./products/agent/tools.ts";
import { MoorageSkillsToolkit } from "./skills/agent/tools.ts";
import { WorkToolkit } from "./work/agent/tools.ts";

/** Every tool that Moorage Next adds to T3 Code's MCP server. */
export const MOORAGE_TOOLS: ReadonlyArray<Tool.Any> = [
  WorkToolkit,
  ProjectCheckoutToolkit,
  MoorageSkillsToolkit,
  InstructionsToolkit,
  ArtifactCommentToolkit,
  SnapToolkit,
].flatMap((toolkit): ReadonlyArray<Tool.Any> => Object.values(toolkit.tools));

/** The parameters we add to tools of T3 Code. */
const MOORAGE_PARAMETERS: Readonly<Record<string, ReadonlyArray<string>>> = {
  html_render: ["pageWidth"],
};

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/** Our part of a tool of T3 Code, and the tool without it. */
const splitSchema = (name: string, schema: unknown) => {
  const properties = isObject(schema) && isObject(schema.properties) ? schema.properties : {};
  const ours = MOORAGE_PARAMETERS[name] ?? [];
  const pick = (own: boolean) =>
    Object.fromEntries(Object.entries(properties).filter(([key]) => ours.includes(key) === own));
  return {
    ours: pick(true),
    theirs: isObject(schema) ? { ...schema, properties: pick(false) } : schema,
  };
};

/** T3 Code's own part of the tools a server lists, for its size budget. */
export const withoutMoorage = <
  Listed extends { readonly tool: { readonly name: string; readonly inputSchema: unknown } },
>(
  listed: ReadonlyArray<Listed>,
) => {
  const added = new Set(MOORAGE_TOOLS.map(({ name }) => name));
  return listed
    .filter(({ tool }) => !added.has(tool.name))
    .map((entry) =>
      entry.tool.name in MOORAGE_PARAMETERS
        ? {
            ...entry,
            tool: {
              ...entry.tool,
              inputSchema: splitSchema(entry.tool.name, entry.tool.inputSchema).theirs,
            },
          }
        : entry,
    );
};

/** What we add to `html_render`, as an agent sees it. */
export const addedParameters = (tool: Tool.Any): unknown =>
  splitSchema(tool.name, Tool.getJsonSchema(tool)).ours;
