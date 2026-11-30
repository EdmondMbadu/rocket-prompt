import { CommonModule } from '@angular/common';
import { Component, DestroyRef, computed, inject, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { Router, RouterLink } from '@angular/router';
import type {
  WeeklyEmailCopy,
  WeeklyEmailEdition,
  WeeklyEmailFeature,
  WeeklyEmailRecipient,
  WeeklyEmailSettings,
  WeeklyEmailWorkspace,
} from '../../models/weekly-email.model';
import { WeeklyEmailService } from '../../services/weekly-email.service';
import { AuthService } from '../../services/auth.service';

@Component({
  selector: 'app-admin-weekly-email',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './admin-weekly-email.component.html',
  styleUrl: './admin-weekly-email.component.css',
})
export class AdminWeeklyEmailComponent {
  private readonly service = inject(WeeklyEmailService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly auth = inject(AuthService);
  private readonly destroyRef = inject(DestroyRef);
  readonly router = inject(Router);
  readonly openManual = output<void>();
  readonly workspace = signal<WeeklyEmailWorkspace | null>(null);
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  readonly tab = signal<'edition' | 'planner' | 'settings' | 'history'>('edition');
  readonly selectedId = signal('');
  readonly previewHtml = signal<SafeHtml | null>(null);
  readonly previewText = signal('');
  readonly previewError = signal('');
  readonly previewLoading = signal(false);
  readonly mobilePreview = signal(false);
  readonly fullPreview = signal(false);
  readonly textPreview = signal(false);
  readonly recipientType = signal<'creator' | 'new'>('creator');
  readonly featureSearch = signal('');
  readonly recipients = signal<WeeklyEmailRecipient[]>([]);
  readonly recipientsEdition = signal('');
  readonly dirty = signal(false);
  readonly settingsDirty = signal(false);
  readonly setupChecks = computed(
    () =>
      this.workspace()?.setup.checks || [
        {
          id: 'backend',
          label: 'Update the weekly-email backend',
          complete: false,
          help: 'Deploy the latest weekly-email functions and refresh to load the setup checklist and guided connection.',
          section: 'sender' as const,
        },
      ],
  );
  readonly missingSetup = computed(() => this.setupChecks().filter((check) => !check.complete));
  readonly selectedEdition = computed(
    () => this.workspace()?.editions.find((e) => e.id === this.selectedId()) || null,
  );
  readonly nextEdition = computed(
    () =>
      this.workspace()?.editions.find(
        (e) =>
          e.scheduledAt > Date.now() &&
          !['skipped', 'cancelled', 'missed', 'sent'].includes(e.status),
      ) || null,
  );
  readonly upcoming = computed(
    () => this.workspace()?.editions.filter((e) => e.scheduledAt > Date.now()) || [],
  );
  readonly history = computed(() =>
    [
      ...(this.workspace()?.editions.filter(
        (e) =>
          e.scheduledAt <= Date.now() ||
          ['sent', 'needs-attention', 'missed', 'cancelled'].includes(e.status),
      ) || []),
    ].reverse(),
  );
  readonly featureType = signal<'prompt' | 'collection'>('prompt');
  readonly source = signal<'auto' | 'manual'>('auto');
  readonly featureId = signal('');
  readonly selectedFeature = computed(() => {
    if (!this.featureId()) return null;
    return (
      this.workspace()?.features.find(
        (f) => f.id === this.featureId() && f.type === this.featureType(),
      ) ||
      (this.selectedEdition()?.feature?.id === this.featureId() &&
      this.selectedEdition()?.feature?.type === this.featureType()
        ? this.selectedEdition()!.feature
        : null)
    );
  });
  readonly features = computed(() => {
    const term = this.featureSearch().toLowerCase().trim();
    return (
      this.workspace()
        ?.features.filter(
          (f) =>
            f.type === this.featureType() &&
            (!term || `${f.title} ${f.tag} ${f.author} ${f.url}`.toLowerCase().includes(term)),
        )
        .slice(0, 100) || []
    );
  });
  copy: WeeklyEmailCopy = { subject: '', preheader: '', introduction: '', challenge: '' };
  settings: WeeklyEmailSettings | null = null;
  testEmail = '';
  rescheduleAt = '';
  private timer?: ReturnType<typeof setTimeout>;
  private requestVersion = 0;
  private refreshTimer?: ReturnType<typeof setInterval>;
  private destroyed = false;
  readonly days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  readonly timezones = [
    'America/Los_Angeles',
    'America/Denver',
    'America/Chicago',
    'America/New_York',
    'Europe/London',
    'Europe/Paris',
    'Africa/Kinshasa',
    'Asia/Kolkata',
    'Asia/Tokyo',
    'Australia/Sydney',
    'UTC',
  ];

  constructor() {
    this.testEmail = this.auth.currentUser?.email || '';
    void this.load();
    this.refreshTimer = setInterval(() => {
      if (
        !this.dirty() &&
        !this.settingsDirty() &&
        !this.busy() &&
        !this.loading() &&
        !this.destroyed
      )
        void this.load(false);
    }, 60000);
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      clearTimeout(this.timer);
      clearInterval(this.refreshTimer);
      this.requestVersion++;
    });
  }
  async load(showLoading = true): Promise<void> {
    if (showLoading) this.loading.set(true);
    try {
      const data = await this.service.workspace();
      if (this.destroyed) return;
      this.workspace.set(data);
      if (!this.settingsDirty()) this.settings = { ...data.settings };
      const current = data.editions.find((e) => e.id === this.selectedId());
      const next =
        current ||
        data.editions.find((e) => e.scheduledAt > Date.now()) ||
        data.editions[data.editions.length - 1];
      if (next && !this.dirty()) this.setEdition(next);
      this.error.set('');
    } catch (error) {
      if (showLoading)
        this.error.set(
          this.message(
            error,
            'Could not load weekly emails. Deploy the new weekly-email functions, then refresh. Manual campaigns remain available.',
          ),
        );
    } finally {
      this.loading.set(false);
    }
  }
  message(error: unknown, fallback: string): string {
    const e = error as { code?: string; message?: string };
    if (
      ['functions/not-found', 'functions/unavailable', 'functions/internal'].includes(e?.code || '')
    )
      return fallback;
    return e?.message || fallback;
  }
  formatDate(value: number, timezone?: string, withTime = true): string {
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone: timezone || this.workspace()?.settings.timezone || 'America/Los_Angeles',
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        ...(withTime
          ? ({ hour: 'numeric', minute: '2-digit', timeZoneName: 'short' } as const)
          : {}),
      }).format(new Date(value));
    } catch {
      return 'Invalid schedule';
    }
  }
  isEditable(edition = this.selectedEdition()): boolean {
    return (
      !!edition &&
      edition.scheduledAt - Date.now() > 15 * 60000 &&
      ['draft', 'ready', 'held', 'skipped'].includes(edition.status)
    );
  }
  canReschedule(edition = this.selectedEdition()): boolean {
    return (
      !!edition &&
      !edition.audienceFrozen &&
      ['draft', 'ready', 'held', 'skipped'].includes(edition.status)
    );
  }
  label(status: string): string {
    return (
      (
        {
          draft: 'Preparing',
          ready: 'Ready',
          held: 'Needs attention',
          locked: 'Content locked',
          sending: 'Dispatching',
          sent: 'Dispatch complete',
          'needs-attention': 'Delivery needs attention',
          skipped: 'Skipped',
          missed: 'Missed window',
          cancelled: 'Cancelled',
        } as Record<string, string>
      )[status] || status
    );
  }
  count(edition: WeeklyEmailEdition, key: string): number {
    return edition.counts?.[key] || 0;
  }
  actionCount(edition: WeeklyEmailEdition, key: string): number {
    return edition.actions?.[key] || 0;
  }
  private setEdition(edition: WeeklyEmailEdition): void {
    this.selectedId.set(edition.id);
    this.featureType.set(edition.type);
    this.source.set(edition.source);
    this.featureId.set(edition.featureId);
    this.copy = edition.copy
      ? { ...edition.copy }
      : { subject: '', preheader: '', introduction: '', challenge: '' };
    this.dirty.set(false);
    this.featureSearch.set('');
    this.rescheduleAt = '';
    this.queuePreview();
  }
  editEdition(edition: WeeklyEmailEdition): boolean {
    if (this.dirty() && !window.confirm('Discard unsaved changes to this edition?')) return false;
    this.setEdition(edition);
    this.tab.set('edition');
    this.notice.set('');
    return true;
  }
  async retryEdition(edition: WeeklyEmailEdition): Promise<void> {
    if (this.editEdition(edition)) await this.saveEdition('retry');
  }
  private automaticFeature(type: 'prompt' | 'collection'): WeeklyEmailFeature | undefined {
    const edition = this.selectedEdition();
    const reserved = new Set(
      this.upcoming()
        .filter(
          (e) =>
            e.id !== edition?.id &&
            e.scheduledAt < (edition?.scheduledAt || 0) &&
            e.status !== 'skipped',
        )
        .flatMap((e) => (e.feature ? [e.feature.id, ...e.feature.promptIds] : [])),
    );
    return this.workspace()?.features.find(
      (f) =>
        f.type === type &&
        f.automaticEligible &&
        !reserved.has(f.id) &&
        !f.promptIds.some((id) => reserved.has(id)),
    );
  }
  changeType(type: 'prompt' | 'collection'): void {
    this.featureType.set(type);
    const feature = this.automaticFeature(type);
    this.featureId.set(feature?.id || '');
    if (feature) this.applyFeatureCopy(feature);
    this.changed();
  }
  changeSource(source: 'auto' | 'manual'): void {
    this.source.set(source);
    if (source === 'auto') {
      const feature = this.automaticFeature(this.featureType());
      this.featureId.set(feature?.id || '');
      if (feature) this.applyFeatureCopy(feature);
    }
    this.changed();
  }
  selectFeature(id: string): void {
    this.featureId.set(id);
    this.source.set('manual');
    const feature = this.selectedFeature();
    if (feature) this.applyFeatureCopy(feature);
    this.changed();
  }
  private applyFeatureCopy(feature: WeeklyEmailFeature): void {
    this.copy = {
      headline: feature.title.slice(0, 120),
      subject:
        `${feature.type === 'prompt' ? 'Try this prompt' : 'Explore this collection'}: ${feature.title}`.slice(
          0,
          150,
        ),
      preheader:
        feature.description.slice(0, 180) ||
        'One useful idea. A reason to try it. An invitation to make it yours.',
      introduction:
        feature.description ||
        `This week, explore “${feature.title}”. Start with one prompt, adapt it to your work, and see what you can create.`,
      challenge:
        feature.type === 'prompt'
          ? 'Change one instruction to fit your work. Save your version on RocketPrompt.'
          : 'Create a prompt for the one step your own workflow is missing.',
    };
  }
  changed(): void {
    this.dirty.set(true);
    this.notice.set('');
    this.queuePreview();
  }
  queuePreview(): void {
    clearTimeout(this.timer);
    this.requestVersion++;
    // Invalidate immediately: a response for an earlier edit must never overwrite the preview.
    this.previewHtml.set(null);
    this.previewLoading.set(false);
    this.previewError.set('');
    this.timer = setTimeout(() => void this.refreshPreview(), 450);
  }
  async refreshPreview(): Promise<void> {
    const edition = this.selectedEdition();
    if (
      !edition ||
      !this.featureId() ||
      !this.copy.subject.trim() ||
      !this.copy.preheader.trim() ||
      !this.copy.introduction.trim() ||
      !this.copy.challenge.trim()
    ) {
      this.previewError.set('Choose a feature and complete the email fields to preview.');
      return;
    }
    const version = ++this.requestVersion;
    this.previewLoading.set(true);
    try {
      const result = await this.service.preview({
        editionId: edition.id,
        type: this.featureType(),
        featureId: this.featureId(),
        copy: { ...this.copy },
        hasPrompts: this.recipientType() === 'creator',
      });
      if (version !== this.requestVersion || this.destroyed) return;
      // Only trust the authenticated server renderer; all editorial/feature text is escaped there.
      // The iframe has no script or same-origin permissions.
      this.previewHtml.set(this.sanitizer.bypassSecurityTrustHtml(result.html));
      this.previewText.set(result.text);
      this.previewError.set('');
    } catch (error) {
      if (version === this.requestVersion)
        this.previewError.set(
          this.message(
            error,
            'Could not render this edition. Verify that the weekly-email functions are deployed.',
          ),
        );
    } finally {
      if (version === this.requestVersion) this.previewLoading.set(false);
    }
  }
  async saveEdition(action = 'save'): Promise<void> {
    const edition = this.selectedEdition();
    if (!edition || this.busy()) return;
    if (
      action === 'skip' &&
      !window.confirm(
        `Skip only the ${this.formatDate(edition.scheduledAt, edition.timezone)} edition? Future weeks stay scheduled.`,
      )
    )
      return;
    if (
      action === 'reopen' &&
      !window.confirm(
        'Reopen this edition and pause automation? You will need to reschedule it before editing.',
      )
    )
      return;
    if (
      action === 'retry' &&
      !window.confirm(
        'Retry only confirmed rate-limit rejections within the send window? Accepted and uncertain submissions will not be resent.',
      )
    )
      return;
    let scheduledAt: number | undefined;
    if (action === 'reschedule') {
      scheduledAt = Date.parse(this.rescheduleAt);
      if (!Number.isFinite(scheduledAt)) {
        this.error.set('Choose a new date and time. This field uses your computer’s timezone.');
        return;
      }
    }
    this.busy.set(true);
    this.error.set('');
    try {
      await this.service.saveEdition({
        editionId: edition.id,
        revision: edition.revision,
        action,
        type: this.featureType(),
        source: this.source(),
        featureId: this.featureId(),
        copy: { ...this.copy },
        ...(scheduledAt ? { scheduledAt } : {}),
      });
      this.dirty.set(false);
      await this.load(false);
      this.notice.set(
        action === 'save'
          ? 'Edition saved. Preview and test sends now use this saved version.'
          : 'Edition updated.',
      );
    } catch (error) {
      this.error.set(this.message(error, 'Could not update this edition.'));
    } finally {
      this.busy.set(false);
    }
  }
  audiencePreviewCount(): number {
    const audience = this.workspace()?.audience;
    if (!audience) return 0;
    return this.settings?.audienceMode === 'all-users'
      ? (audience.allUsersEligible ?? 0)
      : (audience.subscriberEligible ?? audience.eligible);
  }
  async saveSettings(enable?: boolean): Promise<void> {
    if (!this.settings || this.busy()) return;
    const next = { ...this.settings, ...(enable !== undefined ? { enabled: enable } : {}) };
    if (next.enabled && !this.workspace()?.settings.enabled && this.missingSetup().length) {
      this.tab.set('settings');
      this.error.set(
        `Automation is still paused. Complete the setup checklist: ${this.missingSetup()
          .map((check) => check.label)
          .join('; ')}.`,
      );
      return;
    }
    if (
      next.enabled &&
      !this.workspace()?.settings.enabled &&
      !window.confirm(
        `Enable weekly emails for ${this.workspace()?.audience.eligible || 0} eligible recipients (${next.audienceMode === 'all-users' ? 'all eligible users' : 'weekly subscribers only'})? Schedule: every ${this.days[next.dayOfWeek]} at ${next.time} in ${next.timezone}. Emails will send automatically without weekly confirmation.`,
      )
    )
      return;
    this.busy.set(true);
    this.error.set('');
    try {
      await this.service.saveSettings(next);
      this.settingsDirty.set(false);
      await this.load(false);
      this.notice.set(
        next.enabled
          ? 'Weekly automation is enabled. Pending editions follow the saved schedule.'
          : 'Settings saved. Automation is paused; no new deliveries will be submitted.',
      );
    } catch (error) {
      this.error.set(this.message(error, 'Could not save weekly settings.'));
      if (next.enabled) this.tab.set('settings');
    } finally {
      this.busy.set(false);
    }
  }
  async toggleAutomation(): Promise<void> {
    if (this.settingsDirty()) {
      this.tab.set('settings');
      this.error.set('Save or discard your settings changes before changing automation status.');
      return;
    }
    await this.saveSettings(!this.workspace()?.settings.enabled);
  }
  async sendTest(): Promise<void> {
    const edition = this.selectedEdition();
    if (!edition || this.busy()) return;
    if (
      this.settingsDirty() ||
      this.setupChecks().some((check) => check.id === 'sender' && !check.complete)
    ) {
      this.tab.set('settings');
      this.error.set(
        'Save your sender settings before sending a test. Use guided setup to connect signed delivery events too.',
      );
      return;
    }
    if (this.dirty()) {
      this.error.set(
        'Save your edition before sending a test so the preview and sent email match.',
      );
      return;
    }
    this.busy.set(true);
    this.error.set('');
    try {
      const result = await this.service.test(edition.id, this.testEmail.trim());
      this.notice.set(result.message);
      await this.load(false);
    } catch (error) {
      this.error.set(this.message(error, 'Could not send the test email.'));
    } finally {
      this.busy.set(false);
    }
  }
  async connectProvider(): Promise<void> {
    if (!this.settings || this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.notice.set('');
    try {
      const result = await this.service.configureProvider({ ...this.settings });
      this.settingsDirty.set(false);
      await this.load(false);
      this.notice.set(result.message);
    } catch (error) {
      // A provider failure may happen after settings were saved. Reload revisions
      // without discarding the admin's unsaved form, so retry never overwrites edits.
      const data = await this.service.workspace().catch(() => null);
      if (data) {
        this.workspace.set(data);
        if ((error as { details?: { settingsSaved?: boolean } }).details?.settingsSaved) {
          this.settings = { ...data.settings };
          this.settingsDirty.set(false);
        } else {
          this.settings = { ...this.settings, revision: data.settings.revision };
          this.settingsDirty.set(true);
        }
      }
      this.error.set(
        this.message(
          error,
          'Could not connect SendGrid. Check the manual setup instructions below.',
        ),
      );
    } finally {
      this.busy.set(false);
    }
  }
  async inspectRecipients(edition: WeeklyEmailEdition): Promise<void> {
    this.busy.set(true);
    this.error.set('');
    try {
      const result = await this.service.recipients(edition.id);
      this.recipients.set(result.recipients);
      this.recipientsEdition.set(this.formatDate(edition.scheduledAt, edition.timezone));
    } catch (error) {
      this.error.set(this.message(error, 'Could not load delivery details.'));
    } finally {
      this.busy.set(false);
    }
  }
  discardSettings(): void {
    this.settings = this.workspace() ? { ...this.workspace()!.settings } : null;
    this.settingsDirty.set(false);
  }
  openLegacy(): void {
    if (
      this.dirty() &&
      !window.confirm('Discard unsaved weekly edition changes and open manual campaigns?')
    )
      return;
    this.openManual.emit();
  }
}
