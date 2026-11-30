import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';

import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';

import { TenancyApi } from '../core/api';
import { AdminFeed } from './admin-feed';
import type { AuditActor, AuditEntry, AuditFilter, AuditVerb } from './ops-api';
import { OpsApi } from './ops-api';

/** Entries per keyset page. */
const PAGE = 50;
/** Most entries one live pull prepends; a busier gap than this reloads the list instead of leaving a hole. */
const LIVE_MAX = 200;

/**
 * Audit log search: each entry is a plain sentence with a severity dot, opening onto its technical record (action,
 * target, IP, request id, raw detail). Keyset pages load as you scroll; new entries arrive live at the top through
 * the admin feed without disturbing scroll position or what is expanded.
 */
@Component({
  selector: 'app-ops-audit',
  templateUrl: './ops-audit.html',
  styleUrl: './ops-audit.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OpsAudit {
  private readonly api = inject(OpsApi);
  private readonly tenancy = inject(TenancyApi);
  private readonly feed = inject(AdminFeed);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly more = viewChild<ElementRef<HTMLElement>>('more');

  protected readonly filter = signal<AuditFilter>({});
  protected readonly logs = signal<AuditEntry[]>([]);
  protected readonly next = signal<number | null>(null);
  protected readonly users = signal<{ id: number; email: string }[]>([]);
  protected readonly tenants = signal<{ id: number; name: string }[]>([]);
  protected readonly loading = signal(false);
  protected readonly exporting = signal(false);
  protected readonly error = signal('');
  protected readonly open = signal<ReadonlySet<number>>(new Set());
  /** Entries that arrived live, briefly highlighted. */
  protected readonly fresh = signal<ReadonlySet<number>>(new Set());
  protected readonly active = computed(() => Object.values(this.filter()).some(Boolean));
  /** Change-type filter; the empty key means no filter. "Other" is sign-ins, alerts and the system's own events. */
  protected readonly verbs: { k: '' | AuditVerb; l: string }[] = [
    { k: '', l: 'All' },
    { k: 'create', l: 'Create' },
    { k: 'change', l: 'Change' },
    { k: 'remove', l: 'Remove' },
    { k: 'other', l: 'Other' },
  ];

  /** Whose entries: everything that happened on the platform, or one side of it. */
  protected readonly whos: { k: string; l: string; icon: string }[] = [
    { k: '', l: 'Everyone', icon: 'world' },
    { k: 'admin', l: 'Super admin', icon: 'shield-lock' },
    { k: 'business', l: 'Businesses', icon: 'building-store' },
    { k: 'system', l: 'System', icon: 'robot' },
  ];

  /** Bumped per request so a slow older page cannot overwrite a newer filter. */
  private seq = 0;
  private typing?: ReturnType<typeof setTimeout>;
  private freshTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    // From a business card's error sign (?tenant=<id>&problems=1): open on that business's problems.
    const q = this.route.snapshot.queryParamMap;
    if (q.get('tenant') || q.get('problems')) {
      this.filter.set({
        ...(q.get('tenant') ? { tenant: q.get('tenant') ?? '' } : {}),
        ...(q.get('problems') === '1' ? { problems: '1' } : {}),
      });
    }
    this.tenancy
      .tenants()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ tenants }) => this.tenants.set(tenants.map((t) => ({ id: t.id, name: t.name }))),
        error: () => undefined, // names fall back to the entry's own tenantName
      });
    this.reload();
    this.feed.watch(['audit'], () => this.pullNew());

    // Infinite scroll: load the next page when the sentinel comes into view.
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) this.loadMore();
      },
      { rootMargin: '240px' },
    );
    effect((onCleanup) => {
      const el = this.more()?.nativeElement;
      if (!el) return;
      observer.observe(el);
      onCleanup(() => observer.unobserve(el));
    });
    this.destroyRef.onDestroy(() => {
      observer.disconnect();
      clearTimeout(this.typing);
      clearTimeout(this.freshTimer);
    });
  }

  /** Restart from the newest entry; called by the shell's Refresh button. */
  reload() {
    this.fetch(null);
  }

  /**
   * Prepend what was written since the newest shown entry. The list, its scroll position and the open rows stay
   * as they are; only a gap too large for one pull (or an empty list) falls back to a reload.
   */
  private pullNew() {
    const newest = this.logs()[0]?.id;
    if (newest === undefined || this.loading()) return this.reload();
    const seq = this.seq;
    this.api
      .auditSince(this.filter(), newest, LIVE_MAX)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (page) => {
          if (seq !== this.seq || !page.logs.length) return;
          if (page.nextBefore) return this.reload();
          const known = new Set(this.logs().map((l) => l.id));
          const added = page.logs.filter((l) => !known.has(l.id));
          this.logs.update((logs) => [...added, ...logs]);
          this.fresh.set(new Set(added.map((l) => l.id)));
          clearTimeout(this.freshTimer);
          this.freshTimer = setTimeout(() => this.fresh.set(new Set()), 2400);
        },
        error: () => undefined, // the next change or a manual refresh catches up
      });
  }

  private fetch(before: number | null) {
    const seq = ++this.seq; // a newer filter wins over a slow older page
    this.loading.set(true);
    this.error.set('');
    this.api.audit(this.filter(), before, PAGE).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (page) => {
        if (seq !== this.seq) return;
        this.logs.set(before ? [...this.logs(), ...page.logs] : page.logs);
        if (page.users) this.users.set(page.users);
        this.next.set(page.nextBefore);
        this.loading.set(false);
        // A search that read its share of rows before filling the page: carry on into older ones, as the sentinel,
        // still in view, will not fire again (ADM7).
        if (page.nextBefore && page.logs.length < PAGE) this.loadMore();
      },
      error: (err: Error) => {
        if (seq !== this.seq) return;
        this.error.set(err.message);
        this.loading.set(false);
      },
    });
  }

  protected loadMore() {
    const next = this.next();
    if (next && !this.loading()) this.fetch(next);
  }

  protected set(key: keyof AuditFilter, value: string) {
    this.filter.update((f) => ({ ...f, [key]: value }));
    this.open.set(new Set());
    this.reload();
  }

  protected fromEvent(key: keyof AuditFilter, e: Event) {
    const value = (e.target as HTMLInputElement | HTMLSelectElement).value;
    if (key !== 'q') return this.set(key, value);
    clearTimeout(this.typing);
    this.typing = setTimeout(() => this.set('q', value.trim()), 300);
  }

  protected clear() {
    this.filter.set({});
    this.reload();
  }

  protected toggle(id: number) {
    const next = new Set(this.open());
    if (!next.delete(id)) next.add(id);
    this.open.set(next);
  }

  protected exportCsv() {
    this.exporting.set(true);
    this.api.auditCsv(this.filter()).subscribe({
      next: (csv) => {
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = `audit-logs-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        this.exporting.set(false);
      },
      error: (err: Error) => {
        this.error.set(err.message);
        this.exporting.set(false);
      },
    });
  }

  protected tenantName(log: AuditEntry): string {
    if (log.tenantId === null) return 'Platform';
    return log.tenantName ?? this.tenants().find((t) => t.id === log.tenantId)?.name ?? `Business ${log.tenantId}`;
  }

  /** "Asha (asha@x.com)", "Super admin", or "System" for what nobody pressed. */
  protected actorLabel(actor: AuditActor): string {
    if (actor === 'System') return 'System';
    if (actor.role === 'super_admin') return actor.name ? `${actor.name} (super admin)` : 'Super admin';
    return actor.name || actor.email;
  }

  protected actorEmail(actor: AuditActor): string {
    return actor === 'System' ? '' : actor.email;
  }

  /** Open the Backend logs view on just this request's lines. */
  protected showLogs(requestId: string) {
    void this.router.navigate(['/admin/audit-logs'], { queryParams: { view: 'logs', requestId } });
  }

  /** Detail as pretty JSON when it is JSON, otherwise as written. */
  protected pretty(detail: string): string {
    try {
      const value = JSON.parse(detail);
      return typeof value === 'object' && value !== null
        ? JSON.stringify(value, null, 2)
        : String(value);
    } catch {
      return detail;
    }
  }

  protected ago(iso: string): string {
    const then = new Date(iso).getTime();
    if (Number.isNaN(then)) return iso;
    const s = Math.max(0, (Date.now() - then) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return new Date(then).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }

  protected full(iso: string): string {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
  }
}
