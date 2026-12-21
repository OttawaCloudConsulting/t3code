import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  type ContextMenuItem,
  type EnvironmentId,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type ServerProvider,
} from "@t3tools/contracts";
import { providerArtifactDocument } from "@t3tools/shared/providerArtifactDocument";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  ExternalLinkIcon,
  Globe2Icon,
  MessageSquarePlusIcon,
  UsersIcon,
} from "lucide-react";
import { useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";

import { openUrlInPreview } from "~/browser/openFileInPreview";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { useOpenInSystemBrowser } from "~/browser/useOpenInSystemBrowser";
import { ClaudeAI } from "~/components/Icons";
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
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useComposerHandleContext } from "~/composerHandleContext";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "~/contextMenuSource";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { readLocalApi } from "~/localApi";
import { type ArtifactSelection, useRightPanelStore } from "~/rightPanelStore";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

const OUTSIDE_REASONS = {
  editor: msg("This kind of artifact has its own editor on claude.ai."),
  capabilities: msg("This artifact uses connectors or saved data that only work on claude.ai."),
  files: msg("This artifact loads files that only claude.ai serves."),
  size: msg("This artifact is too large to show here."),
} as const;

type ArtifactMenuAction =
  | "open"
  | "open-in-preview"
  | "open-external"
  | "copy-link"
  | "add-to-chat";

const isArtifactAccount = (provider: ServerProvider) =>
  provider.enabled && provider.browsesArtifacts === true;

/** Labs → Claude Artifacts on this machine. Off until its config loads, and on a server without it. */
function useClaudeArtifactsEnabled(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.settings.claudeArtifactsEnabled === true,
  );
}

export function useCanBrowseArtifacts(environmentId: EnvironmentId | null): boolean {
  const enabled = useClaudeArtifactsEnabled(environmentId);
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const providers = useEnvironmentProvidersIgnoringCheckedAt().get(
    environmentId ?? ("" as EnvironmentId),
  );
  return enabled && canManage && (providers ?? []).some(isArtifactAccount);
}

const accountLabel = (account: ServerProvider) => {
  const name = account.displayName ?? account.instanceId;
  return account.auth.email ? `${name} · ${account.auth.email}` : name;
};

