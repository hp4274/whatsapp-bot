import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { Api, type Campaign, CampaignsApi, ContactsApi, type ImportPreview } from '../core/api';
import { Auth } from '../core/auth';
import { Store } from '../core/store';
import { StorageApi } from '../storage/storage-api';
import { TemplatesApi } from '../templates/templates-api';
import {
  CampaignDraft,
  DEFAULT_MESSAGE,
  OPT_OUT_TEXT,
  parseExtraNumbers,
  withOptOut,
  withoutOptOut,
} from './draft';

const KEY = 'wsender.campaignDraft.3.5';

function campaign(over: Partial<Campaign> = {}): Campaign {
  return {
    id: 7,
    channelId: null,
    name: 'Diwali offer',
    status: 'done',
    templateId: null,
    body: `Hi {name}, 20% off\n\n${OPT_OUT_TEXT}`,
    segmentId: null,
    audience: [{ name: 'Asha', phone: '919876543210', extra: { city: 'Pune' } }],
    audienceSize: 1,
    mediaId: null,
    options: { pacing: 'safe', timezone: 'Asia/Kolkata', optOutLine: true },
    scheduledAt: null,
    startedAt: null,
    finishedAt: null,
    stats: {},
    createdAt: '',
    updatedAt: '',
    ...over,
  };
}

/** A fresh draft service over stub APIs; `transport` decides whether QR-number rules apply. */
function setup(
  transport = 'baileys',
  existing: Campaign[] = [],
  storage: Partial<StorageApi> = { use: () => of({}) as ReturnType<StorageApi['use']> },
) {
  const auth = { user: signal<{ id: number } | null>({ id: 5 }), tenantId: signal<number | null>(3) };
  const campaignsApi = {
    list: vi.fn(() => of({ campaigns: existing })),
    create: vi.fn((body) => of({ campaign: { ...campaign(), id: 11, name: body.name } })),
    update: vi.fn((id: number, body) => of({ campaign: { ...campaign(), id, name: body.name } })),
    get: vi.fn((id: number) => of({ campaign: campaign({ id }) })),
    replyRules: vi.fn(() => of({ campaignId: 'camp-7', rules: [] })),
    saveReplyRules: vi.fn((_id: number, rules) => of({ campaignId: 'camp-11', rules })),
    importAudit: vi.fn(() => of({ counts: {}, issues: [], valid: [] })),
  };
  TestBed.configureTestingModule({
    providers: [
      { provide: Api, useValue: { getConfig: () => of({ config: {} }) } },
      { provide: CampaignsApi, useValue: campaignsApi },
      { provide: ContactsApi, useValue: { segments: () => of({ segments: [] }) } },
      { provide: TemplatesApi, useValue: { get: () => of({ template: { id: 1, body: 'x' } }) } },
      { provide: StorageApi, useValue: storage },
      { provide: Auth, useValue: auth },
      {
        provide: Store,
        useValue: {
          connection: signal({ transport }),
          qrNumber: signal(transport === 'baileys'),
          safety: signal(null),
        },
      },
    ],
  });
  return { draft: TestBed.inject(CampaignDraft), campaignsApi, auth };
}

describe('opt-out line', () => {
  it('is appended once, after a blank line', () => {
    const once = withOptOut('Hi {name}  \n');
    expect(once).toBe(`Hi {name}\n\n${OPT_OUT_TEXT}`);
    expect(withOptOut(once)).toBe(once);
  });

  it('is stripped back out of a saved body', () => {
    expect(withoutOptOut(`Hi\n\n${OPT_OUT_TEXT}`)).toEqual({ text: 'Hi', had: true });
    expect(withoutOptOut('Hi')).toEqual({ text: 'Hi', had: false });
  });
});

