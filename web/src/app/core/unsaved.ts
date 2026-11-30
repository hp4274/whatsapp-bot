import { CanDeactivateFn } from '@angular/router';

/** A page with an editor says when it holds changes nobody saved yet (its `dirty` signal). */
type Editing = { dirty?: () => boolean };

/**
 * Leaving an editor with unsaved changes asks first: a click on another page threw the work away (FEAT7). Reloading or
 * closing the tab gets the browser's own question, from `warnOnUnload`.
 */
export const unsavedChanges: CanDeactivateFn<unknown> = (component) =>
  !(component as Editing | null)?.dirty?.() || confirm('Leave this page? Your unsaved changes will be lost.');

/** For a page's constructor: the browser asks before a reload or a closed tab drops unsaved changes. */
export function warnOnUnload(dirty: () => boolean): () => void {
  const ask = (event: BeforeUnloadEvent): void => {
    if (dirty()) event.preventDefault();
  };
  window.addEventListener('beforeunload', ask);
  return () => window.removeEventListener('beforeunload', ask);
}
