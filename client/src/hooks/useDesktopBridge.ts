import { useEffect, useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import type { ShortcutAction, ShortcutActionId } from './useKeyboardShortcuts';
import { useShortcutActions, anyModalOpen } from './useKeyboardShortcuts';
import logger from '~/utils/logger';
import store from '~/store';

declare global {
  interface WindowEventMap {
    'desktop:action': CustomEvent<{ id: ShortcutActionId }>;
  }
}

/**
 * Bridges native desktop-shell menu actions into the SPA's shortcut registry. The shell dispatches
 * `desktop:action` events carrying a {@link ShortcutActionId}; each is resolved against the same
 * actions the keyboard handler uses. Unknown ids simply miss the map and no-op, keeping the contract
 * additive and skew-tolerant across shell/client versions.
 */
export default function useDesktopBridge(): void {
  const actions = useShortcutActions();
  const shortcutsDialogOpen = useRecoilValue(store.showShortcutsDialog);

  const actionMap = useMemo(
    () => new Map<ShortcutActionId, ShortcutAction>(actions.map((action) => [action.id, action])),
    [actions],
  );

  useEffect(() => {
    const handleAction = (event: CustomEvent<{ id: ShortcutActionId }>) => {
      const action = actionMap.get(event.detail.id);
      if (!action) {
        logger.debug('desktop', 'Ignoring unknown desktop:action id', event.detail.id);
        return;
      }
      if (shortcutsDialogOpen) {
        if (action.id !== 'showShortcuts') {
          return;
        }
      } else if (anyModalOpen()) {
        return;
      }
      action.run();
    };

    window.addEventListener('desktop:action', handleAction);
    return () => window.removeEventListener('desktop:action', handleAction);
  }, [actionMap, shortcutsDialogOpen]);
}