describe('CampaignDraft.buildCreate', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('ticks the opt-out box for the first campaign only, and an untick leaves it out', () => {
    const first = setup().draft;
    first.init();
    expect(first.optOutLine()).toBe(true);
    TestBed.resetTestingModule();
    localStorage.clear();

    const later = setup('baileys', [campaign()]).draft;
    later.init();
    expect(later.optOutLine()).toBe(false);
    later.reset();
    // A fresh draft keeps the later default.
    expect(later.optOutLine()).toBe(false);
    later.message.set('Hi {name}');
    expect(later.buildCreate().body).toBe('Hi {name}');
  });

  it('appends the opt-out line to the body and the preview', () => {
    const { draft } = setup();
    draft.message.set('Hi {name}');
    draft.optOutLine.set(true);
    expect(draft.buildCreate().body).toBe(`Hi {name}\n\n${OPT_OUT_TEXT}`);
    expect(draft.previewText()).toBe(`Hi {name}\n\n${OPT_OUT_TEXT}`);
  });

  it('sends a contacts filter inline, or the segment when one is picked', () => {
    const { draft } = setup();
    draft.source.set('contacts');
    expect(draft.audienceReady()).toBe(false);
    draft.contactFilter.set({ tags: ['vip'] });
    expect(draft.audienceReady()).toBe(true);
    let body = draft.buildCreate();
    expect(body.audience).toEqual({ tags: ['vip'] });
    expect(body.segmentId).toBeNull();

    draft.segmentId.set(9);
    body = draft.buildCreate();
    expect(body.segmentId).toBe(9);
    expect(body.audience).toEqual([]);
  });
});

describe('CampaignDraft.buildCreate (link tracking, A/B, repeat, hand-picked)', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('sends version B (and C) only while B has text, A being the main message', () => {
    const { draft } = setup();
    draft.message.set('Hi {name}');
    expect(draft.buildCreate().options?.variants).toBeNull();

    draft.variantB.set('   ');
    expect(draft.buildCreate().options?.variants).toBeNull();

    draft.variantB.set('Hello {name}');
    draft.variantC.set('Hey {name}');
    draft.optOutLine.set(true);
    const variants = draft.buildCreate().options?.variants;
    expect(variants?.map((v) => v.key)).toEqual(['A', 'B', 'C']);
    expect(variants?.[0].body).toBe(`Hi {name}\n\n${OPT_OUT_TEXT}`);
    expect(variants?.[1].body).toBe(`Hello {name}\n\n${OPT_OUT_TEXT}`);

    // C without B is dropped.
    draft.variantB.set(null);
    expect(draft.buildCreate().options?.variants).toBeNull();
  });

  it('checks every version for variation and blank placeholders, not only A', () => {
    const { draft } = setup();
    draft.message.set('Hi {name}');
    draft.variantB.set('Hello all');
    expect(draft.hasVariation()).toBe(false);
    draft.variantB.set('Hello {city}');
    expect(draft.hasVariation()).toBe(true);
    draft.savedAudience.set([{ name: 'Asha', phone: '919876543210', extra: {} }]);
    expect(draft.unresolvedKeysAll()).toEqual(['city']);
    expect(draft.contactsMissing()).toBe(1);
  });

  it('offers link tracking only when a version has a URL', () => {
    const { draft } = setup();
    draft.message.set('Hi {name}');
    expect(draft.hasLink()).toBe(false);
    draft.message.set('Hi, see https://example.com/offer');
    expect(draft.hasLink()).toBe(true);
    draft.message.set('Hi');
    draft.variantB.set('Visit www.example.com');
    expect(draft.hasLink()).toBe(true);
  });

  it('sends the repeat, and omits it for a spread', () => {
    const { draft } = setup();
    expect(draft.buildCreate().options?.recurrence).toBeNull();
    draft.repeatEvery.set('week');
    expect(draft.buildCreate().options?.recurrence).toEqual({ every: 'week' });
    draft.repeatUntil.set('2027-01-31');
    expect(draft.buildCreate().options?.recurrence).toEqual({ every: 'week', until: '2027-01-31' });

    draft.scheduleMode.set('spread');
    expect(draft.buildCreate().options?.recurrence).toBeNull();
  });

  it('sends hand-picked contacts as a filter audience', () => {
    const { draft } = setup();
    draft.source.set('contacts');
    draft.contactFilter.set({ ids: [] });
    expect(draft.audienceReady()).toBe(false);
    draft.contactFilter.set({ ids: [4, 9, 12] });
    expect(draft.audienceReady()).toBe(true);
    expect(draft.buildCreate().audience).toEqual({ ids: [4, 9, 12] });
  });
});

