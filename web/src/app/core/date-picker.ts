/**
 * The pop-up of every date and time field, in the app's theme. The browser's own (Chrome's blue, the OS look) cannot
 * be styled, so on screens with a mouse or trackpad a click on <input type="date | datetime-local | month | time">
 * opens this one, and the native icon (with its pop-up) is switched off there (styles.scss, "Date and time fields").
 * Typing still works. A pick writes the value and fires input + change, as typing does, so [value] with
 * (input)/(change) and ngModel all follow without a change in any component. Touch screens keep the phone's picker.
 *
 * Keyboard: Alt+Down (or F4) in the field opens it on the chosen day; arrows move a day or a week, PageUp/PageDown a
 * month (a year for months), Home/End to the week's ends, Enter picks, Escape closes back to the field.
 * A datetime-local field takes the day here and keeps its typed time (09:00 when it has none).
 */

const TYPES = new Set(['date', 'datetime-local', 'month', 'time']);
const TIME_STEP_MIN = 15; // the time list's spacing; any other minute is typed

const pad = (n: number): string => String(n).padStart(2, '0');
const dayIso = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const monthIso = (y: number, m: number): string => `${y}-${pad(m + 1)}`;
const parseDay = (value: string): Date | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
};
const parseMonth = (value: string): Date | null => {
  const m = /^(\d{4})-(\d{2})/.exec(value);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, 1) : null;
};

/** The locale's first day of the week, as Date.getDay() counts it (0 = Sunday). */
function firstWeekday(locale: string): number {
  try {
    const l = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    return ((l.getWeekInfo?.() ?? l.weekInfo)?.firstDay ?? 1) % 7;
  } catch {
    return 1;
  }
}

