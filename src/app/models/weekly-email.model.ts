export interface WeeklyEmailSettings {
  enabled: boolean;
  audienceMode: 'subscribers' | 'all-users';
  dayOfWeek: number;
  time: string;
  timezone: string;
  defaultType: 'prompt' | 'collection';
  senderName: string;
  fromEmail: string;
  replyTo: string;
  postalAddress: string;
  webhookPublicKey: string;
  revision: number;
}
export interface WeeklyEmailCopy {
  headline?: string;
  subject: string;
  preheader: string;
  introduction: string;
  challenge: string;
}
export interface WeeklyEmailFeature {
  id: string;
  type: 'prompt' | 'collection';
  title: string;
  tag: string;
  author: string;
  description: string;
  content: string;
  url: string;
  imageUrl?: string;
  promptIds: string[];
  prompts: Array<{ id: string; title: string; content: string }>;
  score: number;
  reasons: string[];
  automaticEligible: boolean;
}
export interface WeeklyEmailEdition {
  id: string;
  scheduledAt: number;
  timezone: string;
  type: 'prompt' | 'collection';
  source: 'auto' | 'manual';
  status: string;
  featureId: string;
  feature: WeeklyEmailFeature | null;
  copy: WeeklyEmailCopy | null;
  revision: number;
  error: string;
  audienceFrozen?: boolean;
  counts?: Record<string, number>;
  actions?: Record<string, number>;
}
export interface WeeklySetupCheck {
  id: string;
  label: string;
  complete: boolean;
  help: string;
  section: 'sender' | 'test' | 'webhook' | 'audience';
}
export interface WeeklyEmailWorkspace {
  settings: WeeklyEmailSettings;
  editions: WeeklyEmailEdition[];
  features: WeeklyEmailFeature[];
  audience: {
    eligible: number;
    subscribed: number;
    profileAccounts: number;
    allUsersEligible?: number;
    subscriberEligible?: number;
  };
  setup: {
    sendgrid: boolean;
    lastTestAt: number;
    lastWebhookAt: number;
    webhookUrl: string;
    checks?: WeeklySetupCheck[];
  };
}
export interface WeeklyEmailRecipient {
  id: string;
  email: string;
  status: string;
  delivered: boolean;
  bounced: boolean;
  error: string;
  attempts: number;
}