describe('typed numbers on top of an audience', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('parses one number per line, adds the country code, drops junk and repeats', () => {
    expect(parseExtraNumbers('9876543210, Asha\n+44 7700 900123\t Bob\nabc\n98765 43210', '91')).toEqual(
      [
        { phone: '+919876543210', name: 'Asha', extra: {} },
        { phone: '+447700900123', name: 'Bob', extra: {} },
      ],
    );
  });

  it('sends them as an option for contacts, and merges them into a file list', () => {
    const { draft } = setup();
    draft.source.set('contacts');
    draft.contactFilter.set({ tags: ['vip'] });
    draft.extraNumbers.set('9876543210, Asha');
    expect(draft.buildCreate().options?.extraNumbers).toEqual([{ phone: '+919876543210', name: 'Asha' }]);

    draft.source.set('file');
    draft.savedAudience.set([{ name: 'Old', phone: '919876543210', extra: {} }]);
    draft.extraNumbers.set('9876543210\n9812345678, New');
    const body = draft.buildCreate();
    expect(body.options?.extraNumbers).toBeNull();
    expect((body.audience as { phone: string }[]).map((c) => c.phone)).toEqual([
      '919876543210',
      '+919812345678',
    ]);
  });
});

describe('CampaignDraft.save', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('creates once, then updates the same campaign', () => {
    const { draft, campaignsApi } = setup();
    campaignsApi.get.mockImplementation((id: number) => of({ campaign: campaign({ id, status: 'draft' }) }));
    draft.save().subscribe();
    expect(campaignsApi.create).toHaveBeenCalledTimes(1);
    expect(draft.editingId()).toBe(11);
    // No buttons, so no reply rules to store on a new campaign.
    expect(campaignsApi.saveReplyRules).not.toHaveBeenCalled();

    draft.save().subscribe();
    expect(campaignsApi.create).toHaveBeenCalledTimes(1);
    expect(campaignsApi.update).toHaveBeenCalledWith(11, expect.anything());
  });

  it('makes a new campaign once the saved one was started elsewhere, instead of failing every save (WEB8)', () => {
    const { draft, campaignsApi } = setup();
    draft.save().subscribe();
    campaignsApi.get.mockImplementation((id: number) => of({ campaign: campaign({ id, status: 'running' }) }));
    draft.save().subscribe();
    expect(campaignsApi.update).not.toHaveBeenCalled();
    expect(campaignsApi.create).toHaveBeenCalledTimes(2);
  });

  it("saves an uploaded file's people to the contact book with the final country code", () => {
    const { draft, campaignsApi } = setup();
    draft.adoptImport({
      importId: 'imp-1',
      filename: 'list.csv',
      headers: ['phone'],
      columns: [{ header: 'phone', slug: 'phone' }],
      rows: [['9876543210']],
      total: 1,
      truncated: false,
      guess: { phone: 'phone', name: null },
    } as ImportPreview);
    draft.countryCode.set('44');
    let saved = false;
    draft.save().subscribe(() => (saved = true));
    expect(saved).toBe(true);
    expect(campaignsApi.importAudit).toHaveBeenCalledTimes(1);
    expect(campaignsApi.importAudit).toHaveBeenCalledWith(
      expect.objectContaining({ importId: 'imp-1', countryCode: '44', save: true }),
    );
  });
});

