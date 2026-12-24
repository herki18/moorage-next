import { buildStarterSkillMd } from "@t3tools/client-runtime/moorage-skills";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import type { WorkScope } from "../products/data";
import { send, skillsEnvironment } from "../products/store";
import { skillProblem } from "./data";
import {
  Problem,
  scopeOfPage,
  SkillDescriptionField,
  SkillNameField,
  skillNameProblem,
  SkillPlaceFields,
  type SkillPlace,
} from "./SkillFields";

export interface AddSkillDialogProps {
  readonly open: boolean;
  readonly page: WorkScope;
  readonly names: ReadonlySet<string>;
  readonly onClose: () => void;
  readonly onOpenSkill: (name: string) => void;
}

const NOTHING = { name: "", description: "", place: null as SkillPlace | null };

/** What was typed stays when the dialog closes by itself; only Cancel and a new skill clear it. */
export function NewSkillDialog({ open, page, names, onClose, onOpenSkill }: AddSkillDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const [typed, setTyped] = useState(NOTHING);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const { name } = typed;
  const description = typed.description.trim();
  const place = typed.place ?? { scope: scopeOfPage(page), mode: "listed" };
  const nameProblem = skillNameProblem(name, names, m);

  const clear = () => {
    setTyped(NOTHING);
    setProblem(null);
    onClose();
  };
  const create = async () => {
    setSaving(true);
    setProblem(null);
    const sent = await send(skillsEnvironment.create, {
      name,
      scope: place.scope,
      initialMode: place.mode,
      files: [
        { path: "SKILL.md", text: buildStarterSkillMd({ name, description }), executable: false },
      ],
    });
    setSaving(false);
    if ("problem" in sent) return setProblem(skillProblem(sent, m));
    clear();
    onOpenSkill(sent.value.name);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next || saving ? undefined : onClose())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>New skill</T>
          </DialogTitle>
          <DialogDescription>
            <T>It starts with a short SKILL.md, which you then fill in.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <SkillNameField
              autoFocus
              name={name}
              problem={nameProblem}
              onChange={(next) => setTyped({ ...typed, name: next.trim() })}
            />
            <SkillDescriptionField
              description={typed.description}
              onChange={(next) => setTyped({ ...typed, description: next })}
            />
            <SkillPlaceFields
              place={place}
              onChange={(next) => setTyped({ ...typed, place: next })}
            />
            <Problem text={problem} />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={saving} onClick={clear}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            disabled={saving || name === "" || nameProblem !== null || description === ""}
            onClick={() => void create()}
          >
            {saving ? gt`Creating…` : gt`Create skill`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
