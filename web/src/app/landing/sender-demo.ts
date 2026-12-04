import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  signal,
} from '@angular/core';
import { inView } from 'motion';

import { still } from './motion';

/** Who the drawn campaign writes to, in turn; it loops back to the first. */
const PEOPLE: readonly { readonly name: string; readonly initials: string }[] = [
  { name: 'Priya Shah', initials: 'PS' },
  { name: 'Kavya Rao', initials: 'KR' },
  { name: 'Arjun Nair', initials: 'AN' },
  { name: 'Meera Iyer', initials: 'MI' },
  { name: 'Rohan Mehta', initials: 'RM' },
  { name: 'Sana Khan', initials: 'SK' },
];
/** The drawn campaign's size, and how far it has got when the drawing first shows. */
const TOTAL = 1240;
const START = 520;

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * Wuzie Sender at work, drawn: the chat opens, the message goes into the box letter by letter, it is sent, the
 * panel's counts tick on, a gap counts down, and the next person's chat comes to the top. It runs only while on
 * screen; with reduced motion it is one still frame, the message typed and waiting.
 * The gap counts down faster than real seconds: it shows the rhythm, not the speed (set by the super admin).
 */
@Component({
  selector: 'app-sender-demo',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './sender-demo.html',
  styleUrl: './sender-demo.scss',
})
export class SenderDemo {
  protected readonly total = TOTAL;
  private readonly at = signal(0);
  protected readonly person = computed(() => PEOPLE[this.at() % PEOPLE.length]);
  /** The open chat first, then the two written to before it. */
  protected readonly chats = computed(() =>
    [0, 1, 2].map((back) => PEOPLE[(this.at() - back + PEOPLE.length * 100) % PEOPLE.length]),
  );
  protected readonly typed = signal('');
  /** The open chat's message has gone. */
  protected readonly sent = signal(false);
  protected readonly done = signal(START);
  /** Seconds left in the gap before the next person; 0 while a message is on its way. */
  protected readonly next = signal(0);

  constructor() {
    const el = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      if (still()) {
        this.typed.set(this.text(this.person()));
        return;
      }
      // Each time it comes on screen a new run starts; leaving it (or the page) ends that run.
      let run = 0;
      const stop = inView(
        el,
        () => {
          const id = ++run;
          void this.loop(() => id === run);
          return () => void run++;
        },
        { amount: 0.4 },
      );
      destroyRef.onDestroy(() => {
        run++;
        stop();
      });
    });
  }

  protected text(p: { readonly name: string }): string {
    return `Hi ${p.name.split(' ')[0]}, our Diwali sale starts Friday!`;
  }

  private async loop(live: () => boolean): Promise<void> {
    // Back on screen after this chat's message went: carry on with the next person.
    if (this.sent()) this.at.update((i) => i + 1);
    while (live()) {
      const message = this.text(this.person());
      this.sent.set(false);
      this.next.set(0);
      this.typed.set('');
      await wait(600);
      for (let k = 1; k <= message.length && live(); k++) {
        this.typed.set(message.slice(0, k));
        await wait(32);
      }
      if (!live()) return;
      await wait(350);
      this.typed.set('');
      this.sent.set(true);
      this.done.update((n) => n + 1);
      for (let s = 6; s > 0 && live(); s--) {
        this.next.set(s);
        await wait(450);
      }
      if (!live()) return;
      this.at.update((i) => i + 1);
    }
  }
}