function ActionButton(props: {
  label: string;
  compact?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  const button = (
    <Button
      size={props.compact ? "icon-xs" : "xs"}
      variant={props.compact ? "ghost" : "outline"}
      aria-label={props.compact ? props.label : undefined}
      disabled={props.disabled}
      aria-busy={props.disabled || undefined}
      onClick={props.onClick}
    >
      {props.children}
      {props.compact ? null : props.label}
    </Button>
  );
  return props.compact ? <SharedTooltipTrigger render={button} label={props.label} /> : button;
}

function ArtifactMessage(props: { title: string; description: string; children?: ReactNode }) {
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

export function ProviderArtifactsPanel(props: {
  threadRef: ScopedThreadRef;
  selected: ArtifactSelection | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { threadRef, selected } = props;
  const composerRef = useComposerHandleContext();
  const openPreview = useAtomCommand(previewEnvironment.open, "open artifact in browser");
  const openInSystemBrowser = useOpenInSystemBrowser(threadRef.environmentId);
  const canOperatePreview = useEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope);
  const previewAvailable = usePreviewAvailable(threadRef.environmentId);
  const canPreview = canOperatePreview && previewAvailable;
  const enabled = useClaudeArtifactsEnabled(threadRef.environmentId);
  const accounts = (
    useEnvironmentProvidersIgnoringCheckedAt().get(threadRef.environmentId) ?? []
  ).filter(isArtifactAccount);
  const [chosenInstanceId, setChosenInstanceId] = useState<ProviderInstanceId | null>(null);
  const account =
    accounts.find((entry) => entry.instanceId === chosenInstanceId) ?? accounts[0] ?? null;
  const selectedEligible =
    selected !== undefined && accounts.some((entry) => entry.instanceId === selected.instanceId);

  const list = useEnvironmentQuery(
    enabled && !selected && account
      ? serverEnvironment.providerArtifacts({
          environmentId: threadRef.environmentId,
          input: { instanceId: account.instanceId },
        })
      : null,
  );
  const page = useEnvironmentQuery(
    enabled && selectedEligible && !selected.external
      ? serverEnvironment.providerArtifact({
          environmentId: threadRef.environmentId,
          input: { instanceId: selected.instanceId, artifactId: selected.artifactId },
        })
      : null,
  );

  if (!enabled) {
    return (
      <ArtifactMessage
        title={gt`Claude Artifacts is off`}
        description={gt`Turn it on for this machine in Settings → Labs.`}
      >
        <Button
          size="xs"
          variant="outline"
          render={
            <Link
              to="/settings/labs"
              search={{ machine: threadRef.environmentId }}
              hash="claude-artifacts-beta"
            />
          }
        >
          <T>Open Labs</T>
        </Button>
      </ArtifactMessage>
    );
  }

  if ((!selected && account === null) || (selected && !selectedEligible)) {
    return (
      <ArtifactMessage
        title={gt`Claude Artifacts are unavailable`}
        description={gt`Sign in to Claude with a Claude subscription to browse artifacts.`}
      />
    );
  }

  const addToChat = (artifact: ArtifactSelection) => {
    if (composerRef?.current?.addArtifactContext(artifact)) return;
    toastManager.add({
      type: "error",
      title: gt`Unable to add to chat`,
      description: gt`The chat isn't ready to accept input right now.`,
    });
  };

  const openInT3Browser = (url: string) => void openUrlInPreview({ threadRef, url, openPreview });

  const openExternally = (url: string) =>
    void openInSystemBrowser(url).catch((cause: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Unable to open in browser`,
          description: thrownErrorMessage(cause, messages) ?? gt`An error occurred.`,
        }),
      );
    });

  const copyLink = (url: string) =>
    void writeTextToClipboard(url, {
      target: "link",
      unavailableMessage: msg("Clipboard API is unavailable while copying link."),
      failureMessage: msg("Failed to copy link to the clipboard."),
    }).catch((cause: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy the link`,
          description: thrownErrorMessage(cause, messages) ?? gt`An error occurred.`,
        }),
      );
    });

  const showArtifactMenu = async (
    event: ReactMouseEvent,
    artifact: ArtifactSelection,
    options: { canOpen: boolean },
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const api = readLocalApi();
    if (!api) return;
    const items: ContextMenuItem<ArtifactMenuAction>[] = [
      ...(options.canOpen
        ? [{ id: "open" as const, label: gt({ context: "verb, opens a file" })`Open` }]
        : []),
      ...(canPreview ? [{ id: "open-in-preview" as const, label: gt`Open in T3 browser` }] : []),
      { id: "open-external", label: gt`Open in system browser` },
      { id: "copy-link", label: gt`Copy link` },
      { id: "add-to-chat", label: gt`Add to chat` },
    ];
    let action: ArtifactMenuAction | null = null;
    try {
      action = await api.contextMenu.show(
        items,
        { x: event.clientX, y: event.clientY },
        contextMenuSourceOf(event),
      );
    } catch {
      return;
    }
    switch (action) {
      case "open":
        useRightPanelStore.getState().openArtifact(threadRef, artifact);
        break;
      case "open-in-preview":
        openInT3Browser(artifact.url);
        break;
      case "open-external":
        openExternally(artifact.url);
        break;
      case "copy-link":
        copyLink(artifact.url);
        break;
      case "add-to-chat":
        addToChat(artifact);
        break;
    }
  };

  const openButtons = (url: string, compact = false) => (
    <>
      {canPreview ? (
        <ActionButton
          label={gt`Open in T3 browser`}
          compact={compact}
          onClick={() => openInT3Browser(url)}
        >
          <Globe2Icon aria-hidden />
        </ActionButton>
      ) : null}
      <ActionButton
        label={gt`Open in system browser`}
        compact={compact}
        onClick={() => openExternally(url)}
      >
        <ExternalLinkIcon aria-hidden />
      </ActionButton>
    </>
  );

  const query = selected ? page : list;
  const html = selected && page.data?.kind === "document" ? page.data.html : null;
  const still =
    selected !== undefined && page.data?.kind === "document" && page.data.inert === true;
  const outsideKey = selected
    ? selected.external
      ? "editor"
      : page.data?.kind === "external"
        ? page.data.reason
        : null
    : null;
  const artifacts = list.data?.artifacts;

  const renderError = (title: string, description: string, url: string) => (
    <ArtifactMessage title={title} description={description}>
      <ActionButton label={gt`Retry`} disabled={query.isPending} onClick={query.refresh}>
        <RefreshIcon refreshing={query.isPending} />
      </ActionButton>
      {openButtons(url)}
    </ArtifactMessage>
  );

  let body: ReactNode = (
    <div className="flex min-h-0 flex-1 items-center justify-center">
      <Spinner />
    </div>
  );
  if (selected) {
    if (html !== null) {
      body = (
        <>
          {still ? (
            <p className="shrink-0 border-b border-border/70 px-3 py-1.5 text-2xs text-muted-foreground">
              <T>Still preview. Open it on claude.ai to present or edit.</T>
            </p>
          ) : null}
          <iframe
            key={`${selected.instanceId}:${selected.artifactId}`}
            title={selected.title || gt`Claude Artifact`}
            sandbox={still ? "" : "allow-scripts"}
            referrerPolicy="no-referrer"
            srcDoc={providerArtifactDocument(html, {
              artifactId: selected.artifactId,
              inert: still,
            })}
            className="block min-h-0 w-full flex-1 border-0 bg-white"
          />
        </>
      );
    } else if (outsideKey !== null) {
      body = (
        <ArtifactMessage
          title={gt`Opens on claude.ai`}
          description={messages(OUTSIDE_REASONS[outsideKey])}
        >
          {openButtons(selected.url)}
        </ArtifactMessage>
      );
    } else if (page.error !== null) {
      body = renderError(gt`Could not load this artifact`, page.error, selected.url);
    }
  } else if (!account || artifacts === undefined) {
    if (list.error !== null) {
      body = renderError(gt`Could not load artifacts`, list.error, "https://claude.ai/artifacts");
    }
  } else if (artifacts.length === 0) {
    body = (
      <ArtifactMessage
        title={gt`No artifacts yet`}
        description={gt`Pages and documents Claude publishes for this account appear here.`}
      />
    );
  } else {
    body = (
      <ScrollArea scrollFade className="min-h-0 flex-1">
        <ul aria-label={gt`Claude Artifacts`} className="m-0 flex list-none flex-col p-1.5">
          {artifacts.map((artifact) => {
            const selection: ArtifactSelection = {
              instanceId: account.instanceId,
              artifactId: artifact.id,
              title: artifact.title,
              url: artifact.url,
              external: artifact.external,
            };
            return (
              <li
                key={artifact.id}
                className="group/artifact flex list-none items-center gap-1 rounded-md hover:bg-accent/50 focus-within:bg-accent/50"
                onContextMenu={(event) =>
                  void showArtifactMenu(event, selection, { canOpen: true })
                }
              >
                <button
                  type="button"
                  onClick={() => useRightPanelStore.getState().openArtifact(threadRef, selection)}
                  onKeyDown={openContextMenuFromKeyboard}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-none"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-foreground">
                      {artifact.title || gt`Untitled`}
                    </span>
                    <span className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
                      {artifact.typeLabel ? (
                        <span className="truncate">{artifact.typeLabel}</span>
                      ) : null}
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
                  <ActionButton
                    label={gt`Add to chat`}
                    compact
                    onClick={() => addToChat(selection)}
                  >
                    <MessageSquarePlusIcon aria-hidden />
                  </ActionButton>
                </span>
              </li>
            );
          })}
        </ul>
        {list.data?.truncated ? (
          <p className="px-3.5 pb-3 text-2xs text-muted-foreground">
            <T>Showing the most recent artifacts. Open claude.ai to see the rest.</T>
          </p>
        ) : null}
      </ScrollArea>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        className="flex h-9 shrink-0 items-center gap-1 border-b border-border/70 px-2"
        onContextMenu={
          selected
            ? (event) => void showArtifactMenu(event, selected, { canOpen: false })
            : undefined
        }
      >
        {selected ? (
          <>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => useRightPanelStore.getState().openArtifact(threadRef, null)}
            >
              <ArrowLeftIcon aria-hidden />
              <T>Back</T>
            </Button>
            <span className="min-w-0 flex-1 truncate px-1 text-xs font-medium">
              {selected.title || gt`Untitled`}
            </span>
            <ActionButton label={gt`Add to chat`} compact onClick={() => addToChat(selected)}>
              <MessageSquarePlusIcon aria-hidden />
            </ActionButton>
          </>
        ) : account ? (
          <>
            {accounts.length > 1 ? (
              <Select
                value={account.instanceId}
                onValueChange={(value) => {
                  if (value !== null) setChosenInstanceId(value);
                }}
              >
                <SelectTrigger size="compact" variant="ghost" aria-label={gt`Claude account`}>
                  <SelectValue>{accountLabel(account)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {accounts.map((entry) => (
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
          </>
        ) : null}
        {selected?.external ? null : (
          <ActionButton
            label={gt`Refresh`}
            compact
            disabled={query.isPending}
            onClick={query.refresh}
          >
            <RefreshIcon refreshing={query.isPending} />
          </ActionButton>
        )}
        {html === null || !selected ? null : openButtons(selected.url, true)}
      </div>
      {body}
    </div>
  );
}
