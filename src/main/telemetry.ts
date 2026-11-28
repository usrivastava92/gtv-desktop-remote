import type { AppPreferences } from '../shared/preferences';
import { sanitizeError, validateSafeError, type SafeError } from '../shared/telemetry';

export interface UsageEvent {
  name: 'first_consented_activation' | 'activity_day' | 'provider_used_day';
  family?: 'google_tv' | 'apple_tv' | 'fire_tv';
}
export interface ReportingAdapter<T> {
  send(event: T): void | Promise<void>;
  stop(): void | Promise<void>;
}
export interface UsageSuppression {
  first: boolean;
  day: string;
  families: string[];
}
export interface TelemetryOptions {
  usage?: () => Promise<ReportingAdapter<UsageEvent>>;
  errors?: () => Promise<ReportingAdapter<SafeError>>;
  loadUsage: () => Promise<UsageSuppression | null>;
  saveUsage: (state: UsageSuppression) => Promise<void>;
  now?: () => number;
}
// Zero pre-init backlog, one pending initialization per stream, 10 errors/minute, no retries.
export class TelemetryController {
  private usage: ReportingAdapter<UsageEvent> | null = null;
  private errors: ReportingAdapter<SafeError> | null = null;
  private usageConsent = false;
  private errorConsent = false;
  private usageGeneration = 0;
  private errorGeneration = 0;
  private usageStarting = false;
  private errorStarting = false;
  private suppression: UsageSuppression | null = null;
  private usageWrites = 0;
  private usageDay = Number.NaN;
  private errorWindow = 0;
  private errorCount = 0;
  private readonly now: () => number;
  constructor(private readonly options: TelemetryOptions) {
    this.now = options.now ?? Date.now;
  }
  configure(preferences: Pick<AppPreferences, 'usageReporting' | 'errorReporting'>): void {
    try {
      if (preferences.usageReporting !== this.usageConsent) {
        this.usageConsent = preferences.usageReporting;
        this.usageGeneration++;
        if (!this.usageConsent) {
          this.stop(this.usage);
          this.usage = null;
          this.suppression = null;
        }
      }
      if (preferences.errorReporting !== this.errorConsent) {
        this.errorConsent = preferences.errorReporting;
        this.errorGeneration++;
        this.errorCount = 0;
        if (!this.errorConsent) {
          this.stop(this.errors);
          this.errors = null;
        }
      }
      this.startUsage();
      this.startErrors();
    } catch {
      /* Reporting never changes application outcomes. */
    }
  }
  private startUsage(): void {
    const create = this.options.usage;
    if (!this.usageConsent || this.usage || this.usageStarting || !create) return;
    this.usageStarting = true;
    const generation = this.usageGeneration;
    void Promise.resolve()
      .then(async () => {
        const state = await this.options.loadUsage();
        if (!this.usageConsent || generation !== this.usageGeneration) return;
        const adapter = await create();
        if (generation !== this.usageGeneration) {
          this.stop(adapter);
          return;
        }
        this.suppression = state ?? { first: false, day: '', families: [] };
        this.usageDay = Number.NaN;
        this.usage = adapter;
        this.activity();
      })
      .catch(() => {
        /* Initialization failure intentionally drops reporting. */
      })
      .finally(() => {
        this.usageStarting = false;
        // A consent transition during init may start a fresh generation; failures do not retry.
        if (this.usageConsent && generation !== this.usageGeneration) this.startUsage();
      });
  }
  private startErrors(): void {
    const create = this.options.errors;
    if (!this.errorConsent || this.errors || this.errorStarting || !create) return;
    this.errorStarting = true;
    const generation = this.errorGeneration;
    void Promise.resolve()
      .then(() => create())
      .then((adapter) => {
        if (!this.errorConsent || generation !== this.errorGeneration) this.stop(adapter);
        else this.errors = adapter;
      })
      .catch(() => {
        /* Initialization failure intentionally drops reporting. */
      })
      .finally(() => {
        this.errorStarting = false;
        if (this.errorConsent && generation !== this.errorGeneration) this.startErrors();
      });
  }
  activity(family?: UsageEvent['family']): void {
    try {
      if (!this.usageConsent || !this.usage || !this.suppression || this.usageWrites >= 4) return;
      const state = this.suppression;
      const now = this.now();
      const utcDay = Math.floor(now / 86400000);
      if (utcDay !== this.usageDay) {
        const day = new Date(now).toISOString().slice(0, 10);
        if (state.day !== day) {
          state.day = day;
          state.families = [];
        }
        this.usageDay = utcDay;
      }
      // Repeated successful commands normally stop here without Date/string/event allocations.
      if (
        state.first &&
        state.families.includes('activity') &&
        (!family || state.families.includes(family))
      )
        return;
      const events: UsageEvent[] = [];
      if (!state.first) {
        state.first = true;
        events.push({ name: 'first_consented_activation' });
      }
      if (!state.families.includes('activity')) {
        state.families.push('activity');
        events.push({ name: 'activity_day' });
      }
      if (
        family &&
        ['google_tv', 'apple_tv', 'fire_tv'].includes(family) &&
        !state.families.includes(family)
      ) {
        state.families.push(family);
        events.push({ name: 'provider_used_day', family });
      }
      if (!events.length) return;
      // Persist suppression, never payloads; failed writes fail closed to prevent duplicate storms.
      const generation = this.usageGeneration;
      const snapshot = { ...state, families: [...state.families] };
      this.usageWrites++;
      void Promise.resolve()
        .then(() => this.options.saveUsage(snapshot))
        .then(() => {
          if (!this.usageConsent || generation !== this.usageGeneration || !this.usage) return;
          for (const event of events) this.send(this.usage, event);
        })
        .catch(() => {
          /* Failed suppression writes intentionally lose events. */
        })
        .finally(() => {
          this.usageWrites--;
        });
    } catch {
      /* Clock/storage errors only lose telemetry. */
    }
  }
  error(error: unknown, process: SafeError['process'] = 'main'): void {
    if (!this.errorConsent || !this.errors) return;
    this.report(sanitizeError(error, process));
  }
  report(input: unknown): void {
    try {
      if (!this.errorConsent || !this.errors) return;
      const event = validateSafeError(input);
      if (!event) return;
      const minute = Math.floor(this.now() / 60000);
      if (minute !== this.errorWindow) {
        this.errorWindow = minute;
        this.errorCount = 0;
      }
      if (this.errorCount >= 10) return;
      this.errorCount++;
      this.send(this.errors, event);
    } catch {
      /* Malformed IPC or SDK failures cannot escape. */
    }
  }
  shutdown(): void {
    this.configure({ usageReporting: false, errorReporting: false });
  }
  private send<T>(adapter: ReportingAdapter<T>, event: T): void {
    try {
      void Promise.resolve(adapter.send(event)).catch(() => {
        /* Best-effort delivery has no retries. */
      });
    } catch {
      /* Sync SDK throw. */
    }
  }
  private stop<T>(adapter: ReportingAdapter<T> | null): void {
    try {
      if (adapter)
        void Promise.resolve(adapter.stop()).catch(() => {
          /* Shutdown failure cannot escape. */
        });
    } catch {
      /* Sync shutdown throw. */
    }
  }
}
