import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
} from '@angular/core';
import { warnOnUnload } from '../core/unsaved';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import type { Subscription } from 'rxjs';

import { validateInteractive } from '../campaign/interactive/interactive.model';
import { Contact2, ContactsApi } from '../core/api';
import { Auth } from '../core/auth';
import { Pager, pageOf } from '../core/pager';
import { scrollToTop } from '../core/scroll';
import { Store } from '../core/store';
import { Tilt } from '../school/tilt';
import { ButtonsEditor, withoutBlankReplies } from './buttons-editor';
import { HeaderMedia, TemplatePreview } from './template-preview';
import {
  ApiError,
  ContactPreview,
  ReviewStatus,
  SpamScore,
  Starter,
  TEMPLATE_CATEGORIES,
  TEMPLATE_TYPES,
  Template,
  TemplateCategory,
  TemplateDraft,
  TemplateType,
  TemplateVersion,
  TemplatesApi,
  usedIn,
  validate,
} from './templates-api';

/** Template cards per page. */
const PAGE_SIZE = 12;

/** The drawer shows either the editor (id null = new) or one template's version history. */
type Panel =
  | { mode: 'edit'; id: number | null }
  | { mode: 'history'; template: Template }
  | { mode: 'library' };

/** Platform review pill per status; '' (never reviewed) shows nothing. */
const REVIEW_META: Record<Exclude<ReviewStatus, ''>, { label: string; tone: string; icon: string }> = {
  pending: { label: 'Pending review', tone: 'tone-warn', icon: 'hourglass' },
  approved: { label: 'Approved', tone: 'tone-ok', icon: 'circle-check' },
  rejected: { label: 'Rejected', tone: 'tone-bad', icon: 'circle-x' },
};

/** Label, icon and tone per template type, for cards and filters. */
const TYPE_META: Record<TemplateType, { label: string; icon: string; tone: string }> = {
  text: { label: 'Text', icon: 'notes', tone: 'tone-ok' },
  media: { label: 'Media', icon: 'photo', tone: 'tone-info' },
  interactive: { label: 'Interactive', icon: 'hand-finger', tone: 'tone-info' },
  notification: { label: 'Notification', icon: 'bell', tone: 'tone-mute' },
};

/** What each category is for, so templates are filed the same way across the team. */
const CATEGORY_META: Record<
  TemplateCategory,
  { label: string; icon: string; tone: string; guide: string }
> = {
  marketing: {
    label: 'Marketing',
    icon: 'speakerphone',
    tone: 'tone-warn',
    guide:
      'Offers, launches, newsletters, re-engagement - anything promotional. Recipients can mute or block.',
  },
  utility: {
    label: 'Utility',
    icon: 'receipt',
    tone: 'tone-info',
    guide:
      'Updates on something the customer already started: orders, bookings, payments, account alerts. Anything promotional belongs in marketing.',
  },
  authentication: {
    label: 'Authentication',
    icon: 'password',
    tone: 'tone-ok',
    guide:
      'One-time passcodes only. Keep it to the code and its expiry - no links, media or extra copy. Pair with a "Copy code" button.',
  },
};

/** A fresh draft; marketing is the default because it is what most new templates are. */
const blank = (): TemplateDraft => ({
  name: '',
  templateType: 'text',
  body: '',
  variables: [],
  category: 'marketing',
  sampleValues: {},
  headerMediaId: null,
  interactive: null,
});

const kindOf = (mime: string): HeaderMedia['kind'] =>
  mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'document';

/**
 * Reusable WhatsApp messages: a filterable card grid, an editor drawer with a
 * live phone preview, and a version history you can restore from.
 *
 * Writes are admin-only; a 403 flips the page into read-only rather than
 * leaving buttons that always fail. Header media is previewed through one
 * object URL at a time, revoked on replace and on destroy.
 */
@Component({
  selector: 'app-templates',
  imports: [FormsModule, Tilt, TemplatePreview, ButtonsEditor, Pager],
  templateUrl: './templates.html',
  styleUrl: './templates.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown.escape)': 'escape($event)' },
})
export class TemplatesView {
  private readonly api = inject(TemplatesApi);
  private readonly contactsApi = inject(ContactsApi);
  private readonly auth = inject(Auth);
  private readonly store = inject(Store);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly types = TEMPLATE_TYPES;
  protected readonly categories = TEMPLATE_CATEGORIES;
  protected readonly meta = TYPE_META;
  protected readonly cat = CATEGORY_META;
  protected readonly review = REVIEW_META;

