import { CircleCheckIcon } from 'lucide-react';
import { type SyntheticEvent, useEffect, useId, useRef, useState } from 'react';
import {
  activateSkillVersion,
  getSkills,
  getSkillVersion,
  importSkill,
  resolveSkills,
  setSkillCategories,
  type SkillCategory,
  type SkillsView,
  type SkillVersionDetail,
  type SkillVersionSummary,
  type SkillView,
  updateSkill,
} from '@/api/admin';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useFocusInvalid } from '@/lib/focus-invalid';
import { formatCount, formatDateTime, MISSING } from '@/lib/format';
import { cn } from '@/lib/utils';
import { DataTable, FieldNote, NUM, PageHeader, PickField, ResourceView, Section, Tag, TD, TH, useAdminFailure, useRefreshable } from './parts';
import { CheckGroup, type Message, Outcome, TextField } from './RoutingScreen';

export const MAX_SKILL_NOTE_CHARS = 200;
const MAX_CATEGORIES = 20;
const MAX_KEYWORDS = 40;
const MAX_KEYWORD_CHARS = 40;
const CATEGORY_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

type ImportLimits = SkillsView['limits'];

/** "512 bytes", "12.5 KiB", "1.0 MiB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} byte${bytes === 1 ? '' : 's'}`;
  if (bytes < 1_048_576) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1_048_576).toFixed(1)} MiB`;
}

const TEST_FOLDERS: ReadonlyArray<string> = ['test', 'tests', '__tests__', 'fixtures'];

/**
 * Why a file of a chosen folder is not part of the skill, or undefined when it is. The same
 * rule as the host's import command (`importExclusion` in the API), so a folder gives the same
 * version whichever way it is imported.
 */
export function leftOutOfImport(path: string): string | undefined {
  const segments = path.split('/');
  const folders = segments.slice(0, -1);
  const name = (segments[segments.length - 1] ?? '').toLowerCase();
  if (segments.some((segment) => segment.startsWith('.'))) return 'hidden file or folder';
  if (folders.includes('__pycache__')) return 'inside __pycache__';
  if (name.endsWith('.pyc') || name.endsWith('.pyo')) return 'compiled Python file';
  if (folders.some((folder) => TEST_FOLDERS.includes(folder.toLowerCase()))) return 'tests and fixtures';
  return undefined;
}

export interface ImportPlan {
  /** Index of SKILL.md in the selection. Null when the selection cannot be imported. */
  skillMd: number | null;
  files: Array<{ index: number; path: string }>;
  skipped: Array<{ path: string; reason: string }>;
  error: string | null;
}

/**
 * Decides what a selection of files becomes: which one is SKILL.md, the path of every
 * supporting file relative to it, and what is left out and why. A file from a folder pick
 * carries the folder's name first, which is dropped. The API checks everything again.
 */
export function planImport(files: ReadonlyArray<{ name: string; relativePath: string; size: number }>, limits: ImportLimits, onlySkillMd: boolean): ImportPlan {
  const entries = files.map((file, index) => {
    const whole = (file.relativePath === '' ? file.name : file.relativePath).replace(/\\/g, '/');
    const cut = whole.indexOf('/');
    return { index, size: file.size, path: file.relativePath !== '' && cut !== -1 ? whole.slice(cut + 1) : whole };
  });
  const failed = (error: string): ImportPlan => ({ skillMd: null, files: [], skipped: [], error });

  const main = entries.filter((entry) => entry.path.toLowerCase() === 'skill.md');
  const [skillMd] = main;
  if (skillMd === undefined) return failed('There is no SKILL.md at the top of the selection. Choose the SKILL.md itself, or the folder that contains it.');
  if (main.length > 1) return failed('The selection has more than one SKILL.md at the top. Choose one skill at a time.');
  if (skillMd.size > limits.maxFileBytes) return failed(`SKILL.md is larger than ${formatBytes(limits.maxFileBytes)}.`);

  const extensions = limits.extensions.map((extension) => extension.toLowerCase());
  const kept: ImportPlan['files'] = [];
  const skipped: ImportPlan['skipped'] = [];
  let bytes = skillMd.size;
  for (const entry of onlySkillMd ? [] : entries) {
    if (entry.index === skillMd.index) continue;
    const segments = entry.path.split('/');
    const name = segments[segments.length - 1] ?? '';
    const dot = name.lastIndexOf('.');
    const reason =
      leftOutOfImport(entry.path) ??
      (dot <= 0 || !extensions.includes(name.slice(dot).toLowerCase())
        ? 'file type not allowed'
        : entry.size > limits.maxFileBytes
          ? `larger than ${formatBytes(limits.maxFileBytes)}`
          : undefined);
    if (reason !== undefined) {
      skipped.push({ path: entry.path, reason });
      continue;
    }
    kept.push({ index: entry.index, path: entry.path });
    bytes += entry.size;
  }
  if (kept.length > limits.maxFiles) return { ...failed(`A skill may have at most ${limits.maxFiles} supporting files. This selection has ${kept.length}.`), skipped };
  if (bytes > limits.maxBytes) return { ...failed(`The selection is ${formatBytes(bytes)}. A skill may be at most ${formatBytes(limits.maxBytes)} in total.`), skipped };
  return { skillMd: skillMd.index, files: kept, skipped, error: null };
}

