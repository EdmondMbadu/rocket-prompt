/** Pure scheduling, selection and rendering logic. Shared by preview and delivery. */
export type FeatureType = "prompt" | "collection";
export type WeeklyAudienceMode = "subscribers" | "all-users";
export interface WeeklySettings {
  enabled: boolean;
  audienceMode: WeeklyAudienceMode;
  dayOfWeek: number;
  time: string;
  timezone: string;
  defaultType: FeatureType;
  senderName: string;
  fromEmail: string;
  replyTo: string;
  postalAddress: string;
  webhookPublicKey: string;
  revision: number;
}
export interface WeeklyFeature {
  id: string;
  type: FeatureType;
  title: string;
  tag: string;
  description: string;
  author: string;
  content: string;
  url: string;
  imageUrl?: string;
  promptIds: string[];
  prompts: Array<{ id: string; title: string; content: string }>;
  score: number;
  reasons: string[];
  automaticEligible: boolean;
  updatedAt: number;
}
export interface EditionCopy {
  headline?: string;
  subject: string;
  preheader: string;
  introduction: string;
  challenge: string;
}
export const DEFAULT_SETTINGS: WeeklySettings = {
  enabled: false,
  audienceMode: "subscribers",
  dayOfWeek: 5,
  time: "13:00",
  timezone: "America/Los_Angeles",
  defaultType: "prompt",
  senderName: "RocketPrompt Mission Control",
  fromEmail: "missioncontrol@rocketgoals.com",
  replyTo: "missioncontrol@rocketgoals.com",
  postalAddress: "",
  webhookPublicKey: "",
  revision: 0,
};
export const MINUTE = 60_000;
export const DAY = 86_400_000;
export const LOCK_WINDOW = 15 * MINUTE;
export const RECOVERY_WINDOW = 60 * MINUTE;
export const APP_ORIGIN = "https://rocketprompt.io";
export const EMAIL_LOGO_URL = `${APP_ORIGIN}/assets/rocket-logo.png`;

/** Email images must be reachable without the reader's application session. */
export function emailImageUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 4096) return "";
  if (!/^(https:\/\/|\/)/i.test(value.trim())) return "";
  try {
    const url = new URL(value.trim(), APP_ORIGIN);
    if (url.protocol !== "https:" || url.username || url.password) return "";
    if (/^(localhost|127\.|\[?::1\]?)/i.test(url.hostname) || url.hostname.endsWith(".local"))
      return "";
    return url.href;
  } catch {
    return "";
  }
}

export interface WeeklySetupCheck {
  id: string;
  label: string;
  complete: boolean;
  help: string;
  section: "sender" | "test" | "webhook" | "audience";
}
export function weeklySetupChecks(
  settings: WeeklySettings,
  evidence: {
    settingsSaved: boolean;
    sendgrid: boolean;
    lastTestAt: number;
    lastWebhookAt: number;
    eligible?: number;
  },
): WeeklySetupCheck[] {
  return [
    {
      id: "sender",
      label: "Save sender settings",
      complete: evidence.settingsSaved,
      help: "Save the sender name, email, reply-to address, and weekly schedule. Defaults shown in the form are not saved settings.",
      section: "sender",
    },
    {
      id: "sendgrid",
      label: "Connect the SendGrid sending key",
      complete: evidence.sendgrid,
      help: "The server needs its SENDGRID_API_KEY secret. Do not paste an API key into this page.",
      section: "sender",
    },
    {
      id: "address",
      label: "Save the sender mailing address",
      complete: !!settings.postalAddress.trim(),
      help: "This is the mailing address printed in the email footer, not an email address. Guided setup can import it from your verified SendGrid sender.",
      section: "sender",
    },
    {
      id: "webhook",
      label: "Connect signed delivery events",
      complete: !!settings.webhookPublicKey,
      help: "SendGrid sends signed delivery, bounce, and unsubscribe events back to RocketPrompt. Guided setup configures the connection and saves its public verification key.",
      section: "webhook",
    },
    {
      id: "test",
      label: "Send a RocketPrompt test email",
      complete: evidence.lastTestAt > 0,
      help: "Save an edition and send one test copy to your own inbox. This checks that SendGrid accepts this sender and template.",
      section: "test",
    },
    {
      id: "event",
      label: "Receive a verified test-email event",
      complete: evidence.lastWebhookAt > 0,
      help: "After the RocketPrompt test, refresh to confirm a signed event arrived. SendGrid's generic Test Integration button does not replace this check.",
      section: "webhook",
    },
    ...(evidence.eligible === undefined
      ? []
      : [
          {
            id: "audience",
            label: "Have at least one eligible recipient",
            complete: evidence.eligible > 0,
            help:
              settings.audienceMode === "all-users"
                ? "All eligible users includes active, verified accounts with profiles. Unsubscribes, marketing opt-outs, bounces, and complaints are excluded. No separate weekly subscription is required."
                : "Subscribers only requires a separate weekly opt-in. Choose All eligible users in Audience to include existing accounts without that extra step.",
            section: "audience" as const,
          },
        ]),
  ];
}

