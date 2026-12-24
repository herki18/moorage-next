import { StackActions, useNavigation } from "@react-navigation/native";
import {
  skillActorLabel,
  skillNoticeText,
  skillProposalBlock,
  skillScopeLabel,
  skillWarningText,
} from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillProposal, MoorageSkillSummary } from "@t3tools/contracts/moorageSkills";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { RelativeTime } from "../components/RelativeTime";
import { AppActivityIndicator } from "../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput as TextInput } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import { Chip } from "../components/ui/Chip";
import * as Dialog from "../components/ui/Dialog";
import { Notice } from "../components/ui/Notice";
import { useProducts } from "./products";
import { SkillFileDiffs } from "./SkillFileDiffs";
import { approveSkillProposal, rejectSkillProposal, useProposalFiles } from "./skillsServer";

/** One suggestion with what it changes, and the decision. `skill` is null for a new one. */
export function SkillSuggestion({
  proposal,
  skill,
  mayChange,
  onApproved,
}: {
  readonly proposal: MoorageSkillProposal;
  readonly skill: MoorageSkillSummary | null;
  readonly mayChange: boolean;
  readonly onApproved?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { products } = useProducts();
  const { data: files, error, refresh } = useProposalFiles(proposal.id);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const block = skillProposalBlock(proposal, skill, m);
  const { fromSource, warnings, notices, actor } = proposal;
  const { thread } = actor;
  // A warning already says what the notice of the same name would.
  const otherNotices = notices.filter(({ code }) => !warnings.some((warning) => warning === code));

  const decide = async (decision: "approve" | "reject") => {
    setBusy(decision);
    const words = note.trim();
    const input = { proposalId: proposal.id, ...(words === "" ? {} : { note: words }) };
    const problem = await (decision === "approve"
      ? approveSkillProposal(input)
      : rejectSkillProposal(input));
    setBusy(null);
    if (problem !== null)
      Dialog.alert(decision === "approve" ? gt`Not approved` : gt`Not rejected`, problem);
    else if (decision === "approve") onApproved?.();
  };

  return (
    <View className="gap-3 rounded-2xl border border-border bg-card p-4">
      <View className="gap-1">
        <Text className="text-sm font-t3-semibold text-foreground">
          {proposal.isNew
            ? gt`New skill for ${{ place: skillScopeLabel(proposal.scope, products, m) }}`
            : fromSource !== null
              ? gt`Newer version from GitHub`
              : gt`Change to version ${{ version: proposal.baseRevision }}`}
        </Text>
        <Text className="text-xs text-foreground-muted">
          {skillActorLabel(actor, m)}
          {" · "}
          <RelativeTime timestamp={new Date(proposal.createdAt).toISOString()} />
          {fromSource === null ? "" : ` · ${fromSource.commit.slice(0, 7)}`}
        </Text>
      </View>

      {proposal.note === "" ? null : (
        <View className="gap-0.5">
          <Text className="text-xs font-t3-medium text-foreground-muted">
            {actor.type === "agent" ? gt`What the agent says` : gt`Note`}
          </Text>
          <Text selectable className="text-sm leading-5 text-foreground">
            {proposal.note}
          </Text>
        </View>
      )}

      {thread === undefined ? null : (
        <View className="flex-row">
          <Chip
            size="small"
            icon="text.bubble"
            label={gt`Open the thread`}
            onPress={() => navigation.dispatch(StackActions.push("Thread", thread))}
          />
        </View>
      )}

      {fromSource?.changedHere ? (
        <Notice
          tone="warning"
          icon="exclamationmark.triangle"
          message={gt`This skill was also changed here. Approving replaces those changes.`}
        />
      ) : null}
      {warnings.map((warning) => (
        <Notice
          key={warning}
          tone="danger"
          icon="exclamationmark.triangle"
          message={skillWarningText(warning, m)}
        />
      ))}
      {otherNotices.map((notice) => (
        <Notice
          key={`${notice.code}:${notice.path}`}
          tone={notice.severity === "warning" ? "warning" : "default"}
          title={notice.path}
          message={skillNoticeText(notice, m)}
        />
      ))}

      {files !== null ? (
        <SkillFileDiffs key={proposal.id} before={files.baseFiles} after={files.files} />
      ) : error !== null ? (
        <View className="gap-2">
          <Text className="text-xs text-danger-foreground">{error}</Text>
          <Button label={gt`Try again`} size="compact" onPress={refresh} />
        </View>
      ) : (
        <View className="flex-row items-center gap-2">
          <AppActivityIndicator size="small" />
          <Text className="text-xs text-foreground-muted">
            <T>Loading what it changes…</T>
          </Text>
        </View>
      )}

      {block === null ? null : (
        <Notice tone="warning" icon="exclamationmark.triangle" message={block} />
      )}
      {mayChange ? (
        <View className="gap-2.5 border-t border-border-subtle pt-3">
          <TextInput
            accessibilityLabel={gt`Your note`}
            placeholder={gt`Note (optional)`}
            value={note}
            onChangeText={setNote}
            className="rounded-xl border border-border bg-input px-3 py-2 text-base text-foreground"
          />
          <View className="flex-row gap-2.5">
            <View className="flex-1">
              <Button
                label={gt`Reject`}
                tone="danger"
                size="compact"
                fullWidth
                loading={busy === "reject"}
                disabled={busy !== null}
                onPress={() => void decide("reject")}
              />
            </View>
            <View className="flex-1">
              <Button
                label={gt`Approve`}
                tone="primary"
                size="compact"
                fullWidth
                loading={busy === "approve"}
                disabled={busy !== null || block !== null || files === null}
                onPress={() => void decide("approve")}
              />
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}