/** Starts the picker for the whole page; returns its teardown. */
export function installDatePicker(doc: Document = document): () => void {
  const win = doc.defaultView ?? window;
  const fine = win.matchMedia('(pointer: fine)');
  const locale = win.navigator.language || 'en';
  const firstDay = firstWeekday(locale);
  const fmt = {
    title: new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' }),
    weekday: new Intl.DateTimeFormat(locale, { weekday: 'short' }),
    full: new Intl.DateTimeFormat(locale, { dateStyle: 'full' }),
    month: new Intl.DateTimeFormat(locale, { month: 'short' }),
    monthFull: new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' }),
    time: new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }),
  };

  const pop = doc.createElement('div');
  pop.className = 'dp';
  pop.setAttribute('role', 'dialog');
  pop.hidden = true;
  doc.body.append(pop);

  let field: HTMLInputElement | null = null;
  let view = new Date(); // the month shown (its year, for a month field)
  let focus = new Date(); // the day (or month) the keyboard is on

  const isField = (t: EventTarget | null): t is HTMLInputElement =>
    t instanceof HTMLInputElement && TYPES.has(t.type) && !t.disabled && !t.readOnly;
  const kind = (): string => field?.type ?? 'date';
  const bounds = (): { min: string; max: string } => ({
    min: (field?.min ?? '').slice(0, kind() === 'month' ? 7 : kind() === 'time' ? 5 : 10),
    max: (field?.max ?? '').slice(0, kind() === 'month' ? 7 : kind() === 'time' ? 5 : 10),
  });
  const inRange = (value: string): boolean => {
    const { min, max } = bounds();
    return (!min || value >= min) && (!max || value <= max);
  };
  const chosen = (): string => {
    const value = field?.value ?? '';
    return kind() === 'month' ? value.slice(0, 7) : kind() === 'time' ? value.slice(0, 5) : value.slice(0, 10);
  };

  // ------------------------------------------------------------------ render --
  function render(): void {
    if (kind() === 'time') return renderTimes();
    const months = kind() === 'month';
    const y = view.getFullYear();
    const m = view.getMonth();
    const title = months ? String(y) : fmt.title.format(new Date(y, m, 1));
    pop.setAttribute('aria-label', months ? 'Choose a month' : 'Choose a date');
    const head = `<div class="dp-head">
        <button type="button" class="dp-nav" data-act="prev" aria-label="${months ? 'Previous year' : 'Previous month'}"><i class="ti ti-chevron-left" aria-hidden="true"></i></button>
        <span class="dp-title" aria-live="polite">${title}</span>
        <button type="button" class="dp-nav" data-act="next" aria-label="${months ? 'Next year' : 'Next month'}"><i class="ti ti-chevron-right" aria-hidden="true"></i></button>
      </div>`;
    const today = months ? monthIso(new Date().getFullYear(), new Date().getMonth()) : dayIso(new Date());
    const picked = chosen();
    const focused = months ? monthIso(focus.getFullYear(), focus.getMonth()) : dayIso(focus);
    let body: string;
    if (months) {
      body = '<div class="dp-months">';
      for (let i = 0; i < 12; i += 1) {
        const value = monthIso(y, i);
        body += cell(value, fmt.month.format(new Date(y, i, 1)), fmt.monthFull.format(new Date(y, i, 1)), { today, picked, focused, out: false });
      }
      body += '</div>';
    } else {
      body = '<div class="dp-grid" role="grid"><div class="dp-week" role="row">';
      for (let i = 0; i < 7; i += 1) {
        const day = new Date(2024, 0, 7 + ((firstDay + i) % 7)); // 7 Jan 2024 was a Sunday
        body += `<span role="columnheader">${fmt.weekday.format(day)}</span>`;
      }
      body += '</div>';
      const start = new Date(y, m, 1 - ((new Date(y, m, 1).getDay() - firstDay + 7) % 7));
      for (let w = 0; w < 6; w += 1) {
        body += '<div class="dp-week" role="row">';
        for (let d = 0; d < 7; d += 1) {
          const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + w * 7 + d);
          const value = dayIso(date);
          body += cell(value, String(date.getDate()), fmt.full.format(date), { today, picked, focused, out: date.getMonth() !== m });
        }
        body += '</div>';
      }
      body += '</div>';
    }
    const foot = `<div class="dp-foot">
        <button type="button" class="dp-link" data-act="clear">Clear</button>
        <button type="button" class="dp-link" data-act="today">${months ? 'This month' : 'Today'}</button>
      </div>`;
    pop.innerHTML = head + body + foot;
  }

  function cell(value: string, text: string, label: string, s: { today: string; picked: string; focused: string; out: boolean }): string {
    const cls = ['dp-cell', s.out && 'is-out', value === s.today && 'is-today', value === s.picked && 'is-picked'].filter(Boolean).join(' ');
    const disabled = inRange(value) ? '' : ' disabled';
    return `<button type="button" class="${cls}" role="gridcell" data-value="${value}" aria-label="${label}"`
      + ` aria-selected="${value === s.picked}" tabindex="${value === s.focused ? 0 : -1}"${disabled}>${text}</button>`;
  }

  /** A time field: every TIME_STEP_MIN minutes of the day in the locale's clock, the chosen one marked. */
  function renderTimes(): void {
    pop.setAttribute('aria-label', 'Choose a time');
    const picked = chosen();
    const step = TIME_STEP_MIN;
    const near = picked || `${pad(new Date().getHours())}:00`;
    let list = '<div class="dp-times" role="listbox">';
    for (let t = 0; t < 24 * 60; t += step) {
      const value = `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
      const text = fmt.time.format(new Date(2024, 0, 1, Math.floor(t / 60), t % 60));
      const disabled = inRange(value) ? '' : ' disabled';
      list += `<button type="button" class="dp-time${value === picked ? ' is-picked' : ''}" role="option" data-value="${value}"`
        + ` aria-selected="${value === picked}" tabindex="${value === roundDown(near, step) ? 0 : -1}"${disabled}>${text}</button>`;
    }
    pop.innerHTML = `${list}</div>`;
  }
  const roundDown = (hhmm: string, step: number): string => {
    const [h, m] = hhmm.split(':').map(Number);
    const t = Math.floor(((h || 0) * 60 + (m || 0)) / step) * step;
    return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
  };

  // ---------------------------------------------------------- open and close --
  function open(input: HTMLInputElement, keyboard: boolean): void {
    if (field && field !== input) close(false);
    field = input;
    const months = kind() === 'month';
    const value = chosen();
    const start = (months ? parseMonth(value) : parseDay(value)) ?? new Date();
    view = new Date(start.getFullYear(), start.getMonth(), 1);
    focus = start;
    render();
    pop.hidden = false;
    field.setAttribute('aria-expanded', 'true');
    place();
    if (kind() === 'time') scrollToPicked();
    if (keyboard) focusActive();
    doc.addEventListener('pointerdown', outside, true);
    doc.addEventListener('scroll', onScroll, true);
    win.addEventListener('resize', place);
  }

  function close(refocus: boolean): void {
    if (!field) return;
    const was = field;
    field = null;
    pop.hidden = true;
    pop.innerHTML = '';
    was.setAttribute('aria-expanded', 'false');
    doc.removeEventListener('pointerdown', outside, true);
    doc.removeEventListener('scroll', onScroll, true);
    win.removeEventListener('resize', place);
    if (refocus) was.focus();
  }

  /** Under the field, or above it when the screen has no room below; always inside the window. */
  function place(): void {
    if (!field) return;
    const r = field.getBoundingClientRect();
    const w = pop.offsetWidth;
    const h = pop.offsetHeight;
    const below = r.bottom + 6 + h <= win.innerHeight || r.top - 6 - h < 0;
    pop.style.top = `${Math.round(below ? r.bottom + 6 : r.top - 6 - h)}px`;
    pop.style.left = `${Math.round(Math.min(Math.max(8, r.left), win.innerWidth - w - 8))}px`;
  }

  function onScroll(event: Event): void {
    if (!field || pop.contains(event.target as Node)) return;
    const r = field.getBoundingClientRect();
    if (r.bottom < 0 || r.top > win.innerHeight) close(false);
    else place();
  }

  function outside(event: PointerEvent): void {
    const target = event.target as Node;
    if (field && !pop.contains(target) && target !== field) close(false);
  }

  const focusActive = (): void => (pop.querySelector<HTMLButtonElement>('[tabindex="0"]') ?? pop.querySelector<HTMLButtonElement>('.dp-cell, .dp-time'))?.focus();
  const scrollToPicked = (): void => {
    const target = pop.querySelector<HTMLElement>('.dp-time[tabindex="0"]');
    const list = pop.querySelector<HTMLElement>('.dp-times');
    if (target && list) list.scrollTop = target.offsetTop - list.clientHeight / 2 + target.clientHeight / 2;
  };

  // -------------------------------------------------------------------- pick --
  function write(value: string): void {
    if (!field) return;
    const input = field;
    let next = value;
    if (value && input.type === 'datetime-local') next = `${value}T${(input.value.split('T')[1] || '09:00').slice(0, 5)}`;
    input.value = next;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    close(true);
  }

  function shift(by: number, unit: 'day' | 'month'): void {
    const months = kind() === 'month';
    const next = new Date(focus);
    if (months) next.setMonth(next.getMonth() + (unit === 'month' ? by * 12 : by));
    else if (unit === 'month') next.setMonth(next.getMonth() + by);
    else next.setDate(next.getDate() + by);
    focus = next;
    if (months ? next.getFullYear() !== view.getFullYear() : next.getMonth() !== view.getMonth() || next.getFullYear() !== view.getFullYear()) {
      view = new Date(next.getFullYear(), months ? 0 : next.getMonth(), 1);
    }
    render();
    focusActive();
  }

  // ------------------------------------------------------------------ events --
  pop.addEventListener('mousedown', (event) => {
    // A press on the panel's own text must not take the focus out of the field (which would close it).
    if (!(event.target as Element).closest('button')) event.preventDefault();
  });
  pop.addEventListener('click', (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button');
    if (!button || button.disabled || !field) return;
    const act = button.dataset['act'];
    const months = kind() === 'month';
    if (act === 'prev' || act === 'next') {
      const by = act === 'prev' ? -1 : 1;
      view = months ? new Date(view.getFullYear() + by, 0, 1) : new Date(view.getFullYear(), view.getMonth() + by, 1);
      focus = months ? new Date(view.getFullYear(), focus.getMonth(), 1) : new Date(view);
      render();
      pop.querySelector<HTMLButtonElement>(`[data-act="${act}"]`)?.focus();
    } else if (act === 'clear') {
      write('');
    } else if (act === 'today') {
      const now = new Date();
      const value = months ? monthIso(now.getFullYear(), now.getMonth()) : dayIso(now);
      if (inRange(value)) write(value);
    } else if (button.dataset['value']) {
      write(button.dataset['value']);
    }
  });
  pop.addEventListener('keydown', (event) => {
    if (!field) return;
    const time = kind() === 'time';
    const months = kind() === 'month';
    const moves: Record<string, () => void> = time
      ? {
          ArrowDown: () => step(1),
          ArrowUp: () => step(-1),
        }
      : {
          ArrowLeft: () => shift(-1, 'day'),
          ArrowRight: () => shift(1, 'day'),
          ArrowUp: () => shift(months ? -3 : -7, 'day'),
          ArrowDown: () => shift(months ? 3 : 7, 'day'),
          PageUp: () => shift(-1, 'month'),
          PageDown: () => shift(1, 'month'),
          Home: () => shift(months ? -focus.getMonth() : -((focus.getDay() - firstDay + 7) % 7), 'day'),
          End: () => shift(months ? 11 - focus.getMonth() : 6 - ((focus.getDay() - firstDay + 7) % 7), 'day'),
        };
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    } else if (moves[event.key]) {
      event.preventDefault();
      moves[event.key]();
    }
  });
  /** The time list: the focus walks the options (the browser keeps them focusable buttons). */
  function step(by: number): void {
    const items = [...pop.querySelectorAll<HTMLButtonElement>('.dp-time:not([disabled])')];
    const at = items.indexOf(doc.activeElement as HTMLButtonElement);
    const next = items[Math.min(items.length - 1, Math.max(0, at + by))];
    for (const item of items) item.tabIndex = item === next ? 0 : -1;
    next?.focus();
  }
  /**
   * Closes once the focus has really left the field and the panel. Checked a beat later, not from the event: a key
   * that moves the day redraws the panel, and the browser reports the old (removed) button losing focus to nothing.
   */
  const leaveSoon = (): void => {
    win.setTimeout(() => {
      const at = doc.activeElement;
      if (field && at !== field && !pop.contains(at)) close(false);
    });
  };
  pop.addEventListener('focusout', leaveSoon);

  const onClick = (event: MouseEvent): void => {
    if (!fine.matches || !isField(event.target)) return;
    event.preventDefault(); // the browser's own pop-up, where its icon would still open it
    if (field !== event.target) open(event.target, false);
  };
  const onKey = (event: KeyboardEvent): void => {
    if (!fine.matches || !isField(event.target)) return;
    if ((event.altKey && event.key === 'ArrowDown') || event.key === 'F4') {
      event.preventDefault();
      open(event.target, true);
    } else if (event.key === 'Escape' && field === event.target) {
      event.preventDefault();
      close(false);
    }
  };
  // Typed into the field while open: the panel follows.
  const onInput = (event: Event): void => {
    if (!field || event.target !== field || kind() === 'time') return;
    const value = chosen();
    const start = kind() === 'month' ? parseMonth(value) : parseDay(value);
    if (!start) return;
    view = new Date(start.getFullYear(), kind() === 'month' ? 0 : start.getMonth(), 1);
    focus = start;
    render();
  };
  const onFocusOut = (event: FocusEvent): void => {
    if (field && event.target === field) leaveSoon();
  };

  doc.addEventListener('click', onClick, true);
  doc.addEventListener('keydown', onKey, true);
  doc.addEventListener('input', onInput, true);
  doc.addEventListener('focusout', onFocusOut, true);
  return () => {
    close(false);
    doc.removeEventListener('click', onClick, true);
    doc.removeEventListener('keydown', onKey, true);
    doc.removeEventListener('input', onInput, true);
    doc.removeEventListener('focusout', onFocusOut, true);
    pop.remove();
  };
}
