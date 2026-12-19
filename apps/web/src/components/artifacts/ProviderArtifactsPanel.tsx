import {
  AuthPreviewOperateScope,
  type ProviderArtifact,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type ServerProvider,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { providerArtifactDocument } from "@t3tools/shared/providerArtifactDocument";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  ExternalLinkIcon,
  Globe2Icon,
  MessageSquarePlusIcon,
  UsersIcon,
} from "lucide-react";
import { useState } from "react";

import { openUrlInPreview } from "~/browser/openFileInPreview";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { ClaudeAI } from "~/components/Icons";
import { useComposerHandleContext } from "~/composerHandleContext";
import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { type ArtifactSelection, useRightPanelStore } from "~/rightPanelStore";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

/** The signed-in provider accounts whose artifacts this client can list. */
export function providerArtifactAccounts(
  providers: ReadonlyArray<ServerProvider> | undefined,
): ReadonlyArray<ServerProvider> {
  return (providers ?? []).filter(
    (provider) => provider.enabled && provider.browsesArtifacts === true,
  );
}

function accountLabel(account: ServerProvider): string {
  const name = account.displayName ?? account.instanceId;
  return account.auth.email ? `${name} · ${account.auth.email}` : name;
}

function OpenArtifactButton(props: {
  label: string;
  compact: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  if (!props.compact) {
    return (
      <Button size="xs" variant="outline" onClick={props.onClick}>
        {props.children}
        {props.label}
      </Button>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button size="icon-xs" variant="ghost" aria-label={props.label} onClick={props.onClick}>
            {props.children}
          </Button>
        }
      />
      <TooltipPopup>{props.label}</TooltipPopup>
    </Tooltip>
  );
}

/** Attaches the artifact to the open chat as a chip the agent can read. */
function AddArtifactToChatButton(props: { artifact: ArtifactSelection }) {
  const gt = useGT();
  const composerRef = useComposerHandleContext();
  const addToChat = () => {
    const added = composerRef?.current?.addArtifactContext(props.artifact) ?? false;
    if (!added) {
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: gt`The chat isn't ready to accept input right now.`,
      });
    }
  };
  return (
    <OpenArtifactButton label={gt`Add to chat`} compact onClick={addToChat}>
      <MessageSquarePlusIcon aria-hidden />
    </OpenArtifactButton>
  );
}

