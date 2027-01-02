import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import { CommandId, ProjectId } from "./baseSchemas.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import { ProjectCloneStartInput } from "./projectClone.ts";
import { requiredScopesForProjectMutation } from "./settings.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.moorageArtifactsAddFile]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageArtifactsAddNote]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageArtifactsAddNotePicture]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageArtifactsUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageArtifactsRemove]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageArtifactsBringBack]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageArtifactsEmptyBin]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageArtifactsAddComment]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageArtifactsResolveComment]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageArtifactsShare]: AuthAccessWriteScope,
  [WS_METHODS.moorageArtifactsStopSharing]: AuthAccessWriteScope,
  [WS_METHODS.moorageThreadFoldersStartAnyway]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageThreadFoldersPutBack]: AuthSourceControlWriteScope,
  [WS_METHODS.moorageInstructionsSave]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageInstructionsDecide]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageMainServerChoose]: AuthSettingsWriteScope,
  [WS_METHODS.moorageMcpSave]: AuthSettingsWriteScope,
  [WS_METHODS.moorageMcpRemove]: AuthSettingsWriteScope,
  [WS_METHODS.moorageMcpSwitch]: AuthSettingsWriteScope,
  [WS_METHODS.moorageMcpSetKey]: AuthSettingsWriteScope,
  [WS_METHODS.moorageMcpPutBack]: AuthSettingsWriteScope,
  [WS_METHODS.moorageMemorySetLimit]: AuthSettingsWriteScope,
  [WS_METHODS.moorageProductsAddProduct]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageProductsChangeProduct]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageProductsRemoveProduct]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageProductsAddProject]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageProductsChangeProject]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageProductsRemoveProject]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageProductsClaimDefaultCheckout]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageProductsChooseDefaultCheckout]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageProductsForgetCheckout]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageProductsBringBackCheckout]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageStorageAsk]: AuthSettingsWriteScope,
  [WS_METHODS.moorageStorageRemove]: AuthSettingsWriteScope,
  [WS_METHODS.moorageStorageSetFolder]: AuthSettingsWriteScope,
  [WS_METHODS.moorageTurnsStop]: AuthSettingsWriteScope,
  [WS_METHODS.moorageTurnsSetOff]: AuthSettingsWriteScope,
  [WS_METHODS.moorageTurnsSetLimit]: AuthSettingsWriteScope,
  [WS_METHODS.moorageWorkCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageWorkUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageWorkDecide]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageWorkMarkDone]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageWorkSendBack]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageWorkRecordLanding]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageWorkRecordMerged]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageWorkAddNote]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageWorkSetMilestone]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageWorkSaveMilestone]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageWorkPut]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageWorkRemove]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageWorkTie]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageWorkUntie]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsPublish]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsEndTrial]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsSetBinding]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsResetBinding]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsSetScope]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsSetReplacesOwn]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsRetire]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsUnretire]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsProposalApprove]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsProposalReject]: AuthOrchestrationOperateScope,
  // The server fetches what the link names, for someone who is about to add it.
  [WS_METHODS.moorageSkillsLinkRead]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsLinkAdd]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsLinkCheck]: AuthOrchestrationOperateScope,
  [WS_METHODS.moorageSkillsLocalAdd]: AuthOrchestrationOperateScope,
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverStartUpdateDrain]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCancelUpdateDrain]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverSendDuringUpdateDrain]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverInstallUpdateNow]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  [WS_METHODS.serverSetTelemetryTier]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // The agent's commands can read the stored key, as they can read what a sent message names.
  [WS_METHODS.secretsStorePasted]: AuthOrchestrationOperateScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveWorkspace]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  // The server runs an approved layout command: approving one is running code there, as a terminal does.
  [WS_METHODS.workspaceApproveLayoutCommands]: AuthTerminalOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsApplyEdits]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  // An answer, a resume and a cancel each decide what a run's agents do next.
  [WS_METHODS.workflowsAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsCancel]: AuthOrchestrationOperateScope,
  // The server runs this file: saving it is running code there, as a terminal does.
  [WS_METHODS.workflowsSaveDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsDeleteDefinition]: AuthTerminalOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
  [WS_METHODS.captainsMoveLinkedThread]: AuthOrchestrationOperateScope,
  // Send stores and sends a report from a thread's turn: the bar of running that thread.
  [WS_METHODS.agentFeedbackAnswerRequest]: AuthOrchestrationOperateScope,
  [WS_METHODS.buildsStopBuild]: AuthSettingsWriteScope,
  [WS_METHODS.buildsSetQueueMode]: AuthSettingsWriteScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);
const decodeCloneStart = Schema.decodeUnknownSync(ProjectCloneStartInput);

/** What saving any project script asks of a session, as a project update with scripts does. */
export const PROJECT_SCRIPT_SCOPES = requiredScopesForProjectMutation({
  type: "project.update",
  commandId: CommandId.make("project-scripts"),
  projectId: ProjectId.make("project-scripts"),
  // A real script, so a rule that lets an empty list through can't drop a scope here.
  scripts: [
    { id: "setup", name: "Setup", command: "true", icon: "configure", runOnWorktreeCreate: true },
  ],
});

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  if (method === WS_METHODS.guestShareCreate || method === WS_METHODS.moorageArtifactsShare) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  // A clone's setup is saved as its checkout's worktree script, so it asks what saving one does.
  if (
    method === WS_METHODS.projectCloneStart &&
    input !== undefined &&
    decodeCloneStart(input).setup !== undefined
  ) {
    return [...new Set([AuthSourceControlWriteScope, ...PROJECT_SCRIPT_SCOPES])];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
