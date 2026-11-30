import { Injectable } from '@angular/core';
import { getApp } from 'firebase/app';
import { getFunctions, httpsCallable } from 'firebase/functions';
import type {
  WeeklyEmailCopy,
  WeeklyEmailRecipient,
  WeeklyEmailSettings,
  WeeklyEmailWorkspace,
} from '../models/weekly-email.model';

@Injectable({ providedIn: 'root' })
export class WeeklyEmailService {
  private readonly functions = getFunctions(getApp(), 'us-central1');
  private async call<T>(name: string, data: unknown = {}): Promise<T> {
    return (await httpsCallable<unknown, T>(this.functions, name)(data)).data;
  }
  workspace(): Promise<WeeklyEmailWorkspace> {
    return this.call('getWeeklyEmailWorkspace');
  }
  saveSettings(settings: WeeklyEmailSettings): Promise<{ success: boolean }> {
    return this.call('saveWeeklyEmailSettings', { settings });
  }
  configureProvider(settings: WeeklyEmailSettings): Promise<{ message: string }> {
    return this.call('configureWeeklyEmailProvider', { settings });
  }
  saveEdition(input: {
    editionId: string;
    revision: number;
    action: string;
    type?: string;
    source?: string;
    featureId?: string;
    copy?: WeeklyEmailCopy;
    scheduledAt?: number;
  }): Promise<{ success: boolean }> {
    return this.call('saveWeeklyEmailEdition', input);
  }
  preview(input: {
    editionId: string;
    type: string;
    featureId: string;
    copy: WeeklyEmailCopy;
    hasPrompts: boolean;
  }): Promise<{ html: string; text: string; subject: string }> {
    return this.call('previewWeeklyEmail', input);
  }
  test(editionId: string, email: string): Promise<{ message: string }> {
    return this.call('testWeeklyEmail', { editionId, email });
  }
  recipients(editionId: string): Promise<{ recipients: WeeklyEmailRecipient[] }> {
    return this.call('getWeeklyEmailRecipients', { editionId });
  }
  preference(
    token?: string,
  ): Promise<{ subscribed: boolean; tokenOnly: boolean; email?: string; verified?: boolean }> {
    return this.call('getWeeklyEmailPreference', token ? { token } : {});
  }
  setPreference(subscribed: boolean, token?: string): Promise<{ success: boolean }> {
    return this.call('setWeeklyEmailPreference', { subscribed, ...(token ? { token } : {}) });
  }
}