/** Whether agents are given the skill, in words. */
export function skillStatus(skill: Pick<SkillView, 'enabled' | 'activeVersion'>): string {
  if (skill.activeVersion === null) return 'No version in use';
  return skill.enabled ? `In use, version ${skill.activeVersion}` : 'Off';
}

/** Why a turn would be given a skill, in words. An unknown reason is shown as it is. */
export function reasonText(reason: string, categories: ReadonlyArray<Pick<SkillCategory, 'id' | 'label'>>): string {
  if (reason === 'always') return 'given on every turn';
  if (reason === 'earlier_turn') return 'given earlier in the chat';
  if (reason.startsWith('category:')) {
    const id = reason.slice('category:'.length);
    return `matched category ${categories.find((category) => category.id === id)?.label ?? id}`;
  }
  return reason;
}

/** Keywords as typed, separated by commas or line breaks: trimmed, lowercase, each once. */
export function parseKeywords(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[,\n]/)
        .map((keyword) => keyword.trim().replace(/\s+/g, ' ').toLowerCase())
        .filter((keyword) => keyword !== ''),
    ),
  ];
}

export interface CategoryRow {
  id: string;
  label: string;
  keywords: string;
}

/** Reads the category rows, with what is wrong per row (by position) when they cannot be saved. */
export function readCategories(rows: ReadonlyArray<CategoryRow>): { categories: SkillCategory[]; problems: Record<number, string> } {
  const problems: Record<number, string> = {};
  const categories = rows.map((row, index) => {
    const id = row.id.trim();
    const label = row.label.trim();
    const keywords = parseKeywords(row.keywords);
    if (id.length > 40 || !CATEGORY_ID.test(id)) problems[index] = 'The id needs lowercase letters, digits and single hyphens, at most 40 characters.';
    else if (rows.findIndex((other) => other.id.trim() === id) !== index) problems[index] = 'Another category already has this id.';
    else if (label === '' || label.length > 80) problems[index] = 'Enter a label of 1 to 80 characters.';
    else if (keywords.length > MAX_KEYWORDS) problems[index] = `At most ${MAX_KEYWORDS} keywords.`;
    else if (keywords.some((keyword) => keyword.length > MAX_KEYWORD_CHARS)) problems[index] = `A keyword may have at most ${MAX_KEYWORD_CHARS} characters.`;
    return { id, label, keywords };
  });
  return { categories, problems };
}

/** The approved skills: importing versions, choosing which one agents get, and the rules that give them to turns. */
export function SkillsScreen() {
  const skills = useRefreshable<SkillsView>((signal) => getSkills(signal), []);
  const { set } = skills;

  return (
    <>
      <PageHeader
        description="A skill is a SKILL.md with supporting text files that an administrator approves. A version is never edited. Before a turn starts, the agent's adapter places the version in use of each matching skill inside the chat's sandbox. Users do not choose skills: the rules below decide which skills a turn gets from the words of the message, without asking a model. Nothing from a skill is ever run on the server."
        title="Skills"
      />
      <ResourceView name="The skills" resource={skills}>
        {(view) => (
          <>
            <ImportSection limits={view.limits} onImported={skills.refresh} />
            <SkillsSection
              onChanged={(changed) => {
                set({ ...view, skills: view.skills.map((skill) => (skill.name === changed.name ? changed : skill)) });
              }}
              view={view}
            />
            <CategoriesSection
              onChanged={(categories) => {
                set({ ...view, categories });
              }}
              view={view}
            />
            <TrySection view={view} />
          </>
        )}
      </ResourceView>
    </>
  );
}

