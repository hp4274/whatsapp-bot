import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';

import {
  BulkAction,
  ChannelsApi,
  Contact2,
  ContactFilter,
  ContactSort,
  ContactsApi,
  DuplicateGroup,
  Segment,
} from '../core/api';
import { Auth } from '../core/auth';
import { Store } from '../core/store';
import { Tilt } from '../school/tilt';
import { BulkBar, BulkRequest } from './bulk-bar';
import { ContactDrawer } from './contact-drawer';
import {
  displayPhone,
  hue,
  initials,
  relativeTime,
  absoluteTime,
  dupeSignature,
  isEmail,
  notDupes,
  saveBlob,
  splitTags,
  today,
} from './contact-util';
import { ImportWizard, plainReason } from './import-wizard';
import { MergeDialog } from './merge-dialog';
import { GroupsDialog } from './groups-dialog';
import { GreetingsCard } from './greetings-card';
import { PhoneInput } from '../core/phone-input';

interface Draft {
  phone: string;
  name: string;
  email: string;
  tags: string;
  fields: string;
}

/** The consent filter the toolbar offers, mapped onto the server's filter keys. */
type ConsentFilter = '' | 'messageable' | 'opted_in' | 'unknown' | 'opted_out' | 'not_on_whatsapp';

/** The consent strip's buttons, in the order an operator narrows an audience. */
const CONSENT_OPTIONS: readonly { value: ConsentFilter; label: string }[] = [
  { value: '', label: 'Any' },
  { value: 'messageable', label: 'Can message' },
  { value: 'opted_in', label: 'Opted in' },
  { value: 'unknown', label: 'Unknown' },
  { value: 'opted_out', label: 'Opted out' },
  // Cleaning a list: pick these, then "Select all matching" and Delete in the bulk bar.
  { value: 'not_on_whatsapp', label: 'Not on WhatsApp' },
];

/** The most contacts one campaign can be hand-picked from (the server's cap on an id list). */
const MAX_HAND_PICKED = 5000;

/** Past-tense verb for the toast after a bulk action. */
const VERB: Record<BulkAction, string> = {
  addTags: 'Tagged',
  removeTags: 'Untagged',
  optOut: 'Opted out',
  optIn: 'Opted in',
  delete: 'Deleted',
};

/**
 * The contact book: filter, select, bulk-edit, import and merge.
 *
 * The table is server-paged and every filter change goes back to page one with
 * the selection cleared, so a bulk action never hits rows the user cannot see.
 * Responses are sequence-numbered because fast typing fires overlapping loads.
 */