describe('CampaignDraft.applyCampaign', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('duplicates as a new campaign with the stored list as its audience', () => {
    const { draft } = setup();
    draft.applyCampaign(campaign(), 'duplicate');
    expect(draft.editingId()).toBeNull();
    expect(draft.name()).toBe('Copy of Diwali offer');
    expect(draft.message()).toBe('Hi {name}, 20% off');
    expect(draft.optOutLine()).toBe(true);
    expect(draft.source()).toBe('file');
    expect(draft.validContacts()).toHaveLength(1);
    expect(draft.variables()).toEqual(['name', 'phone', 'city']);
    expect(draft.pacing()).toBe('safe');
    expect(draft.audienceReady()).toBe(true);
    // The line is not doubled on the way back out.
    expect(draft.buildCreate().body).toBe(`Hi {name}, 20% off\n\n${OPT_OUT_TEXT}`);
  });

  it('edits a scheduled campaign at its own wall-clock time', () => {
    const { draft } = setup();
    draft.applyCampaign(
      campaign({
        status: 'scheduled',
        scheduledAt: '2026-11-02T04:30:00.000Z',
        audience: { tags: ['vip'] },
      }),
      'edit',
    );
    expect(draft.editingId()).toBe(7);
    expect(draft.name()).toBe('Diwali offer');
    expect(draft.source()).toBe('contacts');
    expect(draft.contactFilter()).toEqual({ tags: ['vip'] });
    expect(draft.scheduleMode()).toBe('later');
    expect(draft.date()).toBe('2026-11-02');
    expect(draft.time()).toBe('10:00');
  });

  it('round-trips link tracking, versions and the repeat', () => {
    // A QR number never tracks links, so this runs on the sandbox.
    const { draft } = setup('sandbox');
    draft.applyCampaign(
      campaign({
        status: 'scheduled',
        body: `Hi {name}\n\n${OPT_OUT_TEXT}`,
        options: {
          optOutLine: true,
          trackLinks: true,
          variants: [
            { key: 'A', body: `Hi {name}\n\n${OPT_OUT_TEXT}` },
            { key: 'B', body: `Hello {name}\n\n${OPT_OUT_TEXT}` },
          ],
          recurrence: { every: 'month', until: '2027-06-30' },
        },
      }),
      'edit',
    );
    expect(draft.message()).toBe('Hi {name}');
    // The editor has no A/B any more: an old version B comes back as a variation, without its opt-out line.
    expect(draft.variantB()).toBeNull();
    expect(draft.variations()).toEqual(['Hello {name}']);
    expect(draft.trackLinks()).toBe(true);
    expect(draft.repeatEvery()).toBe('month');
    expect(draft.repeatUntil()).toBe('2027-06-30');

    const options = draft.buildCreate().options;
    // Saved back as a variation (the opt-out line added again), no A/B split.
    expect(options?.variants).toBeNull();
    expect(options?.variations).toEqual([`Hello {name}\n\n${OPT_OUT_TEXT}`]);
    expect(options?.recurrence).toEqual({ every: 'month', until: '2027-06-30' });
    expect(options?.trackLinks).toBe(true);
  });

  it('starts from hand-picked contacts', () => {
    const { draft } = setup();
    draft.applyCampaign(campaign({ audience: { ids: [1, 2] } }), 'duplicate');
    expect(draft.source()).toBe('contacts');
    expect(draft.contactFilter()).toEqual({ ids: [1, 2] });
    expect(draft.audienceReady()).toBe(true);
  });

  it('refuses to edit a campaign that has started', () => {
    const { draft } = setup();
    let error = '';
    draft.prefillFrom(7, 'edit').subscribe({ error: (e: Error) => (error = e.message) });
    expect(error).toContain('duplicate it instead');
  });
});

