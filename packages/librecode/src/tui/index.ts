import { resolveSession } from '../session.js';
import { loadConfig, getActiveProfile } from '../config/store.js';
import { resolveDefaultSelection } from './selection.js';
import { bootstrap } from './bootstrap.js';
import { App } from './app.js';

export interface StartTuiOptions {
  profileName?: string;
  endpoint?: string;
  model?: string;
  resume?: boolean;
}

/** Resolves the session, bootstraps config, picks defaults, and opens the chat TUI. */
export const startTui = async (options: StartTuiOptions = {}): Promise<void> => {
  const session = await resolveSession({ profileName: options.profileName });
  const config = await bootstrap(session.client);

  const state = session.profileName
    ? getActiveProfile(loadConfig(), session.profileName)?.state
    : undefined;

  const selection = resolveDefaultSelection({
    startupConfig: config.startupConfig,
    endpointsConfig: config.endpointsConfig,
    modelsConfig: config.modelsConfig,
    state,
    override: { endpoint: options.endpoint, model: options.model },
  });

  const app = new App(session, config, selection);
  app.start({ resume: options.resume });
};
