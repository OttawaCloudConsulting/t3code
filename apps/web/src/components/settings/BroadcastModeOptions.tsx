import {
  BROADCAST_GROUPS,
  BROADCAST_PACKS,
  broadcastPackTypes,
} from "@t3tools/client-runtime/broadcast-catalog";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { updateClientSettings, useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { Checkbox } from "../ui/checkbox";
import { Label } from "../ui/label";
import { Textarea } from "../ui/textarea";

const toggled = (ids: ReadonlyArray<string>, id: string, on: boolean) =>
  on ? [...ids.filter((other) => other !== id), id] : ids.filter((other) => other !== id);

/** What Broadcast mode hides: packs, single data types and the user's own words. */
export function BroadcastModeOptions({ readOnly }: { readonly readOnly: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const packs = useClientSettings((settings) => settings.broadcastPacks);
  const types = useClientSettings((settings) => settings.broadcastTypes);
  const locked = broadcastPackTypes(packs);
  const lockedHintId = useId();
  return (
    <div inert={readOnly} className={cn("space-y-4 pt-3 pb-2", readOnly && "opacity-50")}>
      <p className="max-w-2xl text-xs text-pretty text-muted-foreground">
        <T>
          Some things can still show, especially names and health details in ordinary sentences.
          Choosing a pack does not make you compliant with any law or standard.
        </T>
      </p>
      <fieldset className="min-w-0">
        <legend className="pb-1 text-xs text-muted-foreground">
          <T>Packs</T>
        </legend>
        <div className="grid gap-x-6 @min-[24rem]/settings-row:grid-cols-2 @min-[40rem]/settings-row:grid-cols-3">
          {BROADCAST_PACKS.map((pack) => (
            <div key={pack.id} className="flex py-1">
              <Label>
                <Checkbox
                  checked={packs.includes(pack.id)}
                  onCheckedChange={(checked) =>
                    void updateClientSettings({ broadcastPacks: toggled(packs, pack.id, checked) })
                  }
                />
                {m(pack.label)}
              </Label>
            </div>
          ))}
        </div>
      </fieldset>
      <div role="group" aria-label={gt`Data types`} className="space-y-2">
        <p id={lockedHintId} className="text-xs text-muted-foreground">
          <T>Pick any other data to hide. Grayed-out boxes are turned on by a pack.</T>
        </p>
        <div className="gap-x-6 @min-[32rem]/settings-row:columns-2">
          {BROADCAST_GROUPS.map((group) => (
            <fieldset key={group.id} className="min-w-0 break-inside-avoid pb-3">
              <legend className="pb-1 text-xs text-muted-foreground">{m(group.label)}</legend>
              {group.types.map((type) => (
                <div key={type.id} className="flex py-1">
                  <Label>
                    <Checkbox
                      checked={locked.has(type.id) || types.includes(type.id)}
                      disabled={locked.has(type.id)}
                      aria-describedby={locked.has(type.id) ? lockedHintId : undefined}
                      onCheckedChange={(checked) =>
                        void updateClientSettings({
                          broadcastTypes: toggled(types, type.id, checked),
                        })
                      }
                    />
                    {m(type.label)}
                  </Label>
                </div>
              ))}
              {group.id === "business" ? <BroadcastWordsField /> : null}
            </fieldset>
          ))}
        </div>
      </div>
    </div>
  );
}

function BroadcastWordsField() {
  const id = useId();
  const words = useClientSettings((settings) => settings.broadcastWords);
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="space-y-1.5 pt-1.5">
      <Label htmlFor={id}>
        <T>Your client and project names</T>
      </Label>
      <Textarea
        id={id}
        size="sm"
        rows={3}
        data-broadcast-field
        aria-describedby={`${id}-hint`}
        autoComplete="off"
        spellCheck={false}
        value={draft ?? words.join("\n")}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          if (draft === null) return;
          setDraft(null);
          const names = draft.split("\n").flatMap((line) => line.trim() || []);
          void updateClientSettings({ broadcastWords: [...new Set(names)] });
        }}
      />
      <p id={`${id}-hint`} className="text-xs text-pretty text-muted-foreground">
        <T>One per line. These names are always hidden, and show as dots here.</T>
      </p>
    </div>
  );
}