  protected readonly templates = signal<Template[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal('');
  protected readonly readOnly = signal(!this.auth.atLeast('admin'));
  protected readonly query = signal('');
  protected readonly typeFilter = signal<TemplateType | ''>('');
  protected readonly categoryFilter = signal<TemplateCategory | ''>('');
  protected readonly confirmDelete = signal<number | null>(null);
  protected readonly busy = signal(false);

  // panel state
  protected readonly panel = signal<Panel | null>(null);
  protected readonly draft = signal<TemplateDraft>(blank());
  /** The draft as the editor opened it: closing with changes asks first (FEAT7). */
  private openedAs = JSON.stringify(blank());
  protected readonly dirty = computed(() => this.panel()?.mode === 'edit' && JSON.stringify(this.draft()) !== this.openedAs);
  protected readonly panelError = signal('');
  protected readonly versions = signal<TemplateVersion[] | null>(null);
  protected readonly compat = signal<string[]>([]);

  // starter library
  protected readonly starters = signal<Starter[] | null>(null);
  protected readonly copying = signal<number | null>(null);

  /** Server spam score for the open draft; null until the first answer. */
  protected readonly spam = signal<(SpamScore & { limit: number }) | null>(null);
  /** Warn within 15 points of the limit; 100 means the check is off, so stay neutral. */
  protected readonly spamTone = computed(() => {
    const s = this.spam();
    if (!s || s.limit >= 100) return 'tone-mute';
    if (s.score > s.limit) return 'tone-bad';
    return s.score >= s.limit - 15 ? 'tone-warn' : 'tone-ok';
  });
  /** A score at or near the limit is shown outside the Advanced fold, where it can't be missed. */
  protected readonly spamHigh = computed(() => ['tone-bad', 'tone-warn'].includes(this.spamTone()));
  protected readonly spamWhy = computed(
    () => this.spam()?.reasons.map((r) => `${r.reason} (+${r.points})`).join(', ') ?? '',
  );

  // preview as a real contact
  protected readonly asQuery = signal('');
  protected readonly asMatches = signal<Contact2[]>([]);
  protected readonly asContact = signal<Contact2 | null>(null);
  protected readonly asPreview = signal<ContactPreview | null>(null);
  protected readonly asError = signal('');
  /** "12 contacts are missing {city}", for the variables some contacts have no value for. */
  protected readonly gaps = computed(() =>
    Object.entries(this.asPreview()?.missingCounts ?? {})
      .filter(([, n]) => n > 0)
      .map(([key, count]) => ({ key, count })),
  );

  // header media
  protected readonly media = signal<HeaderMedia | null>(null);
  protected readonly uploading = signal(false);
  protected readonly mediaError = signal('');
  protected readonly pasteId = signal('');
  /** The object URL currently held by `media`, so it can be revoked. */
  private objectUrl: string | null = null;

  protected readonly filtered = computed(() => {
    const q = this.query().trim().toLowerCase();
    const t = this.typeFilter();
    const c = this.categoryFilter();
    return this.templates().filter(
      (x) =>
        (!t || x.templateType === t) &&
        (!c || x.category === c) &&
        (!q || x.name.toLowerCase().includes(q) || x.body.toLowerCase().includes(q)),
    );
  });
  protected readonly pageSize = PAGE_SIZE;
  /** Back to the first page whenever the search, type or category filter changes. */
  protected readonly page = linkedSignal(() => {
    this.query();
    this.typeFilter();
    this.categoryFilter();
    return 0;
  });
  protected readonly shown = computed(() => pageOf(this.filtered(), this.page(), PAGE_SIZE));
  protected readonly presentTypes = computed(() =>
    TEMPLATE_TYPES.filter((t) => this.templates().some((x) => x.templateType === t)),
  );
  protected readonly categoryCounts = computed(() => {
    const counts = { marketing: 0, utility: 0, authentication: 0 } as Record<
      TemplateCategory,
      number
    >;
    for (const t of this.templates()) counts[t.category] = (counts[t.category] ?? 0) + 1;
    return counts;
  });
  protected readonly editing = computed(() => {
    const p = this.panel();
    return p?.mode === 'edit' && p.id != null
      ? (this.templates().find((t) => t.id === p.id) ?? null)
      : null;
  });
  protected readonly vars = computed(() => usedIn(this.draft().body));
  protected readonly problems = computed(() => validate(this.draft().body));
  /** A reply button left blank is dropped on save, not held against it. */
  protected readonly ixProblems = computed(() =>
    validateInteractive(withoutBlankReplies(this.draft().interactive)),
  );

  /** A pending or rejected template can't be sent (server reviewBlock), so it offers no "Use". */
  protected canUse(t: Template): boolean {
    return t.reviewStatus !== 'pending' && t.reviewStatus !== 'rejected';
  }

  constructor() {
    this.load();
    this.store.watch(['templates'], () => this.load(true));
    this.destroyRef.onDestroy(() => this.setMedia(null));
    this.destroyRef.onDestroy(warnOnUnload(() => this.dirty()));
    // Contact search for "Preview as", debounced.
    effect((onCleanup) => {
      const search = this.asQuery().trim();
      if (!search || this.asContact()) {
        this.asMatches.set([]);
        return;
      }
      let request: Subscription | undefined;
      const timer = setTimeout(() => {
        request = this.contactsApi.list({ search }, 6).subscribe({
          next: ({ contacts }) => this.asMatches.set(contacts),
          error: () => this.asMatches.set([]),
        });
      }, 300);
      onCleanup(() => {
        clearTimeout(timer);
        request?.unsubscribe();
      });
    });
    // The picked contact's message follows the body as it is typed.
    effect((onCleanup) => {
      const contact = this.asContact();
      const panel = this.panel();
      if (!contact || panel?.mode !== 'edit') return;
      const { body } = this.draft();
      let request: Subscription | undefined;
      const timer = setTimeout(() => {
        request = this.api.previewFor(panel.id, contact.id, body).subscribe({
          next: (p) => {
            this.asPreview.set(p);
            this.asError.set('');
          },
          error: (e: Error) => this.asError.set(e.message),
        });
      }, 400);
      onCleanup(() => {
        clearTimeout(timer);
        request?.unsubscribe();
      });
    });
    // Score the draft as it is typed, debounced so a keystroke is not a request.
    effect((onCleanup) => {
      if (this.panel()?.mode !== 'edit') return;
      const { body, interactive } = this.draft();
      let request: Subscription | undefined;
      const timer = setTimeout(() => {
        request = this.api.spamScore({ body, interactive }).subscribe({
          next: (s) => this.spam.set(s),
          error: () => this.spam.set(null),
        });
      }, 400);
      // A newer edit cancels the request in flight too, or a slow old answer would overwrite
      // the score of the text now on screen.
      onCleanup(() => {
        clearTimeout(timer);
        request?.unsubscribe();
      });
    });
  }

  protected load(quiet = false): void {
    if (!quiet) this.loading.set(true);
    this.error.set('');
    this.api.list().subscribe({
      next: ({ templates }) => {
        this.templates.set(templates);
        this.loading.set(false);
      },
      error: (e: Error) => {
        this.error.set(e.message);
        this.loading.set(false);
      },
    });
  }

  protected clearFilters(): void {
    this.query.set('');
    this.typeFilter.set('');
    this.categoryFilter.set('');
  }

  // ------------------------------------------------------------ editor --
  protected openNew(): void {
    this.draft.set(blank());
    this.resetMedia();
    this.previewAs(null);
    this.panelError.set('');
    this.openedAs = JSON.stringify(this.draft());
    this.panel.set({ mode: 'edit', id: null });
  }

  protected openEdit(t: Template): void {
    this.draft.set({
      name: t.name,
      templateType: t.templateType,
      body: t.body,
      variables: t.variables,
      category: t.category ?? 'marketing',
      sampleValues: { ...(t.sampleValues ?? {}) },
      headerMediaId: t.headerMediaId ?? null,
      interactive: t.interactive ?? null,
    });
    this.resetMedia();
    this.previewAs(null);
    if (t.headerMediaId) this.loadMedia(t.headerMediaId);
    this.panelError.set('');
    this.openedAs = JSON.stringify(this.draft());
    this.panel.set({ mode: 'edit', id: t.id });
  }

  protected patch(change: Partial<TemplateDraft>): void {
    this.draft.update((d) => ({ ...d, ...change }));
  }

  protected setSample(key: string, value: string): void {
    this.draft.update((d) => ({ ...d, sampleValues: { ...d.sampleValues, [key]: value } }));
  }

  protected insertVar(area: HTMLTextAreaElement): void {
    const at = area.selectionStart ?? area.value.length;
    const body = `${area.value.slice(0, at)}{name}${area.value.slice(area.selectionEnd ?? at)}`;
    this.patch({ body });
    queueMicrotask(() => {
      area.focus();
      area.setSelectionRange(at + 1, at + 5);
    });
  }

  /** The "Preview" jump on narrow screens: scroll the page, not the shell. */
  protected toPreview(side: HTMLElement): void {
    scrollToTop(side);
  }

  /** Wrap the selection in a WhatsApp format marker (*, _, ~, ```). */
  protected wrap(area: HTMLTextAreaElement, mark: string): void {
    const start = area.selectionStart ?? area.value.length;
    const end = area.selectionEnd ?? start;
    const body = `${area.value.slice(0, start)}${mark}${area.value.slice(start, end)}${mark}${area.value.slice(end)}`;
    this.patch({ body });
    queueMicrotask(() => {
      area.focus();
      area.setSelectionRange(start + mark.length, end + mark.length);
    });
  }

  protected save(): void {
    const p = this.panel();
    // Enter in a field submits the form even while the button is disabled: an upload still running would be lost.
    if (p?.mode !== 'edit' || this.busy() || this.uploading()) return;
    const d = this.draft();
    if (!d.name.trim()) {
      this.panelError.set('Give the template a name.');
      return;
    }
    const vars = this.vars();
    // Send the variables the body uses: the server validates the new body
    // against the declared list, and the old list would reject new placeholders.
    const body: TemplateDraft = {
      ...d,
      name: d.name.trim(),
      variables: vars,
      interactive: withoutBlankReplies(d.interactive),
      sampleValues: Object.fromEntries(
        Object.entries(d.sampleValues).filter(([k, v]) => vars.includes(k) && v.trim()),
      ),
    };
    this.busy.set(true);
    this.panelError.set('');
    const req = p.id == null ? this.api.create(body) : this.api.update(p.id, body);
    req.subscribe({
      next: ({ template }) => {
        this.templates.update((list) =>
          p.id == null
            ? [...list, template]
            : list.map((x) => (x.id === template.id ? template : x)),
        );
        this.busy.set(false);
        this.panel.set(null);
        this.setMedia(null);
      },
      error: (e: ApiError) => {
        this.busy.set(false);
        this.panelError.set(this.writeFailed(e));
      },
    });
  }

  // ----------------------------------------------------------- library --
  protected openLibrary(): void {
    this.panelError.set('');
    this.panel.set({ mode: 'library' });
    this.api.library().subscribe({
      next: ({ starters }) => this.starters.set(starters),
      error: (e: Error) => {
        this.starters.set([]);
        this.panelError.set(e.message);
      },
    });
  }

  /** Copy a starter under a free name, then open it in the editor to make it the tenant's own. */
  protected copyStarter(s: Starter): void {
    if (this.copying() != null) return;
    const taken = new Set(this.templates().map((t) => t.name));
    let name = s.name;
    for (let n = 2; taken.has(name); n += 1) name = `${s.name} ${n}`;
    this.copying.set(s.id);
    this.panelError.set('');
    this.api.copyStarter(s.id, name).subscribe({
      next: ({ template }) => {
        this.copying.set(null);
        this.templates.update((list) => [...list, template]);
        this.openEdit(template);
      },
      error: (e: ApiError) => {
        this.copying.set(null);
        this.panelError.set(this.writeFailed(e));
      },
    });
  }

  protected useInCampaign(t: Template): void {
    this.router.navigate(['/campaign'], { queryParams: { template: t.id } });
  }

  // ------------------------------------------------------- header media --
  protected onFile(input: HTMLInputElement): void {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.uploading.set(true);
    this.mediaError.set('');
    this.api.upload(file).subscribe({
      next: (m) => {
        this.uploading.set(false);
        this.patch({ headerMediaId: m.mediaId });
        this.setMedia({
          kind: kindOf(m.mimetype || file.type),
          name: m.filename,
          url: URL.createObjectURL(file),
        });
      },
      error: (e: ApiError) => {
        this.uploading.set(false);
        this.mediaError.set(e.message);
      },
    });
  }

  protected attachPasted(): void {
    const id = this.pasteId().trim();
    if (!id) return;
    this.patch({ headerMediaId: id });
    this.pasteId.set('');
    this.loadMedia(id);
  }

  protected removeMedia(): void {
    this.patch({ headerMediaId: null });
    this.resetMedia();
  }

  private loadMedia(id: string) {
    this.mediaError.set('');
    this.setMedia({ kind: 'image', name: id, url: null });
    this.api.mediaBlob(id).subscribe({
      next: (blob) => {
        if (this.draft().headerMediaId !== id) return;
        this.setMedia({ kind: kindOf(blob.type), name: id, url: URL.createObjectURL(blob) });
      },
      error: () => {
        if (this.draft().headerMediaId !== id) return;
        this.mediaError.set(`Media ${id} was not found. Upload the file again.`);
      },
    });
  }

  protected searchAs(text: string): void {
    this.asContact.set(null);
    this.asPreview.set(null);
    this.asQuery.set(text);
  }

  protected previewAs(contact: Contact2 | null): void {
    this.asContact.set(contact);
    this.asPreview.set(null);
    this.asError.set('');
    this.asQuery.set(contact ? contact.name || contact.phone : '');
  }

  private resetMedia() {
    this.setMedia(null);
    this.mediaError.set('');
    this.pasteId.set('');
  }

  /** One object URL at a time, revoked when replaced. */
  private setMedia(m: HeaderMedia | null) {
    if (this.objectUrl && this.objectUrl !== m?.url) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = m?.url ?? null;
    this.media.set(m);
  }

  // ----------------------------------------------------------- history --
  protected openHistory(t: Template): void {
    this.versions.set(null);
    this.compat.set([]);
    this.panelError.set('');
    this.panel.set({ mode: 'history', template: t });
    this.api.get(t.id).subscribe({
      next: ({ template, versions, compatibility }) => {
        this.panel.set({ mode: 'history', template });
        this.versions.set(versions);
        this.compat.set(compatibility);
      },
      error: (e: Error) => {
        this.versions.set([]);
        this.panelError.set(e.message);
      },
    });
  }

  protected revert(t: Template, version: number): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.panelError.set('');
    this.api.revert(t.id, version).subscribe({
      next: ({ template }) => {
        this.busy.set(false);
        this.templates.update((list) => list.map((x) => (x.id === template.id ? template : x)));
        this.openHistory(template);
      },
      error: (e: ApiError) => {
        this.busy.set(false);
        this.panelError.set(this.writeFailed(e));
      },
    });
  }

