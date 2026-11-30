import { CommonModule } from '@angular/common';
import { Component, DestroyRef, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { WeeklyEmailService } from '../../services/weekly-email.service';
import { AuthService } from '../../services/auth.service';

@Component({
  selector: 'app-email-preferences',
  standalone: true,
  imports: [CommonModule, RouterLink],
  template: `<main class="preferences">
    <a routerLink="/">RocketPrompt</a>
    <p class="eyebrow">A LITTLE INSPIRATION. EVERY WEEK.</p>
    <h1>The Weekly Prompt</h1>
    <p>
      One useful prompt or collection, a practical way to try it, and a small challenge to make it
      yours.
    </p>
    <div *ngIf="loading()" role="status">Loading your preferences…</div>
    <div *ngIf="error()" class="error" role="alert">{{ error() }}</div>
    <div *ngIf="notice()" class="notice" role="status">{{ notice() }}</div>
    <section *ngIf="!loading() && loaded()">
      <p *ngIf="email()" class="email">{{ email() }}</p>
      <p>
        <strong>{{
          subscribed()
            ? 'You are subscribed to weekly emails.'
            : 'You are not subscribed to weekly emails.'
        }}</strong>
      </p>
      <p class="small">
        You can unsubscribe at any time. This preference does not change security, verification, or
        billing emails.
      </p>
      <button *ngIf="subscribed()" type="button" [disabled]="busy()" (click)="save(false)">
        {{ busy() ? 'Saving…' : 'Unsubscribe from weekly emails' }}</button
      ><button
        *ngIf="!subscribed() && !token"
        type="button"
        [disabled]="busy() || !verified()"
        (click)="save(true)"
      >
        {{ busy() ? 'Saving…' : 'Subscribe to The Weekly Prompt' }}
      </button>
      <p *ngIf="!verified() && !token" class="small">
        Verify your email address before subscribing.
        <a [routerLink]="['/verify-email']" [queryParams]="{ redirectTo: '/email-preferences' }"
          >Verify email →</a
        >
      </p>
      <p *ngIf="token && !subscribed()" class="small">
        To subscribe again,
        <a routerLink="/email-preferences">sign in and manage your preferences</a>.
      </p>
    </section>
    <p *ngIf="!loading() && !loaded() && !token">
      <a routerLink="/auth" [queryParams]="{ redirectTo: '/email-preferences' }"
        >Sign in to manage your weekly emails →</a
      >
    </p>
    <a class="back" routerLink="/profile">Back to profile</a>
  </main>`,
  styles: [
    `
      :host {
        display: block;
        min-height: 100vh;
        background: #f6f7f9;
        padding: 50px 20px;
        color: #172033;
      }
      .preferences {
        max-width: 580px;
        margin: auto;
        padding: 34px;
        border: 1px solid #e0e4eb;
        background: #fff;
        border-radius: 14px;
        font-family: Arial, Helvetica, sans-serif;
      }
      .preferences > *,
      section > * {
        margin-bottom: 20px;
      }
      h1 {
        font-family: Georgia, serif;
        font-size: 36px;
        line-height: 1.15;
      }
      p {
        line-height: 1.8;
      }
      a {
        color: #a32730;
        text-underline-offset: 3px;
      }
      .eyebrow {
        font-size: 10px;
        letter-spacing: 0.1em;
        color: #a32730;
        margin-top: 30px;
      }
      .small {
        font-size: 13px;
        color: #606a7b;
      }
      .email {
        overflow-wrap: anywhere;
      }
      button {
        border: 0;
        border-radius: 8px;
        background: #b72d36;
        color: #fff;
        padding: 14px 18px;
        font-weight: 600;
        cursor: pointer;
      }
      button:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      .error,
      .notice {
        padding: 14px;
        border-radius: 8px;
        font-size: 14px;
        line-height: 1.6;
      }
      .error {
        background: #fff0ef;
        color: #96262b;
      }
      .notice {
        background: #eaf7ef;
        color: #176646;
      }
      .back {
        display: block;
        font-size: 13px;
        margin-top: 25px;
      }
      @media (max-width: 420px) {
        .preferences {
          padding: 24px;
        }
      }
    `,
  ],
})
export class EmailPreferencesComponent {
  private readonly service = inject(WeeklyEmailService);
  private readonly auth = inject(AuthService);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  readonly token = this.route.snapshot.queryParamMap.get('token') || '';
  readonly subscribed = signal(false);
  readonly loaded = signal(false);
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly email = signal('');
  readonly verified = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  constructor() {
    if (this.token) void this.load();
    else
      this.auth.currentUser$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((user) => {
        if (user) void this.load();
        else {
          this.loading.set(false);
          this.loaded.set(false);
        }
      });
  }
  async load(): Promise<void> {
    this.loading.set(true);
    try {
      const p = await this.service.preference(this.token || undefined);
      this.subscribed.set(p.subscribed);
      this.email.set(p.email || '');
      this.verified.set(p.verified !== false);
      this.loaded.set(true);
      this.error.set('');
    } catch (error) {
      this.error.set(this.message(error));
    } finally {
      this.loading.set(false);
    }
  }
  async save(subscribed: boolean): Promise<void> {
    this.busy.set(true);
    this.error.set('');
    try {
      await this.service.setPreference(subscribed, this.token || undefined);
      this.subscribed.set(subscribed);
      this.notice.set(
        subscribed
          ? 'You are subscribed. You can unsubscribe here or from any weekly email.'
          : 'You are unsubscribed from The Weekly Prompt.',
      );
    } catch (error) {
      this.error.set(this.message(error));
    } finally {
      this.busy.set(false);
    }
  }
  private message(error: unknown): string {
    const e = error as { code?: string; message?: string };
    return e?.code === 'functions/not-found'
      ? 'Email preferences are not available yet. Please try again after the service is deployed.'
      : e?.message || 'Your preferences could not be updated. Please try again.';
  }
}