function ImportSection({ limits, onImported }: { limits: ImportLimits; onImported: () => void }) {
  const describe = useAdminFailure();
  const filesId = useId();
  const folderId = useId();
  const onlyId = useId();
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<File[]>([]);
  const [onlySkillMd, setOnlySkillMd] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);

  // React has no property for choosing a folder; the attribute is what browsers read.
  useEffect(() => {
    folderInput.current?.setAttribute('webkitdirectory', '');
  }, []);

  const plan = picked.length === 0 ? null : planImport(picked.map((file) => ({ name: file.name, relativePath: file.webkitRelativePath, size: file.size })), limits, onlySkillMd);
  const total = plan === null || plan.skillMd === null ? 0 : [plan.skillMd, ...plan.files.map((file) => file.index)].reduce((sum, index) => sum + (picked[index]?.size ?? 0), 0);

  /** Each choice replaces the one before, whichever of the two fields it was made in. */
  const choose = (list: FileList | null, other: HTMLInputElement | null): void => {
    setPicked(list === null ? [] : [...list]);
    setMessage(null);
    if (other !== null) other.value = '';
  };

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (busy || plan === null || plan.skillMd === null) return;
    const main = picked[plan.skillMd];
    if (main === undefined) return;
    const others = plan.files.flatMap(({ index, path }) => {
      const file = picked[index];
      return file === undefined ? [] : [{ file, path }];
    });
    setBusy(true);
    setMessage(null);
    Promise.all([main.text(), ...others.map(({ file }) => file.text())])
      .then(([skillMd, ...contents]) =>
        importSkill({ skillMd, files: others.map(({ path }, index) => ({ path, content: contents[index] ?? '' })), note: note.trim() }),
      )
      .then(
        ({ skill, version }) => {
          setMessage({ text: `${skill.name} version ${version} was stored. It is not in use until you activate it.`, error: false });
          setPicked([]);
          setNote('');
          if (filesInput.current !== null) filesInput.current.value = '';
          if (folderInput.current !== null) folderInput.current.value = '';
          onImported();
        },
        (failure: unknown) => {
          setMessage({ text: `Nothing was stored. ${describe(failure)}`, error: true });
        },
      )
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <Section
      description="A SKILL.md whose name is new makes a new skill; a name that exists adds a version to that skill. Importing changes nothing for agents: a new version waits until you choose it below, and a new skill is off until you enable it."
      title="Import a skill or a new version"
    >
      <form className="grid gap-4" noValidate onSubmit={submit}>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="grid min-w-0 content-start gap-1.5">
            <label className="font-semibold text-sm" htmlFor={filesId}>
              SKILL.md and supporting files
            </label>
            <Input
              accept={limits.extensions.join(',')}
              aria-describedby={`${filesId}-hint`}
              className="bg-paper"
              disabled={busy}
              id={filesId}
              multiple
              onChange={(event) => {
                choose(event.target.files, folderInput.current);
              }}
              ref={filesInput}
              type="file"
            />
            <FieldNote id={`${filesId}-hint`}>
              Text files only: {limits.extensions.join(', ')}. At most {limits.maxFiles} supporting files, {formatBytes(limits.maxFileBytes)} each and{' '}
              {formatBytes(limits.maxBytes)} in total.
            </FieldNote>
          </div>
          <div className="grid min-w-0 content-start gap-1.5">
            <label className="font-semibold text-sm" htmlFor={folderId}>
              Or choose a folder
            </label>
            <Input
              aria-describedby={`${folderId}-hint`}
              className="bg-paper"
              disabled={busy}
              id={folderId}
              multiple
              onChange={(event) => {
                choose(event.target.files, filesInput.current);
              }}
              ref={folderInput}
              type="file"
            />
            <FieldNote id={`${folderId}-hint`}>The folder that has SKILL.md directly inside it. Subfolders keep their paths. Hidden files, Python caches, and test folders with their fixtures are left out and listed below. A new choice replaces the one before.</FieldNote>
          </div>
        </div>
        <label className="inline-flex items-center gap-2 text-foreground text-sm" htmlFor={onlyId}>
          <input
            checked={onlySkillMd}
            className="size-4 shrink-0 accent-primary"
            disabled={busy}
            id={onlyId}
            onChange={(event) => {
              setOnlySkillMd(event.target.checked);
            }}
            type="checkbox"
          />
          Only SKILL.md, without supporting files
        </label>

        {plan !== null && (
          <div className="min-w-0 rounded-lg border p-3 text-sm" data-slot="import-summary">
            <h3 className="font-semibold text-heading text-sm">What will be sent</h3>
            {plan.error === null ? (
              <p className="mt-1 text-foreground">
                SKILL.md and {formatCount(plan.files.length)} supporting file{plan.files.length === 1 ? '' : 's'}, {formatBytes(total)} in total.
              </p>
            ) : (
              <p className="mt-1 text-destructive" role="alert">
                {plan.error}
              </p>
            )}
            {plan.skipped.length > 0 && (
              <>
                <p className="mt-2 text-muted-foreground">
                  Left out ({formatCount(plan.skipped.length)}):
                </p>
                <div aria-label="Files left out" className="mt-1 max-h-40 overflow-auto" role="group" tabIndex={0}>
                  <ul className="grid gap-0.5 text-muted-foreground text-xs">
                    {plan.skipped.map((entry) => (
                      <li className="break-all" key={entry.path}>
                        <span className="font-mono">{entry.path}</span>: {entry.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              </>
            )}
          </div>
        )}

        <TextField
          className="md:max-w-xl"
          disabled={busy}
          hint={`Optional. What changed and why, in up to ${MAX_SKILL_NOTE_CHARS} characters.`}
          label="Note for this version"
          maxLength={MAX_SKILL_NOTE_CHARS}
          onChange={setNote}
          value={note}
        />
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={busy || plan === null || plan.skillMd === null} type="submit">
            {busy ? 'Importing...' : 'Import'}
          </Button>
          {plan === null && <p className="text-muted-foreground text-sm">Choose files or a folder first.</p>}
          <Outcome message={message} />
        </div>
      </form>
    </Section>
  );
}

function SkillsSection({ view, onChanged }: { view: SkillsView; onChanged: (skill: SkillView) => void }) {
  return (
    <Section
      description="Each skill, the rules that give it to a turn, and its versions. Agents get the version in use. Use this version is also how you go back: choosing an older version puts it in use again, and nothing is deleted."
      title="Skills"
    >
      {view.skills.length === 0 ? (
        <p className="text-muted-foreground text-sm">No skill has been imported yet.</p>
      ) : (
        <ul className="grid gap-4">
          {view.skills.map((skill) => (
            <li className="min-w-0 rounded-lg border p-3 sm:p-4" key={skill.name}>
              <SkillCard onChanged={onChanged} skill={skill} view={view} />
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

type SkillAction = { kind: 'enable' } | { kind: 'disable' } | { kind: 'activate'; version: number };

function SkillCard({ skill, view, onChanged }: { skill: SkillView; view: SkillsView; onChanged: (skill: SkillView) => void }) {
  const describe = useAdminFailure();
  const alwaysId = useId();
  const [agents, setAgents] = useState(skill.agents);
  const [alwaysOn, setAlwaysOn] = useState(skill.alwaysOn);
  const [categories, setCategories] = useState(skill.categories);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [action, setAction] = useState<SkillAction | null>(null);
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);

  const versions = [...skill.versions].sort((left, right) => right.version - left.version);
  // A category that was removed elsewhere stays listed, so it can be unticked.
  const categoryOptions = [
    ...view.categories.map((category) => ({ value: category.id, label: category.label })),
    ...categories.filter((id) => !view.categories.some((category) => category.id === id)).map((id) => ({ value: id, label: id })),
  ];

  const saveRules = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setMessage(null);
    updateSkill(skill.name, { agents, alwaysOn, categories })
      .then(
        (next) => {
          onChanged(next);
          setAgents(next.agents);
          setAlwaysOn(next.alwaysOn);
          setCategories(next.categories);
          setMessage({ text: `The rules of ${skill.name} were saved. They apply to turns that start from now on.`, error: false });
        },
        (failure: unknown) => {
          setMessage({ text: `Nothing was saved. ${describe(failure)}`, error: true });
        },
      )
      .finally(() => {
        setSaving(false);
      });
  };

  const run = (): void => {
    if (action === null || pending) return;
    setPending(true);
    setActionError(null);
    const work = action.kind === 'activate' ? activateSkillVersion(skill.name, action.version) : updateSkill(skill.name, { enabled: action.kind === 'enable' });
    const done = action.kind === 'activate' ? `Version ${action.version} of ${skill.name} is now the one in use.` : `${skill.name} was ${action.kind === 'enable' ? 'enabled' : 'disabled'}.`;
    work
      .then(
        (next) => {
          onChanged(next);
          setMessage({ text: done, error: false });
          setAction(null);
        },
        (failure: unknown) => {
          setActionError(describe(failure));
        },
      )
      .finally(() => {
        setPending(false);
      });
  };
  const ask = (next: SkillAction): void => {
    setActionError(null);
    setAction(next);
  };

  const confirmation =
    action === null
      ? null
      : action.kind === 'enable'
        ? {
            title: `Enable ${skill.name}?`,
            text: `New turns of matching chats will be given ${skill.name} version ${skill.activeVersion ?? ''}; running turns are not changed.`,
            confirm: 'Enable skill',
            busy: 'Enabling...',
          }
        : action.kind === 'disable'
          ? {
              title: `Disable ${skill.name}?`,
              text: `New turns of matching chats will no longer be given ${skill.name}; running turns are not changed. Its versions and rules are kept.`,
              confirm: 'Disable skill',
              busy: 'Disabling...',
            }
          : {
              title: `Use version ${action.version} of ${skill.name}?`,
              text: skill.enabled
                ? `New turns of matching chats will be given version ${action.version} of ${skill.name}; running turns are not changed. The other versions are kept, and you can go back to any of them the same way.`
                : `Version ${action.version} becomes the one ${skill.name} gives. The skill is off, so no turn is given it until you enable it.`,
              confirm: 'Use this version',
              busy: 'Changing...',
            };

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3 className="min-w-0 break-all font-bold text-heading text-sm">{skill.name}</h3>
        <Tag className={skill.enabled ? 'border-primary' : 'text-muted-foreground'}>
          {skill.enabled && <CircleCheckIcon aria-hidden className="size-3.5" />}
          {skillStatus(skill)}
        </Tag>
        <Button
          className="ml-auto"
          disabled={!skill.enabled && skill.activeVersion === null}
          onClick={() => {
            ask(skill.enabled ? { kind: 'disable' } : { kind: 'enable' });
          }}
          size="sm"
          variant="outline"
        >
          {skill.enabled ? 'Disable' : 'Enable'}
          <span className="sr-only"> {skill.name}</span>
        </Button>
      </div>
      {!skill.enabled && skill.activeVersion === null && <p className="mt-1 text-muted-foreground text-xs">Choose a version with Use this version before enabling the skill.</p>}

      <form className="mt-3 grid gap-4" noValidate onSubmit={saveRules}>
        <div className="grid gap-4 md:grid-cols-2">
          <CheckGroup disabled={saving} legend="Compatible agents" onChange={setAgents} options={view.agents.map((agent) => ({ value: agent.id, label: agent.label }))} selected={agents} />
          <CheckGroup
            disabled={saving}
            empty="No category yet. Add one under Task categories."
            legend="Task categories"
            onChange={setCategories}
            options={categoryOptions}
            selected={categories}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Switch checked={alwaysOn} disabled={saving} id={alwaysId} onCheckedChange={setAlwaysOn} />
          <label className="font-semibold text-sm" htmlFor={alwaysId}>
            Give on every turn
          </label>
          <span className="text-muted-foreground text-xs">{alwaysOn ? 'On: every turn of a compatible agent gets it.' : 'Off: only turns whose message matches a ticked category get it.'}</span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={saving} type="submit" variant="outline">
            {saving ? 'Saving...' : 'Save rules'}
            <span className="sr-only"> of {skill.name}</span>
          </Button>
          <Outcome message={message} />
        </div>
      </form>

      <h4 className="mt-4 mb-2 font-semibold text-sm">Versions, newest first</h4>
      <DataTable label={`Versions of ${skill.name}`}>
        <thead>
          <tr>
            <th className={TH} scope="col">
              Version
            </th>
            <th className={TH} scope="col">
              Description
            </th>
            <th className={cn(TH, NUM)} scope="col">
              Size
            </th>
            <th className={cn(TH, NUM)} scope="col">
              Files
            </th>
            <th className={TH} scope="col">
              Note
            </th>
            <th className={TH} scope="col">
              Imported
            </th>
            <th className={TH} scope="col">
              Content hash
            </th>
            <th className={TH} scope="col">
              Actions
            </th>
          </tr>
        </thead>
        <tbody>
          {versions.map((version) => (
            <VersionRow
              active={version.version === skill.activeVersion}
              key={version.version}
              onUse={() => {
                ask({ kind: 'activate', version: version.version });
              }}
              onView={() => {
                setViewing(version.version);
              }}
              skill={skill}
              version={version}
            />
          ))}
        </tbody>
      </DataTable>

      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !pending) setAction(null);
        }}
        open={action !== null}
      >
        <AlertDialogContent>
          {confirmation !== null && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>{confirmation.title}</AlertDialogTitle>
                <AlertDialogDescription>{confirmation.text}</AlertDialogDescription>
              </AlertDialogHeader>
              {actionError !== null && (
                <p className="text-destructive text-sm" role="alert">
                  {actionError}
                </p>
              )}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
                <Button disabled={pending} onClick={run}>
                  {pending ? confirmation.busy : confirmation.confirm}
                </Button>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
      <VersionDialog
        name={skill.name}
        onClose={() => {
          setViewing(null);
        }}
        version={viewing}
      />
    </>
  );
}

interface VersionRowProps {
  skill: SkillView;
  version: SkillVersionSummary;
  active: boolean;
  onUse: () => void;
  onView: () => void;
}

function VersionRow({ skill, version, active, onUse, onView }: VersionRowProps) {
  return (
    <tr>
      <th className={cn(TD, 'font-semibold text-heading')} scope="row">
        {version.version}
        {active && (
          <Tag className={cn('mt-1 flex w-fit', skill.enabled ? 'border-primary' : 'text-muted-foreground')}>
            {skill.enabled && <CircleCheckIcon aria-hidden className="size-3.5" />}
            {skill.enabled ? 'In use' : 'Chosen'}
          </Tag>
        )}
      </th>
      <td className={cn(TD, 'max-w-40 truncate')} title={version.description}>
        {version.description}
      </td>
      <td className={cn(TD, NUM)}>{formatBytes(version.bytes)}</td>
      <td className={cn(TD, NUM)}>{formatCount(version.fileCount)}</td>
      <td className={cn(TD, 'max-w-32 truncate')} title={version.note === '' ? undefined : version.note}>
        {version.note === '' ? MISSING : version.note}
      </td>
      <td className={TD}>
        {formatDateTime(version.createdAt)}
        <span className="block max-w-40 truncate text-muted-foreground text-xs" title={version.createdBy ?? undefined}>
          by {version.createdBy ?? 'an account that no longer exists'}
        </span>
      </td>
      <td className={cn(TD, 'font-mono text-xs')} title={version.contentHash}>
        {version.contentHash.slice(0, 12)}
      </td>
      <td className={TD}>
        <span className="inline-flex items-center gap-2">
          <Button disabled={active} onClick={onUse} size="sm" variant="outline">
            Use this version
            <span className="sr-only">
              : version {version.version} of {skill.name}
            </span>
          </Button>
          <Button onClick={onView} size="sm" variant="ghost">
            View
            <span className="sr-only">
              {' '}
              version {version.version} of {skill.name}
            </span>
          </Button>
        </span>
      </td>
    </tr>
  );
}

function VersionDialog({ name, version, onClose }: { name: string; version: number | null; onClose: () => void }) {
  const describe = useAdminFailure();
  const [detail, setDetail] = useState<SkillVersionDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDetail(null);
    setError(null);
    if (version === null) return undefined;
    const controller = new AbortController();
    getSkillVersion(name, version, controller.signal).then(
      (loaded) => {
        if (!controller.signal.aborted) setDetail(loaded);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(describe(failure));
      },
    );
    return () => {
      controller.abort();
    };
  }, [name, version, describe]);

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      open={version !== null}
    >
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-3xl" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            {name}, version {version}
          </DialogTitle>
          <DialogDescription>{detail === null ? 'The instructions an agent is given, and the files placed beside them. Read only.' : detail.description}</DialogDescription>
        </DialogHeader>
        {error !== null && (
          <p className="text-destructive text-sm" role="alert">
            {error}
          </p>
        )}
        {detail === null && error === null && (
          <p className="text-muted-foreground text-sm" role="status">
            Loading the version...
          </p>
        )}
        {detail !== null && (
          <div className="grid min-w-0 gap-3">
            <p className="break-all text-muted-foreground text-xs">
              Imported {formatDateTime(detail.createdAt)}. {formatBytes(detail.bytes)}. Content hash <span className="font-mono">{detail.contentHash}</span>
            </p>
            <h3 className="font-semibold text-heading text-sm">SKILL.md</h3>
            <pre
              aria-label={`SKILL.md of ${name}, version ${detail.version}`}
              className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-paper p-2 font-mono text-foreground text-xs"
              role="group"
              tabIndex={0}
            >
              {detail.content}
            </pre>
            <h3 className="font-semibold text-heading text-sm">Supporting files ({formatCount(detail.files.length)})</h3>
            {detail.files.length === 0 ? (
              <p className="text-muted-foreground text-sm">This version has no supporting files.</p>
            ) : (
              <DataTable label={`Files of ${name}, version ${detail.version}`}>
                <thead>
                  <tr>
                    <th className={TH} scope="col">
                      Path
                    </th>
                    <th className={cn(TH, NUM)} scope="col">
                      Size
                    </th>
                    <th className={TH} scope="col">
                      SHA-256
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {detail.files.map((file) => (
                    <tr key={file.path}>
                      <th className="border-b px-3 py-2 text-left align-top font-mono font-normal text-foreground text-xs break-all" scope="row">
                        {file.path}
                      </th>
                      <td className={cn(TD, NUM)}>{formatBytes(file.bytes)}</td>
                      <td className={cn(TD, 'font-mono text-xs')} title={file.sha256}>
                        {file.sha256.slice(0, 12)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            )}
          </div>
        )}
        <DialogFooter showCloseButton />
      </DialogContent>
    </Dialog>
  );
}

type KeyedRow = CategoryRow & { key: number; stored: boolean };

function CategoriesSection({ view, onChanged }: { view: SkillsView; onChanged: (categories: SkillCategory[]) => void }) {
  const describe = useAdminFailure();
  const nextKey = useRef(0);
  const toRows = (categories: ReadonlyArray<SkillCategory>): KeyedRow[] =>
    categories.map((category) => {
      nextKey.current += 1;
      return { key: nextKey.current, stored: true, id: category.id, label: category.label, keywords: category.keywords.join(', ') };
    });
  const [rows, setRows] = useState<KeyedRow[]>(() => toRows(view.categories));
  const [problems, setProblems] = useState<Record<number, string>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const { formRef, focusInvalid } = useFocusInvalid();

  const change = (key: number, patch: Partial<CategoryRow>): void => {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
    setProblems({});
  };

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (saving) return;
    setMessage(null);
    const read = readCategories(rows);
    setProblems(read.problems);
    if (Object.keys(read.problems).length > 0) {
      setMessage({ text: 'Nothing was saved. Check the marked categories.', error: true });
      focusInvalid();
      return;
    }
    setSaving(true);
    setSkillCategories(read.categories)
      .then(
        (next) => {
          onChanged(next);
          setRows(toRows(next));
          setMessage({ text: 'The categories were saved. They apply to turns that start from now on.', error: false });
        },
        (failure: unknown) => {
          setMessage({ text: `Nothing was saved. ${describe(failure)}`, error: true });
        },
      )
      .finally(() => {
        setSaving(false);
      });
  };

  return (
    <Section
      description="A category applies to a message when one of its keywords appears in it as a whole word. Upper and lower case are the same. A skill that has the category ticked is then given to the turn. A category that a skill still uses cannot be removed."
      title="Task categories"
    >
      <form className="grid gap-3" noValidate onSubmit={submit} ref={formRef}>
        {rows.length === 0 && <p className="text-muted-foreground text-sm">No category yet.</p>}
        {rows.map((row, index) => (
          <CategoryFields
            disabled={saving}
            key={row.key}
            onChange={(patch) => {
              change(row.key, patch);
            }}
            onRemove={() => {
              setRows((current) => current.filter((candidate) => candidate.key !== row.key));
              setProblems({});
            }}
            problem={problems[index]}
            row={row}
          />
        ))}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            disabled={saving || rows.length >= MAX_CATEGORIES}
            onClick={() => {
              nextKey.current += 1;
              const key = nextKey.current;
              setRows((current) => [...current, { key, stored: false, id: '', label: '', keywords: '' }]);
            }}
            type="button"
            variant="outline"
          >
            Add a category
          </Button>
          <Button disabled={saving} type="submit">
            {saving ? 'Saving...' : 'Save categories'}
          </Button>
          <Outcome message={message} />
        </div>
      </form>
    </Section>
  );
}

interface CategoryFieldsProps {
  row: KeyedRow;
  problem: string | undefined;
  disabled: boolean;
  onChange: (patch: Partial<CategoryRow>) => void;
  onRemove: () => void;
}

function CategoryFields({ row, problem, disabled, onChange, onRemove }: CategoryFieldsProps) {
  const id = useId();
  const name = row.label.trim() === '' ? 'New category' : row.label.trim();
  return (
    <fieldset
      aria-describedby={problem === undefined ? undefined : `${id}-problem`}
      className="min-w-0 rounded-lg border p-3"
      data-invalid={problem === undefined ? undefined : 'true'}
      disabled={disabled}
    >
      <legend className="px-1 font-semibold text-heading text-sm">{name}</legend>
      <div className="grid gap-3 md:grid-cols-[minmax(0,12rem)_minmax(0,14rem)_minmax(0,1fr)_auto] md:items-start">
        <TextField
          disabled={row.stored}
          hint={row.stored ? 'Cannot be changed.' : 'Lowercase letters, digits and hyphens, such as ui-design.'}
          label="Id"
          maxLength={40}
          onChange={(value) => {
            onChange({ id: value });
          }}
          value={row.id}
        />
        <TextField
          label="Label"
          maxLength={80}
          onChange={(value) => {
            onChange({ label: value });
          }}
          value={row.label}
        />
        <TextField
          hint={`Up to ${MAX_KEYWORDS}. A keyword may be several words.`}
          label="Keywords, separated by commas"
          onChange={(value) => {
            onChange({ keywords: value });
          }}
          value={row.keywords}
        />
        <Button className="md:mt-6" onClick={onRemove} size="sm" type="button" variant="outline">
          Remove
          <span className="sr-only"> {name}</span>
        </Button>
      </div>
      {problem !== undefined && (
        <div className="mt-2">
          <FieldNote error id={`${id}-problem`}>
            {problem}
          </FieldNote>
        </div>
      )}
    </fieldset>
  );
}

type Resolved = Awaited<ReturnType<typeof resolveSkills>>;

function TrySection({ view }: { view: SkillsView }) {
  const describe = useAdminFailure();
  const promptId = useId();
  const [agentId, setAgentId] = useState(view.agents[0]?.id ?? '');
  const [prompt, setPrompt] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Resolved | null>(null);

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (pending || agentId === '') return;
    setPending(true);
    setError(null);
    resolveSkills({ agentId, prompt })
      .then(setResult, (failure: unknown) => {
        setResult(null);
        setError(describe(failure));
      })
      .finally(() => {
        setPending(false);
      });
  };
  const categoryLabel = (id: string): string => view.categories.find((category) => category.id === id)?.label ?? id;

  return (
    <Section
      description="Shows which skills a first message would be given, with the rules and categories as they are saved. No model is asked. Nothing is started or stored."
      title="Try the rules"
    >
      <form className="grid gap-4" noValidate onSubmit={submit}>
        <PickField
          className="md:max-w-xs"
          label="Agent"
          onChange={(next) => {
            setAgentId(next);
            setResult(null);
          }}
          options={view.agents.map((agent) => ({ value: agent.id, label: agent.label }))}
          value={agentId}
        />
        <div className="grid gap-1.5">
          <label className="font-semibold text-sm" htmlFor={promptId}>
            A message a user might send
          </label>
          <Textarea
            className="min-h-24 bg-paper text-base md:text-sm"
            id={promptId}
            maxLength={8000}
            onChange={(event) => {
              setPrompt(event.target.value);
              setResult(null);
            }}
            value={prompt}
          />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={pending || agentId === ''} type="submit">
            {pending ? 'Checking...' : 'Show which skills it would get'}
          </Button>
          {error !== null && (
            <p className="text-destructive text-sm" role="alert">
              {error}
            </p>
          )}
        </div>
      </form>
      <div aria-live="polite" className="mt-3 min-w-0 text-sm" data-slot="skill-preview">
        {result !== null && (
          <>
            <p className="text-foreground">
              {result.categories.length === 0 ? 'No category matched.' : `Matched categories: ${result.categories.map(categoryLabel).join(', ')}.`}
            </p>
            {result.skills.length === 0 ? (
              <p className="mt-1 text-foreground">No skill would be given.</p>
            ) : (
              <ul className="mt-1 grid list-disc gap-1 pl-5 text-foreground">
                {result.skills.map((skill) => (
                  <li key={skill.name}>
                    <span className="font-semibold">{skill.name}</span> version {skill.version}: {reasonText(skill.reason, view.categories)}
                  </li>
                ))}
              </ul>
            )}
            {result.rejected.length > 0 && (
              <p className="mt-2 text-destructive" role="alert">
                Held back, because the stored content no longer matches its hash:{' '}
                {result.rejected.map((skill) => `${skill.name} version ${skill.version}`).join(', ')}. Import the skill again.
              </p>
            )}
          </>
        )}
      </div>
    </Section>
  );
}
