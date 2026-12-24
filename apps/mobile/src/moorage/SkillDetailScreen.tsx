import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { ALL_SCOPE, findWorkScope } from "@t3tools/client-runtime/moorage-sample-work";
import {
  askToEditSkillPrompt,
  skillHasStaleOrBrokenPin,
  skillNoticeText,
  skillScopeLabel,
  skillSourceLink,
  skillStateLabel,
  skillStateOnPage,
  skillTrialText,
} from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillDetail, MoorageSkillProposal } from "@t3tools/contracts/moorageSkills";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../components/ui/AppActivityIndicator";
import { AppBar } from "../components/ui/AppBar";
import { SymbolView } from "../components/ui/AppSymbol";
import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import * as Dialog from "../components/ui/Dialog";
import { EmptyState } from "../components/ui/EmptyState";
import { Notice } from "../components/ui/Notice";
import { RefreshControl } from "../components/ui/RefreshControl";
import { ScreenContent } from "../components/ui/ScreenContent";
import { SegmentedControl } from "../components/ui/SegmentedControl";
import { useAdaptiveWorkspaceLayout } from "../features/layout/adaptive-workspace-context";
import { useAndroidWorkspaceBack } from "../features/layout/workspace/useAndroidWorkspaceNavigation";
import { tryOpenWebLink } from "../lib/openExternalUrl";
import { NativeScrollView } from "../native/NativeScrollViewMarker";
import { useProjects } from "../state/entities";
import {
  createNewTaskDraft,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../state/use-composer-drafts";
import { useProducts } from "./products";
import { SkillReader } from "./SkillFiles";
import { SkillPlaces } from "./SkillPlaces";
import { SkillsProblem, SkillsStaleNotice } from "./SkillsProblem";
import {
  endSkillTrial,
  findCheckoutForSkill,
  useMayChangeSkills,
  usePendingProposals,
  useSkillDetail,
  useSkillsHome,
  useSkillsRefresh,
} from "./skillsServer";
import { SkillSuggestion } from "./SkillSuggestion";
import { SkillVersions } from "./SkillVersions";
import { useWorkScope } from "./work";

function SkillPageFrame({
  title,
  subtitle,
  action,
  refreshing,
  onRefresh,
  children,
}: {
  readonly title: string;
  readonly subtitle: string;
  readonly action: ReactNode;
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
  readonly children: ReactNode;
}) {
  const { layout } = useAdaptiveWorkspaceLayout();
  const insets = useSafeAreaInsets();
  const goBack = useAndroidWorkspaceBack();
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={title}
        subtitle={subtitle}
        onBack={layout.usesSplitView ? undefined : goBack}
      />
      <ScreenContent avoidsKeyboard>
        <NativeScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{ paddingBottom: 28 }}
          refreshControl={
            onRefresh ? (
              <RefreshControl refreshing={refreshing === true} onRefresh={onRefresh} />
            ) : undefined
          }
        >
          {children}
        </NativeScrollView>
        {action ? (
          <View
            className="border-t border-border-subtle px-4 pt-3"
            style={{ paddingBottom: Math.max(insets.bottom, 12) }}
          >
            {action}
          </View>
        ) : null}
      </ScreenContent>
    </View>
  );
}

/** A draft in a place where the agent has the skill, with the question already written. */
function AskToEdit({ detail: { skill } }: { readonly detail: MoorageSkillDetail }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { products } = useProducts();
  const { environmentId, name: home } = useSkillsHome();
  const checkouts = useProjects();
  const [workScope] = useWorkScope();
  const [opening, setOpening] = useState(false);

  const ask = async () => {
    const project = findCheckoutForSkill({
      skill,
      products,
      checkouts,
      environmentId,
      shownProjects:
        findWorkScope(products, workScope.slug)?.projects.map(({ slug }) => slug) ?? [],
    });
    if (project === null) {
      Dialog.alert(
        gt`No project to ask in`,
        skill.scope.kind === "shared"
          ? gt`An agent can change this skill only in one of your products' projects, checked out on ${{ server: home }}.`
          : gt`An agent can change this skill only in a project of ${{ place: skillScopeLabel(skill.scope, products, m) }}, checked out on ${{ server: home }}.`,
      );
      return;
    }
    setOpening(true);
    try {
      await waitForComposerDraftsLoaded();
      const draftId = createNewTaskDraft({
        environmentId: project.environmentId,
        projectId: project.id,
      });
      setComposerDraftText(draftId, askToEditSkillPrompt(skill.name));
      navigation.dispatch(
        StackActions.push("Thread", {
          draft: { draftId, title: gt`Change ${{ name: skill.name }}` },
        }),
      );
    } catch {
      Dialog.alert(gt`Could not open a thread`, gt`Try again in a moment.`);
    }
    setOpening(false);
  };

  return (
    <Button
      label={gt`Ask an agent to edit`}
      icon="square.and.pencil"
      tone="primary"
      fullWidth
      loading={opening}
      onPress={() => void ask()}
    />
  );
}

