import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";

/** Who asks for the tools, where somebody does. */
const currentScope = () => {
  const fiber = Fiber.getCurrent();
  return fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
};

/** `McpSchema.EnabledWhen` for tools of threads whose session holds a capability. */
export const offeredWith = (capability: McpInvocationContext.McpCapability) => (): boolean => {
  const scope = currentScope();
  return scope === undefined || (scope.thread !== undefined && scope.capabilities.has(capability));
};

/** The server that keeps Work keeps Products and Projects too, by the same rule. */
export const offeredWhereWorkIsKept = offeredWith("work");

/** Also to a linked environment, whose server that keeps Projects asks it for their code. */
export const offeredToLinksToo = (): boolean =>
  offeredWhereWorkIsKept() || currentScope()?.client?.linked === true;