@Component({
  selector: 'app-contacts',
  imports: [
    FormsModule,
    Tilt,
    BulkBar,
    ContactDrawer,
    ImportWizard,
    MergeDialog,
    GroupsDialog,
    GreetingsCard,
    PhoneInput,
  ],
  templateUrl: './contacts.html',
  styleUrl: './contacts.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ContactsView {
  private readonly api = inject(ContactsApi);
  private readonly channelsApi = inject(ChannelsApi);
  private readonly store = inject(Store);
  private readonly auth = inject(Auth);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);

  protected readonly pageSize = 50;
  protected readonly consentOptions = CONSENT_OPTIONS;
  protected readonly canWrite = computed(() => this.auth.atLeast('admin'));

  protected readonly rows = signal<Contact2[]>([]);
  protected readonly total = signal(0);
  protected readonly tags = signal<{ tag: string; count: number }[]>([]);
  protected readonly fieldKeys = signal<string[]>([]);
  protected readonly segments = signal<Segment[]>([]);
  protected readonly overall = signal<{ total: number; optedOut: number } | null>(null);
  /** The stat tiles' counts failed: shown instead of skeletons that would never resolve. */
  protected readonly metaError = signal('');
  protected readonly loading = signal(true);
  protected readonly refreshing = signal(false);
  protected readonly error = signal('');
  protected readonly notice = signal<{ tone: 'ok' | 'warn'; text: string } | null>(null);

  protected readonly searchInput = signal('');
  private readonly search = signal('');
  protected readonly tagFilter = signal<string[]>([]);
  /** Contacts from one WhatsApp number ('none' = uploaded or added by hand); null = from anywhere. */
  protected readonly channelFilter = signal<number | 'none' | null>(null);
  /** How many contacts each number brought in, from the last list. */
  protected readonly channelCounts = signal<{ channelId: number | null; count: number }[]>([]);
  /** The business's numbers by id: name and phone, for the rail and the table. */
  private readonly numberNames = signal<ReadonlyMap<number, { name: string; phone: string }>>(new Map());
  /** The rail's "Saved from" list: only worth showing once a WhatsApp number brought someone in. */
  protected readonly sources = computed(() =>
    this.channelCounts().some((c) => c.channelId !== null) ? this.channelCounts() : [],
  );
  protected readonly segmentId = signal<number | null>(null);
  protected readonly consent = signal<ConsentFilter>('');
  /** "detail = value" on a custom field (server buildWhere `custom`); the inputs below build it. */
  protected readonly fieldFilter = signal<{ key: string; value: string } | null>(null);
  protected readonly fieldKey = signal('');
  protected readonly fieldValue = signal('');
  protected readonly sort = signal<ContactSort | ''>('');
  protected readonly dir = signal<'asc' | 'desc'>('asc');
  protected readonly page = signal(0);

  protected readonly selected = signal<ReadonlySet<number>>(new Set());
  /** True once "select all N matching" is used: bulk actions then target the filter, not ids. */
  protected readonly allMatching = signal(false);
  /** Row index of the last checkbox click, for shift-click range selection. */
  private anchor: number | null = null;

  protected readonly openId = signal<number | null>(null);
  protected readonly importOpen = signal(false);
  protected readonly mergeOpen = signal(false);
  protected readonly groupsOpen = signal(false);
  protected readonly greetOpen = signal(false);
  protected readonly dupes = signal<DuplicateGroup[]>([]);
  protected readonly dupeTotal = signal(0);
  protected readonly dupeDismissed = signal(false);

  protected readonly showForm = signal(false);

  /** Opens or closes the Add form; opening brings the form into view (it sits below the tiles, off screen on a phone) and focuses Phone. */
  protected toggleForm(open = !this.showForm()): void {
    this.showForm.set(open);
    if (!open) return;
    afterNextRender(() => {
      const phone = document.getElementById('n-phone');
      phone?.focus({ preventScroll: true });
      phone?.closest('form')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, { injector: this.injector });
  }

  protected readonly busy = signal(false);
  protected readonly formError = signal('');
  protected readonly draft = signal<Draft>({
    phone: '',
    name: '',
    email: '',
    tags: '',
    fields: '',
  });
  protected readonly segName = signal('');
  protected readonly confirmSegment = signal<number | null>(null);
  protected readonly exporting = signal(false);

  protected readonly segment = computed(
    () => this.segments().find((s) => s.id === this.segmentId()) ?? null,
  );

  /** What the server is asked for: the segment's stored filter, narrowed by the toolbar. */
  protected readonly filter = computed<ContactFilter>(() => {
    const base: ContactFilter = { ...(this.segment()?.filter ?? {}) };
    const term = this.search().trim();
    if (term) base.search = term;
    const tags = [...new Set([...(base.tags ?? []), ...this.tagFilter()])];
    if (tags.length) base.tags = tags;
    const channel = this.channelFilter();
    if (channel !== null) base.channel = channel;
    const consent = this.consent();
    if (consent === 'messageable') base.optedOut = false;
    else if (consent === 'opted_out') base.optedOut = true;
    else if (consent === 'not_on_whatsapp') base.notOnWhatsapp = true;
    else if (consent) base.optInStatus = consent;
    const field = this.fieldFilter();
    if (field) base.custom = { ...(base.custom ?? {}), [field.key]: field.value };
    return base;
  });

  /**
   * Where "Send campaign" can go for "every match of this view". The composer
   * only takes a saved segment or an all-of tag list as a link, so a view
   * narrowed by search, consent or "Saved from" (a number), or by a segment and tags together, has none: the link
   * would reach more people than the view shows (FEAT2).
   * Individually ticked rows do not use it: they travel as ids (see sendCampaign).
   */
  protected readonly campaignLink = computed<{ segment: number } | { tags: string } | null>(() => {
    if (this.search().trim() || this.consent() || this.fieldFilter() || this.channelFilter() !== null) return null;
    const segment = this.segmentId();
    const tags = this.tagFilter();
    if (segment !== null) return tags.length ? null : { segment };
    return tags.length ? { tags: tags.join(',') } : null;
  });

  protected readonly canSend = computed(() =>
    this.allMatching() ? !!this.campaignLink() : this.selected().size > 0,
  );

  /** The server refuses a hand-picked list over this many ids. */
  protected readonly sendHint = computed(() =>
    !this.allMatching() && this.selected().size > MAX_HAND_PICKED
      ? `Pick ${MAX_HAND_PICKED.toLocaleString()} contacts or fewer to send a campaign.`
      : '',
  );

  protected sendCampaign() {
    if (this.sendHint()) return;
    if (this.allMatching()) {
      const queryParams = this.campaignLink();
      if (queryParams) void this.router.navigate(['/campaign'], { queryParams });
      return;
    }
    // Ids go in the navigation state, not the URL: a few thousand would not fit.
    const contactIds = [...this.selected()];
    if (contactIds.length) void this.router.navigate(['/campaign'], { state: { contactIds } });
  }

  protected readonly hasFilters = computed(() =>
    Boolean(
      this.search().trim() ||
        this.tagFilter().length ||
        this.segmentId() ||
        this.consent() ||
        this.fieldFilter() ||
        this.channelFilter() !== null,
    ),
  );
  protected readonly pageCount = computed(() =>
    Math.max(1, Math.ceil(this.total() / this.pageSize)),
  );
  protected readonly from = computed(() => (this.total() ? this.page() * this.pageSize + 1 : 0));
  protected readonly to = computed(() => Math.min(this.total(), (this.page() + 1) * this.pageSize));
  protected readonly selectedCount = computed(() =>
    this.allMatching() ? this.total() : this.selected().size,
  );
  protected readonly pageAllSelected = computed(
    () => this.rows().length > 0 && this.rows().every((r) => this.selected().has(r.id)),
  );
  protected readonly pageSomeSelected = computed(
    () => !this.pageAllSelected() && this.rows().some((r) => this.selected().has(r.id)),
  );

  protected readonly displayPhone = displayPhone;
  protected readonly initials = initials;
  protected readonly hue = hue;
  protected readonly ago = relativeTime;
  protected readonly absolute = absoluteTime;

  /** Bumped per list request; a response with an older number is dropped. */
  private seq = 0;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.loadNumbers();
    this.load();
    this.loadMeta();
    this.store.watch(['contacts', 'segments', 'optouts'], () => {
      this.load(true);
      this.loadMeta();
    });
    this.destroyRef.onDestroy(() => {
      if (this.searchTimer) clearTimeout(this.searchTimer);
      if (this.noticeTimer) clearTimeout(this.noticeTimer);
    });
  }

  // ------------------------------------------------------------ loading --
  protected load(quiet = false) {
    const seq = ++this.seq;
    if (!quiet) this.refreshing.set(true);
    this.api
      .list(this.filter(), this.pageSize, {
        offset: this.page() * this.pageSize,
        sort: this.sort(),
        dir: this.dir(),
      })
      .subscribe({
        next: ({ contacts, total, tags, fieldKeys, channels }) => {
          if (seq !== this.seq) return; // a newer request owns the table
          // Deleting the last rows of the last page: step back instead of showing nothing.
          if (!contacts.length && total > 0 && this.page() > 0) {
            this.page.set(Math.ceil(total / this.pageSize) - 1);
            this.load(quiet);
            return;
          }
          this.rows.set(contacts);
          this.total.set(total);
          this.tags.set(tags);
          this.channelCounts.set(channels ?? []);
          this.fieldKeys.set(fieldKeys);
          this.error.set('');
          this.loading.set(false);
          this.refreshing.set(false);
        },
        error: (err: Error) => {
          if (seq !== this.seq) return;
          this.error.set(err.message);
          this.loading.set(false);
          this.refreshing.set(false);
        },
      });
  }

  protected loadMeta() {
    this.metaError.set('');
    this.api
      .segments()
      .subscribe({ next: ({ segments }) => this.segments.set(segments), error: () => undefined });
    const failed = (err: Error) => {
      // Tiles that loaded before stay; only a row that never filled turns into the error.
      if (!this.overall()) this.metaError.set(err.message);
    };
    this.api.list({}, 1).subscribe({
      next: ({ total }) =>
        this.api.list({ optedOut: true }, 1).subscribe({
          next: (out) => this.overall.set({ total, optedOut: out.total }),
          error: failed,
        }),
      error: failed,
    });
    this.loadDupes();
  }

  /** Groups the user said are not duplicates (kept in this browser) stay out of the banner. */
  protected loadDupes() {
    if (!this.canWrite()) return;
    this.api.duplicates().subscribe({
      next: ({ groups, total }) => {
        const skipped = notDupes(this.auth.tenantId());
        const open = groups.filter((g) => !skipped.has(dupeSignature(g)));
        this.dupes.set(open);
        this.dupeTotal.set(Math.max(0, total - (groups.length - open.length)));
      },
      error: () => undefined,
    });
  }

  /** Any change to what is being looked at: back to page one, selection cleared. */
  private refilter() {
    this.page.set(0);
    this.clearSelection();
    this.load();
  }

  // ------------------------------------------------------------ filters --
  protected onSearch(value: string) {
    this.searchInput.set(value);
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => {
      if (this.search() === value.trim()) return;
      this.search.set(value.trim());
      this.refilter();
    }, 300);
  }

  protected clearSearch() {
    this.onSearch('');
  }

  protected toggleTag(tag: string) {
    const on = this.tagFilter().includes(tag);
    this.tagFilter.set(on ? this.tagFilter().filter((t) => t !== tag) : [...this.tagFilter(), tag]);
    this.refilter();
  }

  protected setChannel(value: number | 'none' | null) {
    this.channelFilter.set(this.channelFilter() === value ? null : value);
    this.refilter();
  }

  /** "Sales line" or "+91 98765 43210" for a number id; "Added by you" (uploaded or typed in) for none. */
  protected numberLabel(id: number | null | undefined): string {
    if (id === null || id === undefined) return 'Added by you';
    const n = this.numberNames().get(id);
    return n ? n.name || n.phone || `Number #${id}` : `Number #${id}`;
  }

  private loadNumbers() {
    this.channelsApi.list().subscribe({
      next: ({ channels }) => {
        const linked = (c: (typeof channels)[number]) => c.providerAccountId?.replace(/\D/g, '');
        this.numberNames.set(
          new Map(channels.map((c) => [c.id, { name: c.displayName, phone: c.phoneNumber || (linked(c) ? '+' + linked(c) : '') }])),
        );
      },
      error: () => undefined, // names are extra: the rail falls back to "Number #id"
    });
  }

  protected setConsent(value: ConsentFilter) {
    this.consent.set(value);
    this.refilter();
  }

  protected applySegment(segment: Segment | null) {
    this.segmentId.set(segment && this.segmentId() !== segment.id ? segment.id : null);
    this.refilter();
  }

  protected clearFilters() {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchInput.set('');
    this.search.set('');
    this.tagFilter.set([]);
    this.channelFilter.set(null);
    this.segmentId.set(null);
    this.consent.set('');
    this.fieldFilter.set(null);
    this.refilter();
  }

  protected applyField() {
    const key = this.fieldKey() || this.fieldKeys()[0] || '';
    const value = this.fieldValue().trim();
    if (!key || !value) return;
    this.fieldFilter.set({ key, value });
    this.refilter();
  }

  protected clearField() {
    this.fieldFilter.set(null);
    this.fieldValue.set('');
    this.refilter();
  }

  protected sortBy(key: ContactSort) {
    if (this.sort() === key) this.dir.set(this.dir() === 'asc' ? 'desc' : 'asc');
    else {
      this.sort.set(key);
      this.dir.set(key === 'createdAt' ? 'desc' : 'asc');
    }
    this.page.set(0);
    this.load();
  }

  protected ariaSort(key: ContactSort) {
    if (this.sort() !== key) return 'none';
    return this.dir() === 'asc' ? 'ascending' : 'descending';
  }

  protected goTo(page: number) {
    const next = Math.min(Math.max(0, page), this.pageCount() - 1);
    if (next === this.page()) return;
    this.page.set(next);
    this.anchor = null;
    this.load();
  }

  // ---------------------------------------------------------- selection --
  protected toggleRow(contact: Contact2, index: number, event: MouseEvent) {
    event.stopPropagation();
    const next = new Set(this.allMatching() ? this.rows().map((r) => r.id) : this.selected());
    this.allMatching.set(false);
    if (event.shiftKey && this.anchor !== null && this.anchor !== index) {
      // Range select: everything between the last click and this one takes this row's new state.
      const on = !this.selected().has(contact.id);
      const [a, b] = this.anchor < index ? [this.anchor, index] : [index, this.anchor];
      for (const row of this.rows().slice(a, b + 1)) {
        if (on) next.add(row.id);
        else next.delete(row.id);
      }
    } else if (next.has(contact.id)) next.delete(contact.id);
    else next.add(contact.id);
    this.anchor = index;
    this.selected.set(next);
  }

  protected togglePage() {
    const next = new Set(this.selected());
    const all = this.pageAllSelected();
    for (const row of this.rows()) {
      if (all) next.delete(row.id);
      else next.add(row.id);
    }
    this.allMatching.set(false);
    this.selected.set(next);
  }

  protected selectAllMatching() {
    this.allMatching.set(true);
    this.selected.set(new Set(this.rows().map((r) => r.id)));
  }

  protected clearSelection() {
    this.selected.set(new Set());
    this.allMatching.set(false);
    this.anchor = null;
  }

  protected isSelected(id: number) {
    return this.allMatching() || this.selected().has(id);
  }

  // --------------------------------------------------------------- bulk --
  protected runBulk(request: BulkRequest) {
    const target = this.allMatching() ? { filter: this.filter() } : { ids: [...this.selected()] };
    this.busy.set(true);
    this.api.bulk({ ...target, ...request }).subscribe({
      next: (result) => {
        this.busy.set(false);
        this.flash(
          'ok',
          `${VERB[result.action]} ${result.affected} contact${result.affected === 1 ? '' : 's'}.`,
        );
        if (result.action === 'delete') this.clearSelection();
        if (
          result.action === 'delete' &&
          this.openId() !== null &&
          !this.rows().some((r) => r.id === this.openId())
        ) {
          this.openId.set(null);
        }
        this.load(true);
        this.loadMeta();
      },
      error: (err: Error) => {
        this.busy.set(false);
        this.flash('warn', err.message);
      },
    });
  }

  protected exportCsv(selectedOnly: boolean) {
    const target =
      selectedOnly && !this.allMatching()
        ? { ids: [...this.selected()] }
        : { filter: this.filter(), sort: this.sort(), dir: this.dir() };
    this.exporting.set(true);
    this.api.exportCsv(target).subscribe({
      next: (blob) => {
        this.exporting.set(false);
        saveBlob(blob, `contacts-${today()}.csv`);
      },
      error: (err: Error) => {
        this.exporting.set(false);
        this.flash('warn', err.message);
      },
    });
  }

  private flash(tone: 'ok' | 'warn', text: string) {
    this.notice.set({ tone, text });
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => this.notice.set(null), 5000);
  }

  // ------------------------------------------------------------- detail --
  protected open(contact: Contact2) {
    this.openId.set(contact.id);
  }

  protected rowKey(event: KeyboardEvent, contact: Contact2) {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.open(contact);
    }
  }

  protected onDrawerChanged() {
    this.load(true);
    this.loadMeta();
  }

  protected onDrawerDeleted(id: number) {
    this.openId.set(null);
    const next = new Set(this.selected());
    next.delete(id);
    this.selected.set(next);
    this.flash('ok', 'Contact deleted.');
    this.load(true);
    this.loadMeta();
  }

  protected onImported() {
    this.page.set(0);
    this.load(true);
    this.loadMeta();
  }

  protected onMergeClosed() {
    this.mergeOpen.set(false);
    // "Not duplicates" answers given in the dialog take the groups off the banner too.
    this.loadDupes();
  }

  protected onMerged(count: number) {
    this.flash('ok', `Merged ${count} duplicate${count === 1 ? '' : 's'}.`);
    this.load(true);
    this.loadMeta();
  }

  // --------------------------------------------------------- add contact --
  protected create(event: Event) {
    event.preventDefault();
    const d = this.draft();
    if (!d.phone.trim()) {
      this.formError.set('A phone number is required.');
      return;
    }
    if (!isEmail(d.email)) {
      this.formError.set('That email address does not look right. Fix it, or leave it empty.');
      return;
    }
    this.busy.set(true);
    this.formError.set('');
    this.api
      .save({
        phone: d.phone.trim(),
        name: d.name.trim(),
        email: d.email.trim(),
        tags: splitTags(d.tags),
        customFields: parseFields(d.fields),
      })
      .subscribe({
        next: ({ contact }) => {
          this.busy.set(false);
          this.showForm.set(false);
          this.draft.set({ phone: '', name: '', email: '', tags: '', fields: '' });
          this.flash('ok', `Saved ${contact.name || displayPhone(contact.phone)}.`);
          this.load(true);
          this.loadMeta();
        },
        error: (err: Error) => {
          this.busy.set(false);
          this.formError.set(plainReason(err.message));
        },
      });
  }

  protected setDraft(patch: Partial<Draft>) {
    this.draft.set({ ...this.draft(), ...patch });
  }

  // ----------------------------------------------------------- segments --
  /** Save what is on screen as a reusable audience. */
  protected saveSegment() {
    const name = this.segName().trim();
    if (!name) return;
    // Cleared at once: the Save button disables, so a double click cannot save it twice.
    this.segName.set('');
    this.api.saveSegment({ name, filter: this.filter() }).subscribe({
      next: ({ segment }) => {
        this.segments.set([...this.segments(), { ...segment, count: this.total() }]);
        this.flash('ok', `Segment "${segment.name}" saved.`);
      },
      error: (err: Error) => {
        this.segName.set(name);
        this.flash('warn', err.message);
      },
    });
  }

  protected deleteSegment(segment: Segment) {
    this.confirmSegment.set(null);
    this.api.deleteSegment(segment.id).subscribe({
      next: () => {
        this.segments.set(this.segments().filter((s) => s.id !== segment.id));
        if (this.segmentId() === segment.id) this.applySegment(null);
      },
      error: (e: Error) => this.flash('warn', e.message),
    });
  }

  protected consentLabel(c: Contact2) {
    if (c.optedOut) return 'Opted out';
    if (c.status !== 'active') return c.status.charAt(0).toUpperCase() + c.status.slice(1);
    return c.optInStatus === 'opted_in' ? 'Opted in' : 'Unknown';
  }

  protected consentTone(c: Contact2) {
    if (c.optedOut) return 'tone-bad';
    if (c.status !== 'active') return 'tone-mute';
    return c.optInStatus === 'opted_in' ? 'tone-ok' : 'tone-warn';
  }
}

/** `key=value` per line, which is faster to type than JSON and harder to break. */
function parseFields(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of value.split('\n')) {
    const at = line.indexOf('=');
    if (at < 1) continue;
    const key = line.slice(0, at).trim();
    if (key) out[key] = line.slice(at + 1).trim();
  }
  return out;
}