  // ------------------------------------------------------------ delete --
  protected remove(t: Template): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.api.remove(t.id).subscribe({
      next: () => {
        this.busy.set(false);
        this.confirmDelete.set(null);
        this.templates.update((list) => list.filter((x) => x.id !== t.id));
      },
      error: (e: ApiError) => {
        this.busy.set(false);
        this.confirmDelete.set(null);
        this.error.set(this.writeFailed(e));
      },
    });
  }

  /**
   * Escape closes the drawer, but not from inside a field (it closes a suggestion list or a search there), and an
   * edited template asks first: one stray Escape threw a long draft away (FEAT7).
   */
  protected escape(event: Event): void {
    const el = event.target as HTMLElement | null;
    if (el?.closest('input, textarea, select, [contenteditable="true"]')) return;
    this.close();
  }

  protected close(): void {
    if (this.dirty() && !this.busy() && !confirm('Close without saving? Your changes to this template will be lost.')) return;
    if (!this.busy() && this.panel()) {
      this.panel.set(null);
      this.spam.set(null);
      this.setMedia(null);
    }
    this.confirmDelete.set(null);
  }

  protected ago(iso: string | null): string {
    if (!iso) return 'never';
    const s =
      (Date.now() - Date.parse(iso.endsWith('Z') || iso.includes('+') ? iso : `${iso}Z`)) / 1000;
    if (!(s >= 0)) return new Date(iso).toLocaleDateString();
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    if (s < 2592000) return `${Math.floor(s / 86400)}d ago`;
    return new Date(iso).toLocaleDateString();
  }

  /** A 403 from a non-admin means "you can look, not touch"; anything else is the server's own words. */
  private writeFailed(e: ApiError): string {
    if (e.status === 403 && !this.auth.atLeast('admin')) {
      this.readOnly.set(true);
      return 'Only admins can change templates. You can still browse and copy them.';
    }
    return e.message;
  }
}
