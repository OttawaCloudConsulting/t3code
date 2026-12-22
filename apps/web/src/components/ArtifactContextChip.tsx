import { type ArtifactContextRecord, ProviderInstanceId } from "@t3tools/contracts";
import { Schema } from "effect";
import { useGT } from "gt-react";
import { use } from "react";

import { ClaudeAI } from "~/components/Icons";
import { useRightPanelStore } from "~/rightPanelStore";
import { TimelineRowCtx } from "./chat/timelineRowContext";
import { ComposerContextActionsContext } from "./composerContextActions";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

const isProviderInstanceId = Schema.is(ProviderInstanceId);

export function ArtifactContextChip(props: {
  record: Pick<ArtifactContextRecord, "instanceId" | "artifactId" | "title" | "url" | "external">;
  copyMarkdown?: string;
}) {
  const gt = useGT();
  const timeline = use(TimelineRowCtx);
  const { openArtifact } = use(ComposerContextActionsContext);
  const { instanceId, artifactId, url } = props.record;
  const title = props.record.title || gt`Untitled`;
  const external = props.record.external === true;
  // A pasted record can name an account id this app could never have issued.
  const selection = isProviderInstanceId(instanceId)
    ? { instanceId, artifactId, title: props.record.title, url, external }
    : null;
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          kind="artifact"
          aria-label={gt`Claude Artifact, ${{ title }}`}
          data-markdown-copy={props.copyMarkdown}
          {...(selection
            ? {
                render: <button type="button" />,
                onClick: () =>
                  timeline?.threadRef
                    ? useRightPanelStore.getState().openArtifact(timeline.threadRef, selection)
                    : openArtifact(selection),
              }
            : { tabIndex: 0 })}
        >
          <ClaudeAI />
          <ContextChipLabel>{title}</ContextChipLabel>
        </ContextChip>
      }
      label={external ? gt`Claude Artifact, opens on claude.ai` : gt`Claude Artifact`}
    />
  );
}