describe('CampaignDraft autosave', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    TestBed.resetTestingModule();
    localStorage.clear();
  });

  it('saves edits per tenant and user, and offers them back after a reload', () => {
    const first = setup().draft;
    first.init();
    first.message.set('Hello there');
    first.optOutLine.set(true);
    TestBed.tick();
    vi.advanceTimersByTime(600);
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').signals.message).toBe('Hello there');

    TestBed.resetTestingModule();
    const second = setup().draft;
    second.init();
    expect(second.savedDraft()?.name).toBe(first.name());
    // Nothing is overwritten while the banner waits for an answer.
    TestBed.tick();
    vi.advanceTimersByTime(600);
    expect(localStorage.getItem(KEY)).not.toBeNull();

    second.restore().subscribe();
    expect(second.savedDraft()).toBeNull();
    expect(second.message()).toBe('Hello there');
    expect(second.optOutLine()).toBe(true);
  });

  it('forgets the draft on Start fresh and once it is sent', () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: 1, signals: { message: 'Old' } }));
    const { draft } = setup();
    draft.init();
    draft.discardSaved();
    expect(localStorage.getItem(KEY)).toBeNull();

    draft.message.set('New');
    TestBed.tick();
    vi.advanceTimersByTime(600);
    expect(localStorage.getItem(KEY)).not.toBeNull();
    draft.result.set({ campaign: campaign(), started: true });
    TestBed.tick();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('follows a sign-in or tenant switch, keeping each one apart', () => {
    const { draft, auth } = setup();
    draft.init();
    draft.message.set('Tenant 3 text');
    TestBed.tick();
    vi.advanceTimersByTime(600);

    // A super admin acts as another tenant: a blank draft, nothing of tenant 3's shown or overwritten.
    auth.tenantId.set(4);
    TestBed.tick();
    expect(draft.message()).toBe(DEFAULT_MESSAGE);
    expect(draft.savedDraft()).toBeNull();
    draft.message.set('Tenant 4 text');
    TestBed.tick();
    vi.advanceTimersByTime(600);
    expect(JSON.parse(localStorage.getItem('wsender.campaignDraft.4.5') ?? '{}').signals.message).toBe(
      'Tenant 4 text',
    );
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').signals.message).toBe('Tenant 3 text');

    // Signed out: nothing kept in memory, nothing written.
    auth.user.set(null);
    TestBed.tick();
    expect(draft.message()).toBe(DEFAULT_MESSAGE);

    // Back as tenant 3: its draft is offered again.
    auth.user.set({ id: 5 });
    auth.tenantId.set(3);
    TestBed.tick();
    expect(draft.savedDraft()).not.toBeNull();
    draft.restore().subscribe();
    expect(draft.message()).toBe('Tenant 3 text');
  });

  it('keeps removed rows through autosave and restore', () => {
    const preview = {
      importId: 'imp-1',
      filename: 'list.csv',
      headers: ['phone'],
      columns: [{ header: 'phone', slug: 'phone' }],
      rows: [['9876543210'], ['9812345678']],
      total: 2,
      truncated: false,
      guess: { phone: 'phone', name: null },
      storageId: 2,
    } as ImportPreview;
    const first = setup().draft;
    first.init();
    first.adoptImport(preview);
    first.excludedRows.set([1]);
    TestBed.tick();
    vi.advanceTimersByTime(600);
    expect(JSON.parse(localStorage.getItem(KEY) ?? '{}').signals.excludedRows).toEqual([1]);

    TestBed.resetTestingModule();
    const second = setup('baileys', [], {
      use: () => of({ preview }) as unknown as ReturnType<StorageApi['use']>,
    }).draft;
    second.init();
    second.restore().subscribe();
    expect(second.preview()?.importId).toBe('imp-1');
    expect(second.excludedRows()).toEqual([1]);
  });

  it('survives storage that throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    const { draft } = setup();
    expect(() => draft.init()).not.toThrow();
    draft.message.set('Still works');
    TestBed.tick();
    expect(() => vi.advanceTimersByTime(600)).not.toThrow();
    vi.restoreAllMocks();
  });
});
