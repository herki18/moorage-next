/**
 * What `/delegate` puts in a message, for the agent that reads it. The ids are complete, so the
 * agent needs no lookup, and its own model must not go through a native tool that ignores the
 * account and effort.
 */
export const MOORAGE_DELEGATION_RULE = `- \`N × model:<instance>/<model> effort:<level>\` in the user's message is an exact order: call \`delegate_task\` N times at once, also for your own model, each with \`target:{providerInstanceId:"<instance>",model:"<model>",options:{effort:"<level>"}}\` copied as written. \`any-…\` instances are valid and need no \`orchestrator_capabilities\`. Unless the user split the work, give each its own part or angle, and a \`title\`. Several that edit files: \`isolation:"worktree"\`. One refused: start no substitute, say why.`;
