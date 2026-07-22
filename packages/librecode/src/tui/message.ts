import { Text, Markdown, Container } from '@earendil-works/pi-tui';

import type { Component } from '@earendil-works/pi-tui';

import { roles } from './theme.js';
import { renderToolCard } from './tool.js';
import { markdownTheme } from './theme.js';
import { dim, italic } from './ansi.js';

import type { AssistantModel } from './model.js';

const reasoningStyle = { color: dim, italic: true } as const;

/** Static component for a user turn: a green prompt marker + the message text. */
export const makeUserMessage = (text: string): Component => {
  const container = new Container();
  container.addChild(new Text(`${roles.user('›')} ${text}`, 1, 0));
  return container;
};

/** Static, compact rendering of a prior assistant turn when replaying a resumed transcript. */
export const makeAssistantHistory = (text: string): Component => {
  const container = new Container();
  container.addChild(new Text(roles.assistant('assistant'), 1, 0));
  if (text.trim() !== '') {
    container.addChild(new Markdown(text, 1, 0, markdownTheme));
  }
  return container;
};

/**
 * The streaming assistant turn. `updateContent` rebuilds children from the
 * model snapshot each delta — cheap because Markdown caches per (text, width)
 * and the TUI diffs lines.
 */
export class AssistantMessage extends Container {
  private model: AssistantModel | null = null;
  private reasoningCollapsed = false;
  private errorText: string | null = null;

  setReasoningCollapsed(collapsed: boolean): void {
    this.reasoningCollapsed = collapsed;
    if (this.model) {
      this.updateContent(this.model);
    }
  }

  setError(message: string): void {
    this.errorText = message;
    if (this.model) {
      this.updateContent(this.model);
    } else {
      this.clear();
      this.addChild(new Text(roles.error(`⚠ ${message}`), 1, 0));
    }
  }

  updateContent(model: AssistantModel): void {
    this.model = model;
    this.clear();
    this.addChild(new Text(roles.assistant('assistant'), 1, 0));

    for (const part of model.parts) {
      if (part.kind === 'text') {
        this.addChild(new Markdown(part.text, 1, 0, markdownTheme));
        continue;
      }
      if (part.kind === 'reasoning') {
        this.addChild(this.reasoningComponent(part.text));
        continue;
      }
      this.addChild(new Text(renderToolCard(part), 1, 0));
    }

    if (this.errorText) {
      this.addChild(new Text(roles.error(`⚠ ${this.errorText}`), 1, 0));
    }
  }

  private reasoningComponent(text: string): Component {
    if (this.reasoningCollapsed) {
      const summary = `${italic('reasoning')} (${text.length} chars — Ctrl+R to expand)`;
      return new Text(dim(summary), 1, 0);
    }
    return new Markdown(text, 1, 0, markdownTheme, reasoningStyle);
  }
}