/** Both ways out to claude.ai: T3's own browser where this client has one, and the system's. */
function OpenArtifactButtons(props: {
  threadRef: ScopedThreadRef;
  url: string;
  compact?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { threadRef, url, compact = false } = props;
  const openPreview = useAtomCommand(previewEnvironment.open, "open artifact in browser");
  const openInSystemBrowser = useOpenInSystemBrowser(threadRef.environmentId);
  const canOperatePreview = useEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope);
  const previewAvailable = usePreviewAvailable(threadRef.environmentId);
  const openOutside = () =>
    openInSystemBrowser(url).catch((cause: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Unable to open in browser`,
          description: thrownErrorMessage(cause, messages) ?? gt`An error occurred.`,
        }),
      );
    });
  return (
    <>
      {canOperatePreview && previewAvailable ? (
        <OpenArtifactButton
          label={gt`Open in T3 browser`}
          compact={compact}
          onClick={() => void openUrlInPreview({ threadRef, url, openPreview })}
        >
          <Globe2Icon aria-hidden />
        </OpenArtifactButton>
      ) : null}
      <OpenArtifactButton
        label={gt`Open in system browser`}
        compact={compact}
        onClick={() => void openOutside()}
      >
        <ExternalLinkIcon aria-hidden />
      </OpenArtifactButton>
    </>
  );
}

function ArtifactMessage(props: {
  title: string;
  description: string;
  children?: React.ReactNode;
}) {
  return (
    <Empty className="min-h-0 overflow-y-auto">
      <EmptyMedia variant="icon">
        <ClaudeAI />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{props.title}</EmptyTitle>
        <EmptyDescription>{props.description}</EmptyDescription>
      </EmptyHeader>
      {props.children ? (
        <div className="flex flex-wrap justify-center gap-2">{props.children}</div>
      ) : null}
    </Empty>
  );
}

function RetryButton(props: { onRetry: () => void; refreshing: boolean }) {
  return (
    <Button
      size="xs"
      variant="outline"
      onClick={props.onRetry}
      disabled={props.refreshing}
      aria-busy={props.refreshing}
    >
      <RefreshIcon refreshing={props.refreshing} />
      <T>Retry</T>
    </Button>
  );
}

function ArtifactRow(props: {
  artifact: ProviderArtifact;
  selection: ArtifactSelection;
  onSelect: () => void;
}) {
  const gt = useGT();
  const { artifact } = props;
  return (
    <li className="group/artifact flex list-none items-center gap-1 rounded-md hover:bg-accent/50 focus-within:bg-accent/50">
      <button
        type="button"
        onClick={props.onSelect}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-none"
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">
            {artifact.title || gt`Untitled`}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
            {artifact.typeLabel ? <span className="truncate">{artifact.typeLabel}</span> : null}
            {artifact.updatedAt ? (
              <span className="shrink-0">
                <RelativeTime timestamp={artifact.updatedAt} />
              </span>
            ) : null}
            {artifact.shared ? (
              <span className="inline-flex shrink-0 items-center gap-0.5">
                <UsersIcon aria-hidden className="size-2.5" />
                <T>Shared with you</T>
              </span>
            ) : null}
          </span>
        </span>
        {artifact.external ? (
          <ExternalLinkIcon
            aria-label={gt`Opens on claude.ai`}
            className="size-3.5 shrink-0 text-muted-foreground"
          />
        ) : null}
      </button>
      <span className="shrink-0 pr-1 opacity-0 group-hover/artifact:opacity-100 group-focus-within/artifact:opacity-100">
        <AddArtifactToChatButton artifact={props.selection} />
      </span>
    </li>
  );
}

function ArtifactList(props: {
  threadRef: ScopedThreadRef;
  accounts: ReadonlyArray<ServerProvider>;
  account: ServerProvider;
  onChooseAccount: (instanceId: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  const { threadRef, account } = props;
  const list = useEnvironmentQuery(
    serverEnvironment.providerArtifacts({
      environmentId: threadRef.environmentId,
      input: { instanceId: account.instanceId },
    }),
  );
  const artifacts = list.data?.artifacts;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border/70 px-2">
        {props.accounts.length > 1 ? (
          <Select
            value={account.instanceId}
            onValueChange={(value) => {
              if (value !== null) props.onChooseAccount(value);
            }}
          >
            <SelectTrigger size="compact" variant="ghost" aria-label={gt`Claude account`}>
              <SelectValue>{accountLabel(account)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {props.accounts.map((entry) => (
                <SelectItem key={entry.instanceId} value={entry.instanceId}>
                  {accountLabel(entry)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : (
          <span className="min-w-0 truncate px-1 text-xs text-muted-foreground">
            {accountLabel(account)}
          </span>
        )}
        <span className="flex-1" />
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Refresh artifacts`}
          onClick={list.refresh}
          disabled={list.isPending}
          aria-busy={list.isPending}
        >
          <RefreshIcon refreshing={list.isPending} />
        </Button>
      </div>
      {artifacts === undefined ? (
        list.error === null ? (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <Spinner aria-label={gt`Loading artifacts`} />
          </div>
        ) : (
          <ArtifactMessage title={gt`Could not load artifacts`} description={list.error}>
            <RetryButton onRetry={list.refresh} refreshing={list.isPending} />
            <OpenArtifactButtons threadRef={threadRef} url="https://claude.ai/artifacts" />
          </ArtifactMessage>
        )
      ) : artifacts.length === 0 ? (
        <ArtifactMessage
          title={gt`No artifacts yet`}
          description={gt`Pages and documents Claude publishes for this account appear here.`}
        />
      ) : (
        <ScrollArea scrollFade className="min-h-0 flex-1">
          <ul aria-label={gt`Claude Artifacts`} className="m-0 flex list-none flex-col p-1.5">
            {artifacts.map((artifact) => {
              const selection = {
                instanceId: account.instanceId,
                artifactId: artifact.id,
                title: artifact.title,
                url: artifact.url,
                external: artifact.external,
              };
              return (
                <ArtifactRow
                  key={artifact.id}
                  artifact={artifact}
                  selection={selection}
                  onSelect={() =>
                    useRightPanelStore.getState().selectArtifact(threadRef, selection)
                  }
                />
              );
            })}
          </ul>
          {list.data?.truncated ? (
            <p className="px-3.5 pb-3 text-2xs text-muted-foreground">
              <T>Showing the most recent artifacts. Open claude.ai to see the rest.</T>
            </p>
          ) : null}
        </ScrollArea>
      )}
    </div>
  );
}

