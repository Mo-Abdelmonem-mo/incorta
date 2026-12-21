import type { AgentOption, ProfileOption } from '@/api/types';
import { profileChoices, type Selection } from '@/features/chats/agents';
import { cn } from '@/lib/utils';

interface ProfileShortcutsProps {
  profiles: ReadonlyArray<ProfileOption>;
  agents: ReadonlyArray<AgentOption>;
  /** The profile the new chat will be started from, if one was picked and the pickers were not changed since. */
  pickedId: string | null;
  onPick: (selection: Selection, profileId: string) => void;
}

/**
 * Four presets an administrator maintains. Picking one sets the agent and model pickers and, where
 * the administrator set them, the effort and answer size the chat runs with. The pickers stay in
 * charge: changing one afterwards drops the profile. One that cannot be used says why.
 */
export function ProfileShortcuts({ profiles, agents, pickedId, onPick }: ProfileShortcutsProps) {
  const choices = profileChoices(profiles, agents);
  return (
    <div aria-labelledby="profile-shortcuts-title" className="w-full max-w-3xl" role="group">
      <p className="text-center font-semibold text-muted-foreground text-xs" id="profile-shortcuts-title">
        Profiles: a shortcut to an agent, a model and how hard it works
      </p>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {choices.map((choice) => {
          const picked = choice.selection !== null && choice.id === pickedId;
          return (
            <button
              aria-pressed={choice.selection === null ? undefined : picked}
              className={cn(
                'min-w-0 rounded-lg border bg-paper px-3 py-2 text-left',
                choice.selection === null ? 'cursor-not-allowed border-dashed' : 'hover:bg-accent',
                picked && 'border-primary',
              )}
              disabled={choice.selection === null}
              key={choice.id}
              onClick={() => {
                if (choice.selection !== null) onPick(choice.selection, choice.id);
              }}
              type="button"
            >
              <span className={cn('block font-bold text-sm', choice.selection === null ? 'text-muted-foreground' : 'text-heading')}>{choice.label}</span>
              {choice.detail !== null && <span className="block truncate text-muted-foreground text-xs">{choice.detail}</span>}
              {choice.unavailable !== null && <span className="block text-muted-foreground text-xs">Unavailable: {choice.unavailable}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
