/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { buildStarterSkillMd } from "@t3tools/client-runtime/moorage-skills";
import {
  MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH,
  MOORAGE_SKILL_MAX_BUNDLE_BYTES,
  MOORAGE_SKILL_MAX_FILES,
  MOORAGE_SKILL_MAX_FILE_BYTES,
  MOORAGE_SKILL_NAME_MAX_LENGTH,
  MOORAGE_SKILL_NAME_PATTERN,
  type MoorageSkillActivationMode,
  type MoorageSkillFile,
  type MoorageSkillProposal,
  type MoorageSkillScope,
} from "@t3tools/contracts/moorageSkills";
import {
  AlertTriangleIcon,
  FolderUpIcon,
  FileJsonIcon,
  ShieldAlertIcon,
  TerminalIcon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";

import { Badge } from "~/components/ui/badge";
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
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import type { ProductEntry, WorkScope } from "../products/data";
import { useProducts } from "../products/store";
import { SkillBundleDiffView } from "./bundleDiff";
import {
  isLikelyExecutableScript,
  parseSkillFrontmatter,
  syncFrontmatterName,
} from "./bundleHelpers";
import {
  approveSkillProposal,
  createSkill,
  formatBytes,
  formatSkillActor,
  formatSkillError,
  formatSkillScope,
  rejectSkillProposal,
  useMayApproveProposals,
  useMayChangeSkills,
} from "./data";
import { validateSkillFilePath } from "./skillDraft";

function Field({
  label,
  hint,
  children,
}: {
  readonly label: string;
  readonly hint?: string | undefined;
  readonly children: ReactNode | ((id: string) => ReactNode);
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={typeof children === "function" ? id : undefined}>{label}</Label>
      {typeof children === "function" ? children(id) : children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

const ACTIVATION_OPTIONS: ReadonlyArray<{
  readonly value: MoorageSkillActivationMode;
  readonly label: string;
}> = [
  { value: "listed", label: "Listed: advertised to agents in scope" },
  { value: "on_request", label: "On request: only when referenced by name" },
  { value: "off", label: "Off: stored but inactive" },
];

function defaultScopeKey(scope: WorkScope): string {
  if (scope.project) return `project:${scope.project.slug}`;
  if (scope.product) return `product:${scope.product.slug}`;
  return "shared";
}

function parseScopeKey(key: string): MoorageSkillScope {
  if (key.startsWith("product:")) return { kind: "product", slug: key.slice("product:".length) };
  if (key.startsWith("project:")) return { kind: "project", slug: key.slice("project:".length) };
  return { kind: "shared" };
}

function scopeKeyLabel(key: string, products: ReadonlyArray<ProductEntry>): string {
  if (key === "shared") return "Shared (all products)";
  if (key.startsWith("product:")) {
    const slug = key.slice("product:".length);
    const product = products.find((entry) => entry.slug === slug);
    return `Product · ${product?.name ?? slug}`;
  }
  if (key.startsWith("project:")) {
    const slug = key.slice("project:".length);
    for (const product of products) {
      const project = product.projects.find((entry) => entry.slug === slug);
      if (project) return `Project · ${project.name}`;
    }
    return `Project · ${slug}`;
  }
  return "Shared";
}

function validateSkillName(name: string, existingNames: ReadonlySet<string>): string | null {
  const trimmed = name.trim();
  if (trimmed === "") return null;
  if (trimmed.length > MOORAGE_SKILL_NAME_MAX_LENGTH) {
    return `Must be at most ${MOORAGE_SKILL_NAME_MAX_LENGTH} characters.`;
  }
  if (!MOORAGE_SKILL_NAME_PATTERN.test(trimmed)) {
    return "Use lowercase letters, numbers, and hyphens (e.g. release-checklist).";
  }
  if (existingNames.has(trimmed)) {
    return `A skill named $${trimmed} already exists.`;
  }
  return null;
}

function ScopeSelectField({
  value,
  products,
  onChange,
}: {
  readonly value: string;
  readonly products: ReadonlyArray<ProductEntry>;
  readonly onChange: (next: string) => void;
}) {
  return (
    <Field label="Ownership scope">
      <Select value={value} onValueChange={(next) => (next === null ? undefined : onChange(next))}>
        <SelectTrigger size="sm" aria-label="Ownership scope">
          <SelectValue>{scopeKeyLabel(value, products)}</SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          <SelectItem value="shared">Shared (all products)</SelectItem>
          {products.map((product) => (
            <SelectGroup key={product.slug}>
              <SelectGroupLabel>{product.name}</SelectGroupLabel>
              <SelectItem value={`product:${product.slug}`}>Product · {product.name}</SelectItem>
              {product.projects.map((project) => (
                <SelectItem key={project.slug} value={`project:${project.slug}`}>
                  Project · {project.name}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
        </SelectPopup>
      </Select>
    </Field>
  );
}

export function NewSkillDialog({
  open,
  scope,
  existingNames,
  onClose,
  onCreated,
}: {
  readonly open: boolean;
  readonly scope: WorkScope;
  readonly existingNames: ReadonlySet<string>;
  readonly onClose: () => void;
  readonly onCreated: (name: string) => void;
}) {
  const products = useProducts();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [scopeKey, setScopeKey] = useState<string | null>(null);
  const [initialMode, setInitialMode] = useState<MoorageSkillActivationMode>("listed");
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const selectedScopeKey = scopeKey ?? defaultScopeKey(scope);
  const trimmedName = name.trim();
  const trimmedDescription = description.trim();
  const nameError = validateSkillName(trimmedName, existingNames);
  const canCreate =
    !saving &&
    trimmedName !== "" &&
    nameError === null &&
    trimmedDescription !== "" &&
    trimmedDescription.length <= MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH;

  const close = () => {
    setName("");
    setDescription("");
    setScopeKey(null);
    setInitialMode("listed");
    setProblem(null);
    onClose();
  };

  const submit = async () => {
    if (!canCreate) return;
    setSaving(true);
    setProblem(null);
    const starter = buildStarterSkillMd(trimmedName, trimmedDescription);
    const sent = await createSkill({
      name: trimmedName,
      scope: parseScopeKey(selectedScopeKey),
      description: trimmedDescription,
      files: [{ path: "SKILL.md", text: starter, executable: false }],
      initialMode,
    });
    setSaving(false);
    if ("problem" in sent) {
      setProblem(formatSkillError(sent.error, sent.problem, products));
      return;
    }
    const createdName = sent.value.skill.name;
    close();
    onCreated(createdName);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>New skill</DialogTitle>
          <DialogDescription>
            Creates a versioned skill bundle with a starter SKILL.md.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            <Field
              label="Name"
              hint={
                nameError ??
                `Lowercase letters, numbers, and hyphens. Invoked as $moorage:${trimmedName || "name"}.`
              }
            >
              {(id) => (
                <Input
                  id={id}
                  font="mono"
                  autoFocus
                  aria-invalid={nameError !== null}
                  maxLength={MOORAGE_SKILL_NAME_MAX_LENGTH}
                  value={name}
                  placeholder="release-checklist"
                  onChange={(event) => setName(event.target.value.toLowerCase())}
                />
              )}
            </Field>
            <Field label="Description">
              {(id) => (
                <Textarea
                  id={id}
                  rows={2}
                  maxLength={MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH}
                  value={description}
                  placeholder="When agents should reach for this skill and what it helps them do."
                  onChange={(event) => setDescription(event.target.value)}
                />
              )}
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <ScopeSelectField
                value={selectedScopeKey}
                products={products}
                onChange={setScopeKey}
              />
              <Field label="Initial activation">
                <Select
                  value={initialMode}
                  onValueChange={(next) => (next === null ? undefined : setInitialMode(next))}
                >
                  <SelectTrigger size="sm" aria-label="Initial activation">
                    <SelectValue>
                      {ACTIVATION_OPTIONS.find((opt) => opt.value === initialMode)?.label}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {ACTIVATION_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
            </div>
            {problem ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {problem}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={close}>
            Cancel
          </Button>
          <Button size="sm" disabled={!canCreate} onClick={() => void submit()}>
            {saving ? "Creating…" : "Create skill"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

interface RawCandidateFile {
  readonly relativePath: string;
  readonly file: File;
}

interface RejectedImportFile {
  readonly path: string;
  readonly reason: string;
}

interface PreparedImportBundle {
  readonly suggestedName: string;
  readonly suggestedDescription: string;
  readonly files: ReadonlyArray<MoorageSkillFile & { readonly byteLength: number }>;
  readonly rejected: ReadonlyArray<RejectedImportFile>;
  readonly totalBytes: number;
}

const IGNORED_SEGMENTS = new Set([".git", "node_modules", ".DS_Store", "Thumbs.db"]);
const utf8StrictDecoder = new TextDecoder("utf-8", { fatal: true });

function shouldIgnoreImportPath(path: string): boolean {
  return path.split("/").some((segment) => IGNORED_SEGMENTS.has(segment));
}

function sanitizeSuggestedName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, MOORAGE_SKILL_NAME_MAX_LENGTH);
  return MOORAGE_SKILL_NAME_PATTERN.test(cleaned) ? cleaned : "";
}

function readDirectoryEntries(reader: FileSystemDirectoryReader): Promise<Array<FileSystemEntry>> {
  return new Promise((resolve) => {
    const all: Array<FileSystemEntry> = [];
    const next = () => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) resolve(all);
          else {
            all.push(...batch);
            next();
          }
        },
        () => resolve(all),
      );
    };
    next();
  });
}

function readEntryFile(entry: FileSystemFileEntry): Promise<File | null> {
  return new Promise((resolve) => {
    entry.file(
      (file) => resolve(file),
      () => resolve(null),
    );
  });
}

async function collectDroppedEntries(items: DataTransferItemList): Promise<{
  readonly candidates: ReadonlyArray<RawCandidateFile>;
  readonly rejected: ReadonlyArray<RejectedImportFile>;
}> {
  const candidates: Array<RawCandidateFile> = [];
  const rejected: Array<RejectedImportFile> = [];
  const entries: Array<FileSystemEntry> = [];

  for (const item of Array.from(items)) {
    const entry = item.webkitGetAsEntry?.() ?? null;
    if (entry !== null) {
      entries.push(entry);
    } else if (item.kind === "file") {
      const file = item.getAsFile();
      if (file) candidates.push({ relativePath: file.name, file });
    }
  }

  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (shouldIgnoreImportPath(path)) return;
    if (entry.isDirectory) {
      const children = await readDirectoryEntries(
        (entry as FileSystemDirectoryEntry).createReader(),
      );
      for (const child of children) {
        await walk(child, path);
      }
      return;
    }
    if (entry.isFile) {
      const file = await readEntryFile(entry as FileSystemFileEntry);
      if (file === null) {
        rejected.push({ path, reason: "Unreadable entry or symlink rejected." });
        return;
      }
      candidates.push({ relativePath: path, file });
      return;
    }
    rejected.push({ path, reason: "Symlinks and special entries are not allowed." });
  };

  for (const entry of entries) {
    await walk(entry, "");
  }
  return { candidates, rejected };
}

function stripCommonRootFolder(candidates: ReadonlyArray<RawCandidateFile>): {
  readonly rootName: string;
  readonly items: ReadonlyArray<RawCandidateFile>;
} {
  const cleaned = candidates
    .map((candidate) => ({
      relativePath: candidate.relativePath.replaceAll("\\", "/").replace(/^\/+/, ""),
      file: candidate.file,
    }))
    .filter((candidate) => !shouldIgnoreImportPath(candidate.relativePath));

  if (cleaned.length === 0) return { rootName: "", items: [] };
  const firstSegments = cleaned.map((item) => item.relativePath.split("/"));
  const allHaveRoot = firstSegments.every((parts) => parts.length >= 2);
  const firstRoot = firstSegments[0]?.[0] ?? "";
  if (allHaveRoot && firstRoot !== "" && firstSegments.every((parts) => parts[0] === firstRoot)) {
    return {
      rootName: firstRoot,
      items: cleaned.map((item) => ({
        relativePath: item.relativePath.slice(firstRoot.length + 1),
        file: item.file,
      })),
    };
  }
  return { rootName: "", items: cleaned };
}

async function prepareImportedJson(
  file: File,
): Promise<PreparedImportBundle | { readonly error: string }> {
  if (file.size > MOORAGE_SKILL_MAX_BUNDLE_BYTES * 2) {
    return { error: "JSON file is too large to import." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    return { error: "Could not parse JSON skill bundle." };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { error: "Invalid skill bundle JSON." };
  }
  const record = parsed as Record<string, unknown>;
  const rawFiles = Array.isArray(record.files) ? record.files : null;
  if (!rawFiles) return { error: "JSON bundle must include a `files` array." };

  const encoder = new TextEncoder();
  const files: Array<MoorageSkillFile & { readonly byteLength: number }> = [];
  const rejected: Array<RejectedImportFile> = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const raw of rawFiles) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const rawPath = typeof entry.path === "string" ? entry.path : "";
    const text = typeof entry.text === "string" ? entry.text : null;
    const normalized = validateSkillFilePath(rawPath);
    if (normalized === null) {
      rejected.push({
        path: rawPath || "(unknown)",
        reason: "Path outside SKILL.md, references/, or scripts/.",
      });
      continue;
    }
    if (text === null || text.includes("\0")) {
      rejected.push({ path: normalized, reason: "Binary or invalid text content." });
      continue;
    }
    const folded = normalized.toLowerCase();
    if (seen.has(folded)) {
      rejected.push({ path: normalized, reason: "Duplicate case-insensitive path." });
      continue;
    }
    const byteLength = encoder.encode(text).byteLength;
    if (byteLength > MOORAGE_SKILL_MAX_FILE_BYTES) {
      rejected.push({
        path: normalized,
        reason: `Exceeds ${formatBytes(MOORAGE_SKILL_MAX_FILE_BYTES)} file limit.`,
      });
      continue;
    }
    if (files.length >= MOORAGE_SKILL_MAX_FILES) {
      rejected.push({ path: normalized, reason: `Exceeds ${MOORAGE_SKILL_MAX_FILES} file limit.` });
      continue;
    }
    if (totalBytes + byteLength > MOORAGE_SKILL_MAX_BUNDLE_BYTES) {
      rejected.push({
        path: normalized,
        reason: `Exceeds ${formatBytes(MOORAGE_SKILL_MAX_BUNDLE_BYTES)} bundle limit.`,
      });
      continue;
    }
    seen.add(folded);
    totalBytes += byteLength;
    const executable =
      normalized.startsWith("scripts/") &&
      (typeof entry.executable === "boolean"
        ? entry.executable
        : isLikelyExecutableScript(normalized, text));
    files.push({ path: normalized, text, executable, byteLength });
  }

  const skillMd = files.find((item) => item.path === "SKILL.md");
  const frontmatter = skillMd ? parseSkillFrontmatter(skillMd.text) : {};
  const suggestedName = sanitizeSuggestedName(
    frontmatter.name ?? (typeof record.name === "string" ? record.name : ""),
  );
  const suggestedDescription =
    frontmatter.description ?? (typeof record.description === "string" ? record.description : "");
  return { suggestedName, suggestedDescription, files, rejected, totalBytes };
}

async function prepareImportedCandidates(
  candidates: ReadonlyArray<RawCandidateFile>,
  initialRejected: ReadonlyArray<RejectedImportFile>,
): Promise<PreparedImportBundle> {
  const { rootName, items } = stripCommonRootFolder(candidates);
  const files: Array<MoorageSkillFile & { readonly byteLength: number }> = [];
  const rejected: Array<RejectedImportFile> = [...initialRejected];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const { relativePath, file } of items) {
    const normalized = validateSkillFilePath(relativePath);
    if (normalized === null) {
      rejected.push({
        path: relativePath,
        reason: "Outside SKILL.md, references/, or scripts/.",
      });
      continue;
    }
    const folded = normalized.toLowerCase();
    if (seen.has(folded)) {
      rejected.push({ path: normalized, reason: "Duplicate case-insensitive path." });
      continue;
    }
    if (file.size > MOORAGE_SKILL_MAX_FILE_BYTES) {
      rejected.push({
        path: normalized,
        reason: `Exceeds ${formatBytes(MOORAGE_SKILL_MAX_FILE_BYTES)} file limit.`,
      });
      continue;
    }
    if (files.length >= MOORAGE_SKILL_MAX_FILES) {
      rejected.push({ path: normalized, reason: `Exceeds ${MOORAGE_SKILL_MAX_FILES} file limit.` });
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      rejected.push({
        path: normalized,
        reason: "Could not read file (possibly a broken symlink).",
      });
      continue;
    }
    if (bytes.includes(0)) {
      rejected.push({ path: normalized, reason: "Binary file rejected." });
      continue;
    }
    let text: string;
    try {
      text = utf8StrictDecoder.decode(bytes);
    } catch {
      rejected.push({ path: normalized, reason: "Non-UTF-8 binary content rejected." });
      continue;
    }
    if (totalBytes + bytes.byteLength > MOORAGE_SKILL_MAX_BUNDLE_BYTES) {
      rejected.push({
        path: normalized,
        reason: `Exceeds ${formatBytes(MOORAGE_SKILL_MAX_BUNDLE_BYTES)} total bundle limit.`,
      });
      continue;
    }
    seen.add(folded);
    totalBytes += bytes.byteLength;
    files.push({
      path: normalized,
      text,
      executable: isLikelyExecutableScript(normalized, text),
      byteLength: bytes.byteLength,
    });
  }

  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const skillMd = files.find((item) => item.path === "SKILL.md");
  const frontmatter = skillMd ? parseSkillFrontmatter(skillMd.text) : {};
  return {
    suggestedName: sanitizeSuggestedName(frontmatter.name ?? rootName),
    suggestedDescription: frontmatter.description ?? "",
    files,
    rejected,
    totalBytes,
  };
}

export function ImportSkillDialog({
  open,
  scope,
  existingNames,
  onClose,
  onCreated,
}: {
  readonly open: boolean;
  readonly scope: WorkScope;
  readonly existingNames: ReadonlySet<string>;
  readonly onClose: () => void;
  readonly onCreated: (name: string) => void;
}) {
  const products = useProducts();
  const folderInputRef = useRef<HTMLInputElement>(null);
  const jsonInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [bundle, setBundle] = useState<PreparedImportBundle | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [scopeKey, setScopeKey] = useState<string | null>(null);
  const [initialMode, setInitialMode] = useState<MoorageSkillActivationMode>("listed");
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const selectedScopeKey = scopeKey ?? defaultScopeKey(scope);
  const trimmedName = name.trim();
  const trimmedDescription = description.trim();
  const nameError = validateSkillName(trimmedName, existingNames);
  const hasSkillMd = bundle?.files.some((file) => file.path === "SKILL.md") ?? false;
  const canImport =
    !saving &&
    bundle !== null &&
    hasSkillMd &&
    trimmedName !== "" &&
    nameError === null &&
    trimmedDescription !== "";

  const applyPrepared = (prepared: PreparedImportBundle) => {
    setBundle(prepared);
    if (prepared.suggestedName) setName(prepared.suggestedName);
    if (prepared.suggestedDescription) setDescription(prepared.suggestedDescription);
    setProblem(
      prepared.files.some((file) => file.path === "SKILL.md")
        ? null
        : "The selected folder does not contain a SKILL.md at its root.",
    );
  };

  const close = () => {
    setBundle(null);
    setName("");
    setDescription("");
    setScopeKey(null);
    setInitialMode("listed");
    setProblem(null);
    setDragging(false);
    onClose();
  };

  const handleFolderPick = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const candidates: Array<RawCandidateFile> = Array.from(fileList).map((file) => ({
      relativePath: file.webkitRelativePath || file.name,
      file,
    }));
    const prepared = await prepareImportedCandidates(candidates, []);
    applyPrepared(prepared);
  };

  const handleJsonPick = async (fileList: FileList | null) => {
    const file = fileList?.[0];
    if (!file) return;
    const prepared = await prepareImportedJson(file);
    if ("error" in prepared) {
      setProblem(prepared.error);
      return;
    }
    applyPrepared(prepared);
  };

  const handleDrop = async (dataTransfer: DataTransfer) => {
    setDragging(false);
    const files = Array.from(dataTransfer.files);
    if (files.length === 1 && files[0]?.name.endsWith(".json")) {
      const prepared = await prepareImportedJson(files[0]);
      if ("error" in prepared) {
        setProblem(prepared.error);
        return;
      }
      applyPrepared(prepared);
      return;
    }
    const { candidates, rejected } = await collectDroppedEntries(dataTransfer.items);
    if (candidates.length === 0 && rejected.length === 0) return;
    const prepared = await prepareImportedCandidates(candidates, rejected);
    applyPrepared(prepared);
  };

  const toggleExecutable = (path: string, next: boolean) => {
    if (!bundle) return;
    setBundle({
      ...bundle,
      files: bundle.files.map((file) =>
        file.path === path ? { ...file, executable: next } : file,
      ),
    });
  };

  const submit = async () => {
    if (!canImport || !bundle) return;
    setSaving(true);
    setProblem(null);
    const files: Array<MoorageSkillFile> = bundle.files.map((file) => ({
      path: file.path,
      text: file.path === "SKILL.md" ? syncFrontmatterName(file.text, trimmedName) : file.text,
      executable: file.executable,
    }));
    const sent = await createSkill({
      name: trimmedName,
      scope: parseScopeKey(selectedScopeKey),
      description: trimmedDescription,
      files,
      initialMode,
    });
    setSaving(false);
    if ("problem" in sent) {
      setProblem(formatSkillError(sent.error, sent.problem, products));
      return;
    }
    const createdName = sent.value.skill.name;
    close();
    onCreated(createdName);
  };

  const attachFolderInput = (node: HTMLInputElement | null) => {
    folderInputRef.current = node;
    if (node) {
      node.setAttribute("webkitdirectory", "");
      node.setAttribute("directory", "");
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import skill bundle</DialogTitle>
          <DialogDescription>
            Drop a skill folder (containing SKILL.md, references/, scripts/) or pick an exported
            JSON bundle.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <div
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={(event) => {
                const to = event.relatedTarget;
                if (!(to instanceof Node && event.currentTarget.contains(to))) setDragging(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                void handleDrop(event.dataTransfer);
              }}
              className={cn(
                "flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed px-4 py-6 text-center transition-colors",
                dragging ? "border-ring bg-accent/40" : "border-border bg-muted/20",
              )}
            >
              <UploadIcon aria-hidden className="size-5 text-muted-foreground" />
              <p className="text-sm font-medium">Drop a skill folder or .skill.json here</p>
              <p className="text-xs text-muted-foreground">
                Text files only (up to 64 files, 256 KB/file, 1 MB total). Symlinks and binaries are
                rejected.
              </p>
              <div className="mt-1 flex flex-wrap justify-center gap-2">
                <Button size="sm" variant="outline" onClick={() => folderInputRef.current?.click()}>
                  <FolderUpIcon />
                  Choose folder
                </Button>
                <Button size="sm" variant="outline" onClick={() => jsonInputRef.current?.click()}>
                  <FileJsonIcon />
                  Choose JSON
                </Button>
              </div>
              <input
                ref={attachFolderInput}
                type="file"
                multiple
                hidden
                onChange={(event) => {
                  void handleFolderPick(event.target.files);
                  event.target.value = "";
                }}
              />
              <input
                ref={jsonInputRef}
                type="file"
                accept=".json,application/json"
                hidden
                onChange={(event) => {
                  void handleJsonPick(event.target.files);
                  event.target.value = "";
                }}
              />
            </div>

            {bundle !== null ? (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Skill name" hint={nameError ?? undefined}>
                    {(id) => (
                      <Input
                        id={id}
                        font="mono"
                        aria-invalid={nameError !== null}
                        maxLength={MOORAGE_SKILL_NAME_MAX_LENGTH}
                        value={name}
                        placeholder="my-skill"
                        onChange={(event) => setName(event.target.value.toLowerCase())}
                      />
                    )}
                  </Field>
                  <ScopeSelectField
                    value={selectedScopeKey}
                    products={products}
                    onChange={setScopeKey}
                  />
                </div>
                <Field label="Description">
                  {(id) => (
                    <Input
                      id={id}
                      maxLength={MOORAGE_SKILL_DESCRIPTION_MAX_LENGTH}
                      value={description}
                      placeholder="What this skill teaches agents to do"
                      onChange={(event) => setDescription(event.target.value)}
                    />
                  )}
                </Field>
                <Field label="Initial activation">
                  <Select
                    value={initialMode}
                    onValueChange={(next) => (next === null ? undefined : setInitialMode(next))}
                  >
                    <SelectTrigger size="sm" aria-label="Initial activation">
                      <SelectValue>
                        {ACTIVATION_OPTIONS.find((opt) => opt.value === initialMode)?.label}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {ACTIVATION_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>

                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>
                      {bundle.files.length} accepted {bundle.files.length === 1 ? "file" : "files"}{" "}
                      · {formatBytes(bundle.totalBytes)}
                    </span>
                    <Button size="xs" variant="ghost" onClick={() => setBundle(null)}>
                      <XIcon />
                      Clear
                    </Button>
                  </div>
                  <div className="max-h-44 overflow-y-auto rounded-lg border divide-y">
                    {bundle.files.map((file) => (
                      <div
                        key={file.path}
                        className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs"
                      >
                        <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
                        <span className="shrink-0 tabular-nums text-muted-foreground">
                          {formatBytes(file.byteLength)}
                        </span>
                        {file.path.startsWith("scripts/") ? (
                          <label className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                            <span>+x</span>
                            <Switch
                              size="sm"
                              checked={file.executable}
                              onCheckedChange={(checked) => toggleExecutable(file.path, checked)}
                            />
                          </label>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>

                {bundle.rejected.length > 0 ? (
                  <div className="rounded-lg border border-warning/30 bg-warning-surface p-3 text-xs">
                    <p className="font-medium text-warning-foreground">
                      {bundle.rejected.length} {bundle.rejected.length === 1 ? "entry" : "entries"}{" "}
                      skipped:
                    </p>
                    <ul className="mt-1.5 flex flex-col gap-1 text-muted-foreground">
                      {bundle.rejected.slice(0, 8).map((entry) => (
                        <li key={`${entry.path}:${entry.reason}`} className="truncate">
                          <span className="font-mono text-foreground">{entry.path}</span>:{" "}
                          {entry.reason}
                        </li>
                      ))}
                      {bundle.rejected.length > 8 ? (
                        <li>…and {bundle.rejected.length - 8} more</li>
                      ) : null}
                    </ul>
                  </div>
                ) : null}
              </>
            ) : null}

            {problem ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {problem}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={close}>
            Cancel
          </Button>
          <Button size="sm" disabled={!canImport} onClick={() => void submit()}>
            {saving ? "Importing…" : "Import skill"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function NewProposalReviewDialog({
  proposal,
  onClose,
  onApproved,
}: {
  readonly proposal: MoorageSkillProposal | null;
  readonly onClose: () => void;
  readonly onApproved: (skillName: string) => void;
}) {
  const products = useProducts();
  const mayChange = useMayChangeSkills();
  const mayApprove = useMayApproveProposals();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  if (proposal === null) return null;

  const close = () => {
    setNote("");
    setProblem(null);
    onClose();
  };

  const approve = async () => {
    setBusy("approve");
    setProblem(null);
    const trimmed = note.trim();
    const sent = await approveSkillProposal({
      proposalId: proposal.id,
      ...(trimmed ? { note: trimmed } : {}),
    });
    setBusy(null);
    if ("problem" in sent) {
      setProblem(formatSkillError(sent.error, sent.problem, products));
      return;
    }
    const skillName = sent.value.detail.skill.name;
    toastManager.add({ type: "success", title: `Approved new skill $${skillName}` });
    close();
    onApproved(skillName);
  };

  const reject = async () => {
    setBusy("reject");
    setProblem(null);
    const trimmed = note.trim();
    const sent = await rejectSkillProposal({
      proposalId: proposal.id,
      ...(trimmed ? { note: trimmed } : {}),
    });
    setBusy(null);
    if ("problem" in sent) {
      setProblem(formatSkillError(sent.error, sent.problem, products));
      return;
    }
    toastManager.add({ type: "info", title: `Rejected proposal for $${proposal.skillName}` });
    close();
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : close())}>
      <DialogPopup className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>
            Proposed new skill <span className="font-mono">${proposal.skillName}</span>
          </DialogTitle>
          <DialogDescription>
            Proposed by {formatSkillActor(proposal.actor)} ·{" "}
            {formatSkillScope(proposal.scope, products)}
            {proposal.note ? ` · ${proposal.note}` : ""}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {proposal.hasScripts ? (
              <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-warning-foreground">
                <TerminalIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
                <span>
                  This proposal adds files under <code className="font-mono">scripts/</code>. Review
                  every script carefully before approving.
                </span>
              </div>
            ) : null}
            {proposal.touchesAllowedTools ? (
              <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-warning-foreground">
                <ShieldAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
                <span>
                  Frontmatter declares <code className="font-mono">allowed-tools</code>, which
                  grants tool permissions in Claude Code.
                </span>
              </div>
            ) : null}
            {proposal.notices.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {proposal.notices.map((notice) => (
                  <Badge
                    key={`${notice.code}:${notice.path}`}
                    size="sm"
                    variant={notice.severity === "warning" ? "warning" : "info"}
                  >
                    <AlertTriangleIcon />
                    {notice.message}
                  </Badge>
                ))}
              </div>
            ) : null}

            <SkillBundleDiffView oldFiles={[]} newFiles={proposal.files} />

            {mayChange ? (
              <Field label="Review note (optional)">
                {(id) => (
                  <Input
                    id={id}
                    value={note}
                    placeholder="Reason for approving or rejecting"
                    onChange={(event) => setNote(event.target.value)}
                  />
                )}
              </Field>
            ) : null}

            {problem ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {problem}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={close}>
            Close
          </Button>
          {mayChange ? (
            <Button
              variant="destructive-outline"
              size="sm"
              disabled={busy !== null}
              onClick={() => void reject()}
            >
              {busy === "reject" ? "Rejecting…" : "Reject"}
            </Button>
          ) : null}
          {mayChange ? (
            <Button
              size="sm"
              disabled={busy !== null || !mayApprove}
              title={
                mayApprove
                  ? undefined
                  : "Requires settings-write permission to approve skill proposals."
              }
              onClick={() => void approve()}
            >
              {busy === "approve" ? "Approving…" : "Approve & create"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