function SelectedArtifact(props: { threadRef: ScopedThreadRef; selected: ArtifactSelection }) {
  const gt = useGT();
  const { threadRef, selected } = props;
  const page = useEnvironmentQuery(
    selected.external
      ? null
      : serverEnvironment.providerArtifact({
          environmentId: threadRef.environmentId,
          input: { instanceId: selected.instanceId, artifactId: selected.artifactId },
        }),
  );
  const html = page.data?.kind === "document" ? page.data.html : null;
  const still = page.data?.kind === "document" && page.data.inert === true;
  const outsideReason =
    selected.external || (page.data?.kind === "external" && page.data.reason === "editor")
      ? gt`This kind of artifact has its own editor on claude.ai.`
      : page.data?.kind !== "external"
        ? null
        : page.data.reason === "capabilities"
          ? gt`This artifact uses connectors or saved data that only work on claude.ai.`
          : page.data.reason === "files"
            ? gt`This artifact loads files that only claude.ai serves.`
            : gt`This artifact is too large to show here.`;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border/70 px-2">
        <Button
          size="xs"
          variant="ghost"
          onClick={() => useRightPanelStore.getState().selectArtifact(threadRef, null)}
        >
          <ArrowLeftIcon aria-hidden />
          <T>Artifacts</T>
        </Button>
        <span className="min-w-0 flex-1 truncate px-1 text-xs font-medium">
          {selected.title || gt`Untitled`}
        </span>
        <AddArtifactToChatButton artifact={selected} />
        {selected.external ? null : (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Refresh artifact`}
                  onClick={page.refresh}
                  disabled={page.isPending}
                  aria-busy={page.isPending}
                >
                  <RefreshIcon refreshing={page.isPending} />
                </Button>
              }
            />
            <TooltipPopup>{gt`Refresh artifact`}</TooltipPopup>
          </Tooltip>
        )}
        {html === null ? null : (
          <OpenArtifactButtons compact threadRef={threadRef} url={selected.url} />
        )}
      </div>
      {html !== null ? (
        <>
          {still ? (
            <p className="shrink-0 border-b border-border/70 px-3 py-1.5 text-2xs text-muted-foreground">
              <T>Still preview. Open it on claude.ai to present or edit.</T>
            </p>
          ) : null}
          <iframe
            title={selected.title || gt`Artifact`}
            sandbox={still ? "" : "allow-scripts"}
            referrerPolicy="no-referrer"
            srcDoc={providerArtifactDocument(html, {
              artifactId: selected.artifactId,
              inert: still,
            })}
            className="block min-h-0 w-full flex-1 border-0 bg-white"
          />
        </>
      ) : outsideReason !== null ? (
        <ArtifactMessage title={gt`Opens on claude.ai`} description={outsideReason}>
          <OpenArtifactButtons threadRef={threadRef} url={selected.url} />
        </ArtifactMessage>
      ) : page.error === null ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <Spinner aria-label={gt`Loading artifact`} />
        </div>
      ) : (
        <ArtifactMessage title={gt`Could not load this artifact`} description={page.error}>
          <RetryButton onRetry={page.refresh} refreshing={page.isPending} />
          <OpenArtifactButtons threadRef={threadRef} url={selected.url} />
        </ArtifactMessage>
      )}
    </div>
  );
}

export function ProviderArtifactsPanel(props: {
  threadRef: ScopedThreadRef;
  selected: ArtifactSelection | undefined;
}) {
  const gt = useGT();
  const { threadRef, selected } = props;
  const accounts = providerArtifactAccounts(
    useEnvironmentProvidersIgnoringCheckedAt().get(threadRef.environmentId),
  );
  const [chosenInstanceId, setChosenInstanceId] = useState<ProviderInstanceId | null>(null);
  const account =
    accounts.find((entry) => entry.instanceId === chosenInstanceId) ?? accounts[0] ?? null;

  if (selected) {
    return (
      <SelectedArtifact
        key={`${selected.instanceId}:${selected.artifactId}`}
        threadRef={threadRef}
        selected={selected}
      />
    );
  }
  if (account === null) {
    return (
      <ArtifactMessage
        title={gt`Claude Artifacts are unavailable`}
        description={gt`Sign in to Claude with a Claude subscription to browse artifacts.`}
      />
    );
  }
  return (
    <ArtifactList
      threadRef={threadRef}
      accounts={accounts}
      account={account}
      onChooseAccount={setChosenInstanceId}
    />
  );
}