export function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}
export function dateMillis(value: unknown): number {
  if (value && typeof value === "object" && "toMillis" in value)
    return (value as { toMillis(): number }).toMillis();
  const parsed =
    value instanceof Date
      ? value.getTime()
      : typeof value === "number"
        ? value
        : typeof value === "string"
          ? Date.parse(value)
          : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}
function parts(date: Date, timezone: string): Record<string, number> {
  const values = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  return Object.fromEntries(
    values.filter((p) => p.type !== "literal").map((p) => [p.type, Number(p.value)]),
  );
}
export function localDate(date: Date, timezone: string): string {
  const p = parts(date, timezone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}
export function weekKey(now: Date, timezone: string): string {
  const date = localDate(now, timezone);
  return addDays(date, -((new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7));
}
/** Resolve DST overlaps to the first occurrence and gaps to the next valid minute. */
export function localTimeToUtc(date: string, time: string, timezone: string): number {
  const target = Date.parse(`${date}T${time}:00Z`);
  const offsets = new Set<number>();
  for (const delta of [-DAY, 0, DAY]) {
    const sample = target + delta;
    const p = parts(new Date(sample), timezone);
    offsets.add(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - sample);
  }
  for (let gap = 0; gap <= 180; gap++) {
    const localTarget = target + gap * MINUTE;
    const matching = [...offsets]
      .map((offset) => localTarget - offset)
      .filter((utc) => {
        const p = parts(new Date(utc), timezone);
        return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) === localTarget;
      });
    if (matching.length) return Math.min(...matching);
  }
  throw new Error("That local time cannot be scheduled in the selected timezone.");
}
export function sendTimeForWeek(key: string, settings: WeeklySettings): number {
  return localTimeToUtc(
    addDays(key, (settings.dayOfWeek + 6) % 7),
    settings.time,
    settings.timezone,
  );
}
export function upcomingSlots(
  now: Date,
  settings: WeeklySettings,
  count = 4,
): Array<{ id: string; scheduledAt: number }> {
  const result: Array<{ id: string; scheduledAt: number }> = [];
  const monday = weekKey(now, settings.timezone);
  for (let week = 0; result.length < count; week++) {
    const id = addDays(monday, week * 7);
    const scheduledAt = sendTimeForWeek(id, settings);
    if (scheduledAt > now.getTime()) result.push({ id, scheduledAt });
  }
  return result;
}
export function validateSettings(input: unknown): WeeklySettings {
  const d = input as WeeklySettings;
  if (
    !d ||
    typeof d.enabled !== "boolean" ||
    !Number.isInteger(d.dayOfWeek) ||
    d.dayOfWeek < 0 ||
    d.dayOfWeek > 6 ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(d.time)
  )
    throw new Error("Choose a valid day and time.");
  if (typeof d.timezone !== "string" || d.timezone.length > 80)
    throw new Error("Choose a valid IANA timezone.");
  try {
    parts(new Date(), d.timezone);
  } catch {
    throw new Error("Choose a valid IANA timezone, such as America/Los_Angeles.");
  }
  if (!["prompt", "collection"].includes(d.defaultType))
    throw new Error("Choose a prompt or collection as the default.");
  if (d.audienceMode !== undefined && !["subscribers", "all-users"].includes(d.audienceMode))
    throw new Error("Choose all eligible users or weekly subscribers only.");
  for (const [key, max] of [
    ["senderName", 100],
    ["fromEmail", 320],
    ["replyTo", 320],
    ["postalAddress", 500],
    ["webhookPublicKey", 2000],
  ] as const) {
    if (
      typeof d[key] !== "string" ||
      d[key].length > max ||
      (/[\r\n]/.test(d[key]) && key !== "postalAddress")
    )
      throw new Error(`Invalid ${key}.`);
  }
  for (const email of [d.fromEmail, d.replyTo])
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw new Error("Enter valid sender and reply-to email addresses.");
  if (!d.senderName.trim()) throw new Error("Enter a sender name.");
  return {
    enabled: d.enabled,
    audienceMode: d.audienceMode || "subscribers",
    dayOfWeek: d.dayOfWeek,
    time: d.time,
    timezone: d.timezone,
    defaultType: d.defaultType,
    senderName: d.senderName.trim(),
    fromEmail: d.fromEmail.trim(),
    replyTo: d.replyTo.trim(),
    postalAddress: d.postalAddress.trim(),
    webhookPublicKey: d.webhookPublicKey.trim(),
    revision: Number.isInteger(d.revision) ? d.revision : -1,
  };
}
/** Missing preferences follow the selected audience; explicit opt-outs always win. */
export function weeklyPreferenceAllows(
  mode: WeeklyAudienceMode,
  emailHash: string,
  preference: { emailHash?: string; subscribed?: boolean } | undefined,
  suppression: { weeklyUnsubscribed?: boolean; bounce?: boolean; complaint?: boolean } | undefined,
): boolean {
  if (suppression?.weeklyUnsubscribed || suppression?.bounce || suppression?.complaint)
    return false;
  if (preference?.emailHash === emailHash) return preference.subscribed === true;
  return mode === "all-users";
}
export function isPublicFeature(data: Record<string, unknown>): boolean {
  // Organization resources are excluded even when their isPrivate flag is absent.
  return data.isPrivate !== true && data.isInvisible !== true && !data.organizationId;
}
export function adjustedEngagement(data: Record<string, unknown>): number {
  const net = (field: string, baseline: string) =>
    Math.max(0, Number(data[field] || 0) - Number(data[baseline] || 0)) || 0;
  return (
    net("launchGpt", "initialLaunchGpt") +
    net("launchGemini", "initialLaunchGemini") +
    net("launchClaude", "initialLaunchClaude") +
    net("launchGrok", "initialLaunchGrok") +
    net("launchRocket", "initialLaunchRocket") +
    0.8 * net("copied", "initialCopied") +
    0.5 * net("likes", "initialLikes") +
    2 * net("forkCount", "initialForkCount")
  );
}
export function qualityPoints(content: string): number {
  const checks = [
    content.length >= 120,
    content.length <= 12000,
    /\b(act|ask|create|write|build|analy[sz]e|explain|help|generate|design|review|identify|summari[sz]e|suggest|plan|translate)\b/i.test(
      content,
    ),
    /[\[\]{}]|\b(my|your|input|provide|paste|context|topic|audience)\b/i.test(content),
    /\b(output|format|step|list|table|outline|example|return|result|priorit|draft|question)\w*/i.test(
      content,
    ),
  ];
  return checks.filter(Boolean).length * 8;
}
export function rankFeature(
  feature: WeeklyFeature,
  engagement: number,
  recentlyFeatured: string[],
  recentTags: string[],
  now: number,
): WeeklyFeature {
  const quality =
    feature.type === "prompt"
      ? qualityPoints(feature.content)
      : Math.round(
          feature.prompts.reduce((sum, p) => sum + qualityPoints(p.content), 0) /
            Math.max(1, feature.prompts.length),
        );
  const repeated =
    recentlyFeatured.includes(`${feature.type}:${feature.id}`) ||
    feature.promptIds.some((id) => recentlyFeatured.includes(`prompt:${id}`));
  const freshness = Math.min(20, Math.max(0, 20 * (1 - (now - feature.updatedAt) / (90 * DAY))));
  const variety = recentTags.includes(feature.tag.toLowerCase()) ? 0 : 10;
  return {
    ...feature,
    automaticEligible:
      quality >= 32 && !repeated && (feature.type === "prompt" || feature.prompts.length >= 3),
    score: Math.round(quality + Math.min(30, Math.log1p(engagement) * 5) + freshness + variety),
    reasons: [
      `Quality checks: ${quality}/40`,
      "Engagement excludes imported starting values",
      ...(repeated
        ? ["Featured within the last 12 weeks; manual selection only"]
        : ["Not featured in the last 12 weeks"]),
      variety ? "Different topic from the last two editions" : "Topic overlaps a recent edition",
    ],
  };
}
export function chooseFeature(features: WeeklyFeature[], type: FeatureType): WeeklyFeature | null {
  return (
    [...features]
      .filter((f) => f.type === type && f.automaticEligible)
      .sort(
        (a, b) => b.score - a.score || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
      )[0] || null
  );
}
export function defaultCopy(feature: WeeklyFeature): EditionCopy {
  return {
    headline: feature.title.slice(0, 120),
    subject:
      `${feature.type === "prompt" ? "Try this prompt" : "Explore this collection"}: ${feature.title}`.slice(
        0,
        150,
      ),
    preheader:
      feature.description.slice(0, 180) ||
      "One useful idea. A reason to try it. An invitation to make it yours.",
    introduction:
      feature.description ||
      `This week, explore “${feature.title}”. Start with one prompt, adapt it to your work, and see what you can create.`,
    challenge:
      feature.type === "prompt"
        ? "Change one instruction to fit your work. Save your version on RocketPrompt."
        : "Create a prompt for the one step your own workflow is missing.",
  };
}
export function validateCopy(input: unknown): EditionCopy {
  const d = input as EditionCopy;
  for (const [key, max] of [
    ["subject", 150],
    ["preheader", 180],
    ["introduction", 1200],
    ["challenge", 500],
  ] as const) {
    if (typeof d?.[key] !== "string" || !d[key].trim() || d[key].length > max)
      throw new Error(`Add ${key} (${max} characters maximum).`);
  }
  if (
    d.headline !== undefined &&
    (typeof d.headline !== "string" || !d.headline.trim() || d.headline.length > 120)
  )
    throw new Error("Add an outcome headline (120 characters maximum).");
  if (/[\r\n]/.test(d.subject)) throw new Error("The subject must be a single line.");
  return {
    ...(d.headline ? { headline: d.headline.trim() } : {}),
    subject: d.subject.trim(),
    preheader: d.preheader.trim(),
    introduction: d.introduction.trim(),
    challenge: d.challenge.trim(),
  };
}
export function canEditEdition(
  edition: { scheduledAt: number; status: string },
  now: number,
): boolean {
  return (
    edition.scheduledAt - now > LOCK_WINDOW &&
    ["draft", "ready", "held", "skipped"].includes(edition.status)
  );
}
export function renderWeeklyEmail(input: {
  feature: WeeklyFeature;
  copy: EditionCopy;
  settings: WeeklySettings;
  editionId: string;
  scheduledAt: number;
  firstName: string;
  hasPrompts: boolean;
  unsubscribeUrl: string;
  oneClickUrl?: string;
  test?: boolean;
}): { html: string; text: string; subject: string } {
  const { feature: f, copy: c, settings: s } = input;
  const e = escapeHtml;
  const newline = (str: string) => e(str).replace(/\n/g, "<br>");
  const query = `utm_source=weekly_email&utm_medium=email&utm_campaign=${encodeURIComponent(input.editionId)}&edition=${encodeURIComponent(input.editionId)}`;
  const featureUrl = `${f.url}?${query}`;
  const starter = f.type === "prompt" ? f : f.prompts[0];
  const createUrl = `${APP_ORIGIN}/home?${query}${starter ? `&remix=${encodeURIComponent(starter.id)}` : "&create=1"}`;
  const excerpt = (text: string, max: number) =>
    text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
  const button = (label: string, url: string) =>
    `<table role="presentation" cellspacing="0" cellpadding="0"><tr><td bgcolor="#b72d36" style="border-radius:7px"><a href="${e(url)}" style="display:inline-block;padding:14px 23px;color:#ffffff;text-decoration:none;font-family:Arial,Helvetica,sans-serif;font-size:16px;font-weight:bold">${label} &rarr;</a></td></tr></table>`;
  const imageUrl = emailImageUrl(f.imageUrl);
  const featureImage = imageUrl
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 24px"><tr><td><a href="${e(featureUrl)}"><img src="${e(imageUrl)}" alt="${e(f.title)}" width="544" style="display:block;width:100%;max-width:544px;height:auto;border:0;border-radius:8px"></a></td></tr></table>`
    : "";
  const brand = `<a href="${APP_ORIGIN}" style="display:inline-block;color:#172033;text-decoration:none"><img src="${EMAIL_LOGO_URL}" alt="RocketPrompt" width="210" height="89" style="display:block;width:210px;max-width:100%;height:auto;border:0"></a>`;
  const promptBlock = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td bgcolor="#fff2f0" style="padding:24px;border-left:3px solid #b72d36;border-radius:8px"><p style="margin:0 0 10px;color:#a32730;font-size:11px;font-weight:bold;letter-spacing:1px">THIS WEEK'S PROMPT</p>${c.headline && c.headline !== f.title ? `<h2 style="margin:0 0 8px;font-size:22px;line-height:1.3">${e(f.title)}</h2>` : ""}<p style="margin:0 0 18px;color:#596374;font-size:12px">${e(f.author)} &middot; ${e(f.tag)}</p><p style="margin:0;font-size:15px;line-height:1.8">${newline(excerpt(f.content, 1800))}</p>${f.content.length > 1800 ? '<p style="margin:12px 0 0;font-size:12px;color:#596374">Excerpt · Open the full prompt below.</p>' : ""}</td></tr></table>`;
  const collectionBlock = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td bgcolor="#172033" style="padding:28px;color:#ffffff;border-radius:8px"><p style="margin:0 0 12px;font-size:11px;letter-spacing:1px">COLLECTION OF THE WEEK</p><h2 style="margin:0;font-family:Georgia,serif;font-size:29px;font-weight:normal">${e(f.title)}</h2><p style="margin:14px 0 0;font-size:12px">${f.promptIds.length} public prompts &middot; ${e(f.author)}</p></td></tr></table><ol style="padding-left:22px;margin:24px 0">${f.prompts
    .slice(0, 3)
    .map((p) => `<li style="padding:0 0 12px"><strong>${e(p.title)}</strong></li>`)
    .join(
      "",
    )}</ol>${starter ? `<div style="padding:20px;background:#fff2f0;border-radius:8px"><strong>Start with “${e(starter.title)}”</strong><p style="margin:10px 0;font-size:15px;line-height:1.7">${newline(excerpt(starter.content, 500))}</p>${starter.content.length > 500 ? '<span style="font-size:12px;color:#596374">Starter excerpt · Full prompt inside the collection</span>' : ""}</div>` : ""}`;
  const date = new Intl.DateTimeFormat("en-US", {
    timeZone: s.timezone,
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(input.scheduledAt));
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${e(c.subject)}</title></head><body style="margin:0;padding:0;background:#f2f4f7;color:#172033;font-family:Arial,Helvetica,sans-serif"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${e(c.preheader)}</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#f2f4f7"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid #e0e4eb;border-radius:10px"><tr><td style="padding:18px 28px;font-size:23px;font-weight:bold">${brand}</td></tr><tr><td style="padding:13px 28px;border-top:1px solid #e0e4eb;border-bottom:1px solid #e0e4eb;font-size:11px;letter-spacing:1px;color:#596374">THE WEEKLY PROMPT &nbsp; &middot; &nbsp; ${e(date)}${input.test ? " · TEST EMAIL" : ""}</td></tr><tr><td style="padding:30px 28px"><p style="margin:0 0 12px;color:#a32730;font-size:11px;font-weight:bold;letter-spacing:1px">${f.type === "prompt" ? "ONE PROMPT. A NEW POSSIBILITY." : "ONE COLLECTION. YOUR NEXT WORKFLOW."}</p><h1 style="margin:0 0 24px;font-family:Georgia,serif;font-size:34px;line-height:1.2;font-weight:normal">${e(c.headline || f.title)}</h1><p style="margin:0 0 16px;font-size:16px;line-height:1.7">Hello ${e(input.firstName || "there")},</p><p style="margin:0 0 26px;font-size:16px;line-height:1.8;color:#465166">${newline(c.introduction)}</p>${featureImage}${f.type === "prompt" ? promptBlock : collectionBlock}<div style="height:24px;line-height:24px">&nbsp;</div>${button(f.type === "prompt" ? "Try this prompt" : "Explore the collection", featureUrl)}<p style="margin:12px 0 28px;font-size:12px;line-height:1.6;color:#596374">Open on RocketPrompt. Choose your AI or copy a prompt.</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding-top:25px;border-top:1px solid #e0e4eb"><p style="margin:0 0 9px;color:#a32730;font-size:11px;font-weight:bold;letter-spacing:1px">YOUR TURN</p><h2 style="margin:0 0 12px;font-family:Georgia,serif;font-size:25px;font-weight:normal">${input.hasPrompts ? "Make one small change." : "Your first prompt starts here."}</h2><p style="margin:0 0 15px;font-size:16px;line-height:1.7">${newline(c.challenge)}</p><a href="${e(createUrl)}" style="color:#a32730;font-size:15px;font-weight:bold">${input.hasPrompts ? "Make your own version" : "Create your first prompt"} &rarr;</a><p style="margin:12px 0 25px;font-size:12px;line-height:1.7;color:#596374">Publish it publicly if you'd like it considered for a future feature.</p></td></tr></table><p style="margin:0;font-size:13px;line-height:1.8;color:#596374">See what one good prompt can do.<br><strong>The RocketPrompt team</strong></p></td></tr><tr><td style="padding:22px 28px;border-top:1px solid #e0e4eb;text-align:center;color:#596374;font-size:12px;line-height:1.9">${input.test ? "This is a test email. Subscription preferences are unchanged." : "You're receiving RocketPrompt's weekly email."}<br><a href="${e(input.unsubscribeUrl)}" style="color:#596374">Email preferences${input.test ? "" : " / Unsubscribe"}</a><br>${s.postalAddress ? newline(s.postalAddress) : "Sender postal address must be configured before activation."}</td></tr></table></td></tr></table></body></html>`;
  const text = `${input.test ? "[TEST] " : ""}THE WEEKLY PROMPT · ${date}\n\nHello ${input.firstName || "there"},\n\n${c.introduction}\n\n${f.title}\n${f.author}\n\n${
    f.type === "prompt"
      ? excerpt(f.content, 1800) +
        (f.content.length > 1800 ? "\n[Excerpt — full prompt at the link below]" : "")
      : f.prompts
          .slice(0, 3)
          .map((p) => `${p.title}\n${excerpt(p.content, 500)}`)
          .join("\n\n")
  }\n\n${f.type === "prompt" ? "Try this prompt" : "Explore the collection"}: ${featureUrl}\n\nYOUR TURN\n${c.challenge}\n${input.hasPrompts ? "Make your own version" : "Create your first prompt"}: ${createUrl}\n\nEmail preferences / unsubscribe: ${input.unsubscribeUrl}\n${s.postalAddress}`;
  return { html, text, subject: `${input.test ? "[TEST] " : ""}${c.subject}` };
}