/** Says that the newest version is only for one Project, and gives it to everybody. */
function SkillTrial({
  detail: { skill },
  mayChange,
}: {
  readonly detail: MoorageSkillDetail;
  readonly mayChange: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { products } = useProducts();
  const [ending, setEnding] = useState(false);
  const text = skillTrialText(skill, products, m);
  if (text === null || skill.retiredAt !== null) return null;
  const end = async () => {
    setEnding(true);
    const { problem } = await endSkillTrial({
      name: skill.name,
      expectedRevision: skill.revision,
    });
    setEnding(false);
    if (problem !== null) Dialog.alert(gt`Not saved`, problem);
  };
  return (
    <View className="gap-3 rounded-2xl border border-border bg-card p-4">
      <Text className="text-sm leading-5 text-foreground">{text}</Text>
      {mayChange ? (
        <Button
          size="compact"
          label={gt`Now for all`}
          loading={ending}
          onPress={() => void end()}
        />
      ) : null}
    </View>
  );
}

function SkillHeader({ detail: { skill } }: { readonly detail: MoorageSkillDetail }) {
  const gt = useGT();
  const m = useMessages();
  const { stale } = skillHasStaleOrBrokenPin(skill);
  const source = skill.source === null ? null : skillSourceLink(skill.source);
  return (
    <View className="gap-3">
      <View className="gap-2 px-1">
        <Text selectable className="text-base leading-6 text-foreground">
          {skill.description}
        </Text>
        {source === null ? null : (
          <Pressable
            accessibilityRole="link"
            onPress={() => void tryOpenWebLink(source.url, "external-link")}
            className="min-h-8 flex-row items-center gap-1.5 active:opacity-60"
          >
            <Text className="shrink text-sm text-primary-text">
              {gt`From ${{ repository: source.label }} on GitHub`}
            </Text>
            <SymbolView name="arrow.up.right" size={12} tintColorClassName="accent-icon-muted" />
          </Pressable>
        )}
        {stale && skill.retiredAt === null ? (
          <Text className="text-xs text-foreground-muted">
            {gt`Some places use an older version.`}
          </Text>
        ) : null}
      </View>
      {skill.notices.map((notice) => (
        <Notice
          key={`${notice.code}:${notice.path}`}
          tone={notice.severity === "warning" ? "warning" : "default"}
          title={notice.path}
          message={skillNoticeText(notice, m)}
        />
      ))}
    </View>
  );
}

type Tab = "read" | "suggestions" | "places" | "versions";

function SkillTabs({
  detail,
  mayChange,
  header,
  first,
}: {
  readonly detail: MoorageSkillDetail;
  readonly mayChange: boolean;
  /** About the skill itself: a waiting suggestion comes before it. */
  readonly header: ReactNode;
  readonly first: string | undefined;
}) {
  const gt = useGT();
  const { products } = useProducts();
  const [workScope] = useWorkScope();
  const shown = findWorkScope(products, workScope.slug);
  const { proposals } = detail;
  const [chosen, setTab] = useState<Tab | null>(null);
  const wanted = chosen ?? (proposals.length > 0 ? "suggestions" : "read");
  const tab = wanted === "suggestions" && proposals.length === 0 ? "read" : wanted;
  return (
    <>
      {proposals.length === 0 ? header : null}
      <View className="px-4 pt-3">
        <SegmentedControl
          size="compact"
          role="tab"
          selected={tab}
          onSelect={setTab}
          options={[
            ...(proposals.length > 0
              ? [
                  {
                    value: "suggestions" as const,
                    label: gt`Suggested (${{ count: proposals.length }})`,
                  },
                ]
              : []),
            { value: "read" as const, label: gt({ context: "read a skill" })`Read` },
            { value: "places" as const, label: gt({ context: "where a skill is on" })`Where` },
            { value: "versions" as const, label: gt`Versions` },
          ]}
        />
      </View>
      {proposals.length > 0 && tab !== "suggestions" ? header : null}
      {tab === "read" ? (
        <SkillReader files={detail.headFiles} />
      ) : tab === "places" ? (
        <SkillPlaces
          detail={detail}
          products={products}
          activeProductSlug={shown?.product?.slug ?? null}
          activeProjectSlug={shown?.project?.slug ?? null}
          mayChange={mayChange}
        />
      ) : tab === "versions" ? (
        <SkillVersions detail={detail} mayChange={mayChange} />
      ) : (
        <Suggestions proposals={proposals} detail={detail} mayChange={mayChange} first={first} />
      )}
    </>
  );
}

function Suggestions({
  proposals,
  detail,
  mayChange,
  first,
  onApproved,
}: {
  readonly proposals: ReadonlyArray<MoorageSkillProposal>;
  readonly detail: MoorageSkillDetail | null;
  readonly mayChange: boolean;
  /** The one a person came for, by id. */
  readonly first: string | undefined;
  readonly onApproved?: () => void;
}) {
  return (
    <View className="gap-3 px-4 pt-4">
      {[...proposals]
        .sort((left, right) => Number(right.id === first) - Number(left.id === first))
        .map((proposal) => (
          <SkillSuggestion
            key={proposal.id}
            proposal={proposal}
            skill={detail?.skill ?? null}
            mayChange={mayChange}
            {...(onApproved === undefined ? {} : { onApproved })}
          />
        ))}
    </View>
  );
}

export function SkillDetailScreen({
  route,
}: StaticScreenProps<{ readonly name: string; readonly proposal?: string }>) {
  const { name, proposal: first } = route.params;
  const gt = useGT();
  const m = useMessages();
  const { products } = useProducts();
  const [workScope] = useWorkScope();
  const home = useSkillsHome();
  const { detail, notFound, error, refresh: retry } = useSkillDetail(name);
  const waiting = usePendingProposals();
  const { refreshing, refresh } = useSkillsRefresh(name);
  // Out of reach, a decision would only fail.
  const mayChange = useMayChangeSkills() && home.state !== "away";
  const frame = { title: name, refreshing, onRefresh: () => void refresh() };

  if (detail !== null) {
    const { skill } = detail;
    const retired = skill.retiredAt !== null;
    const scope = skillScopeLabel(skill.scope, products, m);
    const page = findWorkScope(products, workScope.slug) ?? findWorkScope(products, ALL_SCOPE)!;
    const here = skillStateOnPage(skill, page, products);
    const state = skillStateLabel(here, m);
    const outdated = error ?? waiting.error;
    return (
      <SkillPageFrame
        {...frame}
        subtitle={
          retired
            ? gt`Retired · ${{ scope }}`
            : gt`${{ state }} · ${{ scope }} · version ${{ version: here.rev }}`
        }
        action={retired || !mayChange ? null : <AskToEdit detail={detail} />}
      >
        {outdated === null && home.state !== "away" ? null : (
          <View className="px-4 pt-4">
            <SkillsStaleNotice error={outdated} />
          </View>
        )}
        <SkillTabs
          key={skill.name}
          detail={detail}
          mayChange={mayChange}
          first={first}
          header={
            <View className="gap-3 px-4 pt-4">
              <SkillTrial detail={detail} mayChange={mayChange} />
              <SkillHeader detail={detail} />
            </View>
          }
        />
      </SkillPageFrame>
    );
  }

  // A suggestion for a new skill has no skill to belong to yet.
  const suggested = waiting.proposals.filter(({ skillName }) => skillName === name);
  if (suggested.length > 0)
    return (
      <SkillPageFrame {...frame} subtitle={gt`Suggested`} action={null}>
        <View className="px-4 pt-4">
          <SkillsStaleNotice error={waiting.error} />
        </View>
        <Suggestions
          proposals={suggested}
          detail={null}
          mayChange={mayChange}
          first={first}
          onApproved={retry}
        />
      </SkillPageFrame>
    );
  const problem = notFound ? waiting.error : error;
  const looking = home.state === "waiting" || (error === null && home.state === "here");
  return (
    <SkillPageFrame {...frame} subtitle="" action={null}>
      <View className="items-center pt-16">
        {looking || (notFound && waiting.loading) ? (
          <AppActivityIndicator />
        ) : notFound && problem === null ? (
          <EmptyState
            variant="plain"
            title={gt`There is no skill named ${{ name }}`}
            detail={gt`A suggestion for it may have been rejected.`}
          />
        ) : (
          <SkillsProblem error={problem} onRetry={notFound ? waiting.refresh : retry} />
        )}
      </View>
    </SkillPageFrame>
  );
}
