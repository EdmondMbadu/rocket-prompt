import * as admin from "firebase-admin";
import * as functions from "firebase-functions/v1";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { getFunctions } from "firebase-admin/functions";
import { createHash, createPublicKey, randomBytes, verify } from "crypto";
import * as https from "https";
import { isDeepStrictEqual } from "util";
import {
  APP_ORIGIN,
  DAY,
  DEFAULT_SETTINGS,
  LOCK_WINDOW,
  RECOVERY_WINDOW,
  EditionCopy,
  WeeklyFeature,
  WeeklySettings,
  WeeklyAudienceMode,
  weeklyPreferenceAllows,
  adjustedEngagement,
  canEditEdition,
  chooseFeature,
  dateMillis,
  defaultCopy,
  isPublicFeature,
  rankFeature,
  renderWeeklyEmail,
  emailImageUrl,
  weeklySetupChecks,
  sendTimeForWeek,
  upcomingSlots,
  validateCopy,
  validateSettings,
} from "./weekly-email-core";

interface DirectoryUser {
  id: string;
  email: string;
  firstName: string;
  hasPrompts: boolean;
  eligible: boolean;
  isRealUser: boolean;
  emailVerified: boolean;
}
interface Dependencies {
  assertAdmin(context: functions.https.CallableContext): Promise<string>;
  loadAudience(): Promise<{ directory: DirectoryUser[] }>;
}
interface WeeklyEdition {
  id: string;
  scheduledAt: number;
  timezone: string;
  type: "prompt" | "collection";
  source: "auto" | "manual";
  status: string;
  featureId: string;
  feature: WeeklyFeature | null;
  copy: EditionCopy | null;
  revision: number;
  error: string;
  copyEdited: boolean;
  audienceFrozen?: boolean;
  counts?: Record<string, number>;
  renderSettings?: WeeklySettings;
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const emailHash = (email: string) => hash(email.trim().toLowerCase());
const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const db = () => admin.firestore();
const configRef = () => db().doc("weeklyEmailSettings/default");
const editionsRef = () => db().collection("weeklyEmailEditions");
const nowStamp = () => admin.firestore.FieldValue.serverTimestamp();
const finalStatuses = ["sent", "needs-attention", "missed", "cancelled"];
const editable = (edition: WeeklyEdition) => canEditEdition(edition, Date.now());
const errorText = (error: unknown) =>
  error instanceof Error ? error.message.slice(0, 500) : "An unexpected error occurred.";
function fail(message: string): never {
  throw new functions.https.HttpsError("failed-precondition", message);
}
function editionFrom(doc: admin.firestore.DocumentSnapshot): WeeklyEdition {
  return { ...doc.data(), id: doc.id } as WeeklyEdition;
}
async function settings(): Promise<WeeklySettings> {
  const doc = await configRef().get();
  return { ...DEFAULT_SETTINGS, ...doc.data() } as WeeklySettings;
}
async function ensureSlots(s: WeeklySettings): Promise<void> {
  for (const slot of upcomingSlots(new Date(), s)) {
    const ref = editionsRef().doc(slot.id);
    await db().runTransaction(async (tx) => {
      if ((await tx.get(ref)).exists) return;
      tx.create(ref, {
        ...slot,
        timezone: s.timezone,
        type: s.defaultType,
        source: "auto",
        status: "draft",
        featureId: "",
        feature: null,
        copy: null,
        revision: 0,
        error: "",
        copyEdited: false,
        createdAt: nowStamp(),
      });
    });
  }
}
async function recentFeatures(): Promise<{ ids: string[]; tags: string[] }> {
  const docs = await editionsRef()
    .where("scheduledAt", ">=", Date.now() - 84 * DAY)
    .get();
  const sent = docs.docs
    .map(editionFrom)
    .filter((e) => e.counts && (e.counts.accepted || 0) > 0)
    .sort((a, b) => b.scheduledAt - a.scheduledAt);
  return {
    ids: sent.flatMap((e) =>
      e.feature
        ? [`${e.feature.type}:${e.feature.id}`, ...e.feature.promptIds.map((id) => `prompt:${id}`)]
        : [],
    ),
    tags: sent.slice(0, 2).map((e) => e.feature?.tag.toLowerCase() || ""),
  };
}
async function loadCatalog(): Promise<WeeklyFeature[]> {
  const [prompts, collections, authors, recent, metrics] = await Promise.all([
    db().collection("prompts").get(),
    db().collection("collections").get(),
    db().collection("users").select("firstName", "lastName", "username").get(),
    recentFeatures(),
    db().collection("weeklyEmailMetrics").get(),
  ]);
  const names = new Map(
    authors.docs.map((doc) => {
      const d = doc.data();
      return [
        doc.id,
        `${d.firstName || ""} ${d.lastName || ""}`.trim() || d.username || "RocketPrompt community",
      ];
    }),
  );
  const trends = new Map(
    metrics.docs.map((doc) => [doc.id, doc.data().days as Record<string, number>]),
  );
  const promptMap = new Map<string, WeeklyFeature>();
  const ranked: WeeklyFeature[] = [];
  for (const doc of prompts.docs) {
    const d = doc.data();
    if (
      !isPublicFeature(d) ||
      typeof d.title !== "string" ||
      !d.title.trim() ||
      typeof d.content !== "string" ||
      d.content.trim().length < 40 ||
      d.content.length > 100000
    )
      continue;
    const trend = trends.get(doc.id) || {};
    const points = Object.entries(trend).sort(([a], [b]) => a.localeCompare(b));
    const engagement =
      points.length >= 2
        ? Math.max(0, points[points.length - 1][1] - points[0][1])
        : adjustedEngagement(d);
    const f = rankFeature(
      {
        id: doc.id,
        type: "prompt",
        title: d.title.slice(0, 180),
        content: d.content,
        imageUrl: emailImageUrl(d.imageUrl),
        tag: typeof d.tag === "string" ? d.tag.slice(0, 100) : "Community",
        description: "",
        author: names.get(d.authorId) || "RocketPrompt community",
        url: `${APP_ORIGIN}/prompt/${encodeURIComponent(doc.id)}`,
        promptIds: [doc.id],
        prompts: [],
        score: 0,
        reasons: [],
        automaticEligible: false,
        updatedAt: dateMillis(d.updatedAt) || dateMillis(d.createdAt),
      },
      engagement,
      recent.ids,
      recent.tags,
      Date.now(),
    );
    f.reasons.push(
      points.length >= 2
        ? `Engagement window: ${points[0][0]} to ${points[points.length - 1][0]}`
        : "Adjusted lifetime engagement; daily history is still collecting",
    );
    promptMap.set(doc.id, f);
    ranked.push(f);
  }
  for (const doc of collections.docs) {
    const d = doc.data();
    if (
      !isPublicFeature(d) ||
      typeof d.name !== "string" ||
      !d.name.trim() ||
      !Array.isArray(d.promptIds)
    )
      continue;
    const items = [
      ...new Set<string>(d.promptIds.filter((id: unknown): id is string => typeof id === "string")),
    ]
      .map((id) => promptMap.get(id))
      .filter((f): f is WeeklyFeature => !!f);
    if (!items.length) continue;
    const f = rankFeature(
      {
        id: doc.id,
        type: "collection",
        title: d.name.slice(0, 180),
        tag: typeof d.tag === "string" ? d.tag.slice(0, 100) : "Community",
        description: typeof d.blurb === "string" ? d.blurb.slice(0, 1200) : "",
        author: names.get(d.authorId) || "RocketPrompt community",
        content: "",
        imageUrl: emailImageUrl(d.heroImageUrl) || items[0].imageUrl || "",
        url: `${APP_ORIGIN}/collections/${encodeURIComponent(doc.id)}`,
        promptIds: items.map((p) => p.id),
        prompts: items.slice(0, 3).map((p) => ({ id: p.id, title: p.title, content: p.content })),
        score: 0,
        reasons: [],
        automaticEligible: false,
        updatedAt: dateMillis(d.updatedAt) || dateMillis(d.createdAt),
      },
      Math.max(0, Number(d.bookmarkCount) || 0) + items.reduce((sum, p) => sum + p.score / 10, 0),
      recent.ids,
      recent.tags,
      Date.now(),
    );
    ranked.push(f);
  }
  return ranked.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}
/** Re-read access flags on the exact resources frozen into an email. */
async function featureStillPublic(feature: WeeklyFeature): Promise<boolean> {
  const ref = db()
    .collection(feature.type === "prompt" ? "prompts" : "collections")
    .doc(feature.id);
  const doc = await ref.get();
  if (!doc.exists || !isPublicFeature(doc.data()!)) return false;
  if (feature.type === "collection") {
    const currentIds = doc.get("promptIds");
    if (!Array.isArray(currentIds) || feature.promptIds.some((id) => !currentIds.includes(id)))
      return false;
    const prompts = await db().getAll(
      ...feature.promptIds.map((id) => db().collection("prompts").doc(id)),
    );
    return prompts.every((p) => p.exists && isPublicFeature(p.data()!));
  }
  return true;
}
async function prepareEdition(id: string, catalog: WeeklyFeature[]): Promise<WeeklyEdition> {
  const ref = editionsRef().doc(id);
  const reservations = await editionsRef().where("scheduledAt", ">", Date.now()).get();
  return db().runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    if (!doc.exists) fail("Edition not found.");
    const edition = editionFrom(doc);
    if (
      edition.audienceFrozen ||
      finalStatuses.includes(edition.status) ||
      ["locked", "sending", "skipped"].includes(edition.status)
    )
      return edition;
    const reserved = new Set(
      reservations.docs
        .map(editionFrom)
        .filter((e) => e.id !== id && e.scheduledAt < edition.scheduledAt && e.status !== "skipped")
        .flatMap((e) =>
          e.feature
            ? [
                `${e.feature.type}:${e.feature.id}`,
                ...e.feature.promptIds.map((pid) => `prompt:${pid}`),
              ]
            : [],
        ),
    );
    const available = catalog.map((f) => ({
      ...f,
      automaticEligible:
        f.automaticEligible &&
        !reserved.has(`${f.type}:${f.id}`) &&
        !f.promptIds.some((pid) => reserved.has(`prompt:${pid}`)),
    }));
    const feature =
      edition.source === "manual"
        ? catalog.find((f) => f.type === edition.type && f.id === edition.featureId)
        : available.find(
            (f) => f.type === edition.type && f.id === edition.featureId && f.automaticEligible,
          ) || chooseFeature(available, edition.type);
    const patch = feature
      ? {
          feature,
          featureId: feature.id,
          copy: edition.copyEdited && edition.copy ? edition.copy : defaultCopy(feature),
          status: "ready",
          error: "",
        }
      : {
          feature: null,
          status: "held",
          error:
            edition.source === "manual"
              ? "The admin-selected feature is unavailable or no longer public. Choose another feature."
              : "No qualifying automatic feature is available. Choose an admin override or add a complete public feature.",
        };
    // Firestore returns map keys in a different order from authored objects.
    // An unchanged refresh must not create a new version and invalidate an editor.
    const unchanged = Object.entries(patch).every(([key, value]) =>
      isDeepStrictEqual((edition as unknown as Record<string, unknown>)[key], value),
    );
    if (unchanged) return edition;
    const result = { ...edition, ...patch, revision: edition.revision + 1 };
    tx.update(ref, { ...patch, revision: result.revision, updatedAt: nowStamp() });
    return result;
  });
}
async function summary(id: string): Promise<Record<string, number>> {
  return db().runTransaction(async (tx) => {
    const ref = editionsRef().doc(id);
    const jobs = await tx.get(ref.collection("recipients"));
    const counts: Record<string, number> = {
      total: jobs.size,
      pending: 0,
      accepted: 0,
      delivered: 0,
      failed: 0,
      unknown: 0,
      excluded: 0,
      bounced: 0,
    };
    for (const doc of jobs.docs) {
      const d = doc.data();
      if (d.status === "accepted" || d.processedAt || d.deliveredAt) counts.accepted++;
      if (d.deliveredAt) counts.delivered++;
      if (d.bouncedAt) counts.bounced++;
      if (["pending", "submitting"].includes(d.status)) counts.pending++;
      for (const state of ["failed", "unknown", "excluded"])
        if (d.status === state) counts[state]++;
    }
    tx.update(ref, { counts, updatedAt: nowStamp() });
    return counts;
  });
}
async function enqueue(id: string, delaySeconds = 0): Promise<void> {
  await getFunctions()
    .taskQueue("locations/us-central1/functions/deliverWeeklyEmail")
    .enqueue(
      { editionId: id },
      { dispatchDeadlineSeconds: 300, scheduleDelaySeconds: delaySeconds },
    );
}
async function settleSubmission(
  ref: admin.firestore.DocumentReference,
  attemptId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  await db().runTransaction(async (tx) => {
    const current = await tx.get(ref);
    if (current.get("attemptId") !== attemptId) return;
    // A verified webhook may arrive before the API response or its timeout.
    const confirmed = current.get("processedAt") || current.get("deliveredAt");
    tx.update(ref, {
      ...patch,
      ...(confirmed ? { status: "accepted", error: "", retryable: false } : {}),
    });
  });
}
async function expireEdition(edition: WeeklyEdition): Promise<void> {
  const ref = editionsRef().doc(edition.id);
  const jobs = await ref
    .collection("recipients")
    .where("status", "in", ["pending", "submitting"])
    .get();
  // Explicitly account for recipients left behind when the recovery window ends.
  for (const job of jobs.docs) {
    await db().runTransaction(async (tx) => {
      const current = await tx.get(job.ref);
      if (!["pending", "submitting"].includes(current.get("status"))) return;
      tx.update(job.ref, {
        status: current.get("status") === "submitting" ? "unknown" : "excluded",
        error: "The dispatch window elapsed. This recipient will not be resent automatically.",
      });
    });
  }
  const counts = await summary(edition.id);
  await ref.update({
    status: counts.accepted || counts.unknown ? "needs-attention" : "missed",
    error:
      "The 60-minute dispatch window elapsed. Review recipient details; no retrospective send will occur.",
    revision: admin.firestore.FieldValue.increment(1),
  });
}
async function unsubscribe(token: string): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/.test(token)) return false;
  const ref = db().collection("weeklyEmailTokens").doc(hash(token));
  return db().runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    if (!doc.exists) return false;
    const d = doc.data()!;
    const subscriptionRef = db().collection("weeklyEmailSubscribers").doc(d.userId);
    const subscription = await tx.get(subscriptionRef);
    tx.set(
      db().collection("weeklyEmailSuppressions").doc(d.emailHash),
      { weeklyUnsubscribed: true, updatedAt: nowStamp() },
      { merge: true },
    );
    if (!subscription.exists || subscription.get("emailHash") === d.emailHash)
      tx.set(
        subscriptionRef,
        { emailHash: d.emailHash, subscribed: false, unsubscribedAt: nowStamp() },
        { merge: true },
      );
    return true;
  });
}
async function recipientEligibility(
  user: DirectoryUser,
): Promise<Record<WeeklyAudienceMode, boolean>> {
  const none = { "all-users": false, subscribers: false };
  if (!user.eligible || !user.isRealUser || !user.emailVerified) return none;
  const key = emailHash(user.email);
  const [subscription, suppression] = await Promise.all([
    db().collection("weeklyEmailSubscribers").doc(user.id).get(),
    db().collection("weeklyEmailSuppressions").doc(key).get(),
  ]);
  return {
    "all-users": weeklyPreferenceAllows("all-users", key, subscription.data(), suppression.data()),
    subscribers: weeklyPreferenceAllows(
      "subscribers",
      key,
      subscription.data(),
      suppression.data(),
    ),
  };
}
async function weeklyAudience(directory: DirectoryUser[], mode: WeeklyAudienceMode) {
  const checked = await Promise.all(
    directory.map(async (user) => ({ user, allowed: await recipientEligibility(user) })),
  );
  return {
    eligible: checked.filter((item) => item.allowed[mode]).map((item) => item.user),
    allUsersEligible: checked.filter((item) => item.allowed["all-users"]).length,
    subscriberEligible: checked.filter((item) => item.allowed.subscribers).length,
  };
}
function sendMessage(
  apiKey: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; messageId: string }> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = https.request(
      {
        hostname: "api.sendgrid.com",
        path: "/v3/mail/send",
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        res.resume();
        res.on("end", () =>
          resolve({
            status: res.statusCode || 0,
            messageId: String(res.headers["x-message-id"] || ""),
          }),
        );
      },
    );
    req.setTimeout(30000, () =>
      req.destroy(new Error("Provider request timed out; submission outcome is unknown.")),
    );
    req.on("error", reject);
    req.end(body);
  });
}
/** Used only by explicit admin setup; never exposes the API key to the browser. */
interface SendgridSetupResponse {
  id?: string;
  public_key?: string;
  max_allowed?: number;
  webhooks?: Array<{ id?: string; url?: string; public_key?: string }>;
  results?: Array<{
    verified?: boolean;
    from_email?: string;
    address?: string;
    address2?: string;
    city?: string;
    state?: string;
    zip?: string;
    country?: string;
  }>;
}
function sendgridSetupRequest(
  method: string,
  path: string,
  payload?: Record<string, unknown>,
): Promise<SendgridSetupResponse> {
  const apiKey = process.env.SENDGRID_API_KEY;
  if (!apiKey)
    fail(
      "The server's SENDGRID_API_KEY secret is missing. Configure it before connecting delivery events.",
    );
  return new Promise((resolve, reject) => {
    const body = payload ? JSON.stringify(payload) : undefined;
    const req = https.request(
      {
        hostname: "api.sendgrid.com",
        path: `/v3/${path}`,
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}),
        },
      },
      (res) => {
        let response = "";
        res.on("data", (chunk) => {
          response += chunk;
        });
        res.on("error", reject);
        res.on("end", () => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            reject(
              new Error(
                res.statusCode === 401 || res.statusCode === 403
                  ? "SendGrid denied setup access. The server key needs verified-sender read access and Event Webhook read/write access. You can instead use the manual webhook settings below; mail-send access alone cannot configure webhooks."
                  : `SendGrid setup returned HTTP ${res.statusCode || "unknown"}. Check your Event Webhook settings, then retry. Automation remains paused.`,
              ),
            );
            return;
          }
          try {
            resolve(response ? JSON.parse(response) : {});
          } catch {
            reject(
              new Error("SendGrid returned an unreadable setup response. Retry the connection."),
            );
          }
        });
      },
    );
    req.setTimeout(15000, () =>
      req.destroy(
        new Error("SendGrid setup timed out. Refresh and retry; automation remains paused."),
      ),
    );
    req.on("error", reject);
    req.end(body);
  });
}
export function createWeeklyEmailFunctions(deps: Dependencies) {
  const adminCall = (
    handler: (
      data: Record<string, unknown>,
      uid: string,
      context: functions.https.CallableContext,
    ) => Promise<unknown>,
  ) =>
    functions
      .region("us-central1")
      .runWith({ secrets: ["SENDGRID_API_KEY"], timeoutSeconds: 120, memory: "512MB" })
      .https.onCall(async (data, context) => {
        const uid = await deps.assertAdmin(context);
        try {
          return await handler(data || {}, uid, context);
        } catch (error) {
          if (error instanceof functions.https.HttpsError) throw error;
          functions.logger.error("Weekly email admin operation failed", {
            error: errorText(error),
          });
          throw new functions.https.HttpsError("failed-precondition", errorText(error));
        }
      });

  const getWeeklyEmailWorkspace = adminCall(async () => {
    const s = await settings();
    await ensureSlots(s);
    const catalog = await loadCatalog();
    const pending = await editionsRef().where("scheduledAt", ">", Date.now()).get();
    for (const doc of pending.docs) {
      const e = editionFrom(doc);
      if (editable(e) && e.status !== "skipped") await prepareEdition(e.id, catalog);
    }
    const [editions, audience, subscribers, config] = await Promise.all([
      editionsRef().orderBy("scheduledAt", "desc").limit(60).get(),
      deps.loadAudience(),
      db().collection("weeklyEmailSubscribers").where("subscribed", "==", true).get(),
      configRef().get(),
    ]);
    const recipients = await weeklyAudience(audience.directory, s.audienceMode);
    return {
      settings: s,
      editions: editions.docs.map(editionFrom).sort((a, b) => a.scheduledAt - b.scheduledAt),
      features: catalog.map((f) => ({
        ...f,
        content: f.content.slice(0, 2000),
        prompts: f.prompts.map((p) => ({ ...p, content: p.content.slice(0, 600) })),
      })),
      audience: {
        eligible: recipients.eligible.length,
        allUsersEligible: recipients.allUsersEligible,
        subscriberEligible: recipients.subscriberEligible,
        subscribed: subscribers.size,
        profileAccounts: audience.directory.filter((u) => u.isRealUser).length,
      },
      setup: {
        sendgrid: !!process.env.SENDGRID_API_KEY,
        lastTestAt: dateMillis(config.get("lastTestAt")),
        lastWebhookAt: dateMillis(config.get("lastWebhookAt")),
        webhookUrl: `https://us-central1-${process.env.GCLOUD_PROJECT || "rocket-prompt"}.cloudfunctions.net/weeklyEmailEvents`,
        checks: weeklySetupChecks(s, {
          settingsSaved: !!config.get("fromEmail"),
          sendgrid: !!process.env.SENDGRID_API_KEY,
          lastTestAt: dateMillis(config.get("lastTestAt")),
          lastWebhookAt: dateMillis(config.get("lastWebhookAt")),
          eligible: recipients.eligible.length,
        }),
      },
    };
  });
  const persistWeeklyEmailSettings = async (data: Record<string, unknown>, uid: string) => {
    const saved = await settings();
    const input = data.settings as Partial<WeeklySettings> | undefined;
    const next = validateSettings({
      ...input,
      audienceMode: input?.audienceMode ?? saved.audienceMode,
    });
    if (saved.enabled && saved.audienceMode !== next.audienceMode)
      fail("Pause automation before changing the weekly audience.");
    if (next.webhookPublicKey) {
      try {
        createPublicKey({
          key: Buffer.from(next.webhookPublicKey, "base64"),
          format: "der",
          type: "spki",
        });
      } catch {
        fail(
          "Paste the base64 public verification key from SendGrid's Signed Event Webhook settings.",
        );
      }
    }
    if (next.enabled) {
      const old = await configRef().get();
      const missing = weeklySetupChecks(next, {
        settingsSaved: !!old.get("fromEmail"),
        sendgrid: !!process.env.SENDGRID_API_KEY,
        lastTestAt: dateMillis(old.get("lastTestAt")),
        lastWebhookAt: dateMillis(old.get("lastWebhookAt")),
      }).filter((check) => !check.complete);
      if (missing.length)
        throw new functions.https.HttpsError(
          "failed-precondition",
          `Weekly automation is still paused. Complete these steps: ${missing.map((check) => check.label).join("; ")}.`,
          { missingRequirements: missing },
        );
      if (
        old.get("webhookPublicKey") !== next.webhookPublicKey ||
        old.get("fromEmail") !== next.fromEmail
      )
        fail(
          "Save sender or webhook changes while paused, then send a new test and verify delivery before enabling.",
        );
      const audience = await deps.loadAudience();
      if (!(await weeklyAudience(audience.directory, next.audienceMode)).eligible.length)
        fail(
          next.audienceMode === "all-users"
            ? "There are no eligible recipients. Check verified accounts, profiles, and email opt-outs."
            : "Subscribers only has no eligible recipients. Choose All eligible users in Audience, or have a verified user subscribe from Email preferences.",
        );
    }
    await db().runTransaction(async (tx) => {
      const current = await tx.get(configRef());
      const old = { ...DEFAULT_SETTINGS, ...current.data() } as WeeklySettings;
      if (old.revision !== next.revision)
        throw new functions.https.HttpsError(
          "aborted",
          "Settings changed in another session. Refresh before saving.",
        );
      const pending = await tx.get(
        editionsRef().where("scheduledAt", ">=", Date.now() - RECOVERY_WINDOW),
      );
      const scheduleChanged =
        old.dayOfWeek !== next.dayOfWeek ||
        old.time !== next.time ||
        old.timezone !== next.timezone;
      for (const doc of pending.docs) {
        const ed = editionFrom(doc);
        if (ed.audienceFrozen || !["draft", "ready", "held", "skipped"].includes(ed.status))
          continue;
        const typeChanged =
          ed.source === "auto" &&
          ed.type !== next.defaultType &&
          old.defaultType !== next.defaultType;
        if (!scheduleChanged && !typeChanged) continue;
        const scheduledAt = scheduleChanged ? sendTimeForWeek(ed.id, next) : ed.scheduledAt;
        tx.update(doc.ref, {
          scheduledAt,
          timezone: next.timezone,
          ...(typeChanged
            ? {
                type: next.defaultType,
                featureId: "",
                feature: null,
                copy: null,
                copyEdited: false,
              }
            : {}),
          status: scheduledAt <= Date.now() ? "missed" : typeChanged ? "draft" : ed.status,
          revision: ed.revision + 1,
          updatedAt: nowStamp(),
        });
      }
      if (!old.enabled && next.enabled) {
        for (const doc of pending.docs) {
          const ed = editionFrom(doc);
          if (
            ed.scheduledAt <= Date.now() &&
            !finalStatuses.includes(ed.status) &&
            ed.status !== "sending"
          )
            tx.update(doc.ref, {
              status: "missed",
              error:
                "Automation resumed after this edition's scheduled time. No retrospective send.",
              revision: ed.revision + 1,
            });
        }
      }
      const changedIdentity =
        old.fromEmail !== next.fromEmail || old.webhookPublicKey !== next.webhookPublicKey;
      tx.set(
        configRef(),
        {
          ...next,
          revision: old.revision + 1,
          updatedBy: uid,
          updatedAt: nowStamp(),
          ...(changedIdentity ? { lastTestAt: null, lastWebhookAt: null } : {}),
        },
        { merge: true },
      );
    });
    await ensureSlots(next);
    return { success: true };
  };
  const saveWeeklyEmailSettings = adminCall(persistWeeklyEmailSettings);
  const configureWeeklyEmailProvider = adminCall(async (data, uid) => {
    const next = validateSettings(data.settings);
    const current = await configRef().get();
    if (current.get("enabled") || next.enabled)
      fail("Pause weekly automation before reconnecting the sender or delivery events.");
    if ((current.get("revision") || 0) !== next.revision)
      throw new functions.https.HttpsError(
        "aborted",
        "Settings changed in another session. Refresh before connecting.",
      );
    const senders = await sendgridSetupRequest("GET", "verified_senders");
    const sender = (Array.isArray(senders.results) ? senders.results : []).find(
      (item) =>
        item.verified === true &&
        typeof item.from_email === "string" &&
        item.from_email.toLowerCase() === next.fromEmail.toLowerCase(),
    );
    if (!sender)
      fail(
        `Verify ${next.fromEmail} in SendGrid Sender Authentication before connecting. Choose that same sender email in the form.`,
      );
    if (!next.postalAddress.trim()) {
      next.postalAddress = [
        sender.address,
        sender.address2,
        [sender.city, sender.state, sender.zip].filter(Boolean).join(" "),
        sender.country,
      ]
        .filter(Boolean)
        .join("\n");
      if (!next.postalAddress.trim())
        fail(
          "Your verified sender has no mailing address. Enter the sender's public mailing address in the form, then reconnect.",
        );
    }
    const url = `https://us-central1-${process.env.GCLOUD_PROJECT || "rocket-prompt"}.cloudfunctions.net/weeklyEmailEvents`;
    const events = {
      url,
      friendly_name: "RocketPrompt weekly email",
      processed: true,
      delivered: true,
      deferred: true,
      bounce: true,
      dropped: true,
      spam_report: true,
      unsubscribe: true,
      group_unsubscribe: true,
    };
    const existing = await sendgridSetupRequest("GET", "user/webhooks/event/settings/all");
    const hooks = Array.isArray(existing.webhooks) ? existing.webhooks : [];
    let hook = hooks.find((item) => item.url === url);
    if (!hook) {
      if (typeof existing.max_allowed === "number" && hooks.length >= existing.max_allowed)
        fail(
          "SendGrid's Event Webhook limit is reached. Free a webhook slot or configure the RocketPrompt endpoint manually. Existing webhooks have not been changed.",
        );
      hook = await sendgridSetupRequest("POST", "user/webhooks/event/settings", {
        ...events,
        enabled: false,
      });
    }
    if (typeof hook.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(hook.id))
      fail("SendGrid did not return a valid webhook ID. Check Event Webhooks and reconnect.");
    const key = hook.public_key
      ? { public_key: hook.public_key }
      : await sendgridSetupRequest("PATCH", `user/webhooks/event/settings/signed/${hook.id}`, {
          enabled: true,
        });
    if (typeof key.public_key !== "string" || !key.public_key)
      fail(
        "SendGrid did not return its public signing key. Check signature verification in Event Webhooks.",
      );
    next.webhookPublicKey = key.public_key;
    // Save the verification key before enabling events, so the receiver is ready.
    await persistWeeklyEmailSettings({ settings: next }, uid);
    try {
      await sendgridSetupRequest("PATCH", `user/webhooks/event/settings/${hook.id}`, {
        ...events,
        enabled: true,
      });
    } catch (error) {
      throw new functions.https.HttpsError(
        "failed-precondition",
        `Sender settings were saved, but delivery events could not be enabled. Reconnect to retry. ${errorText(error)}`,
        { settingsSaved: true },
      );
    }
    return {
      success: true,
      message:
        "Sender settings saved and signed delivery events connected. Automation is paused. Send a RocketPrompt test email next, then refresh the setup checklist.",
    };
  });
  const saveWeeklyEmailEdition = adminCall(async (data, uid) => {
    if (!validId(data.editionId)) fail("Choose a valid edition.");
    const action = data.action;
    if (
      !["save", "skip", "restore", "automatic", "reopen", "retry", "reschedule"].includes(
        String(action),
      )
    )
      fail("Choose a valid edition action.");
    const catalog =
      action === "save" || action === "automatic" || action === "restore"
        ? await loadCatalog()
        : [];
    const ref = editionsRef().doc(data.editionId);
    await db().runTransaction(async (tx) => {
      const doc = await tx.get(ref);
      if (!doc.exists) fail("Edition not found.");
      const ed = editionFrom(doc);
      if (ed.revision !== data.revision)
        throw new functions.https.HttpsError(
          "aborted",
          "This edition changed. Refresh before saving.",
        );
      if (action === "retry") {
        if (
          !["needs-attention", "sending"].includes(ed.status) ||
          Date.now() > ed.scheduledAt + RECOVERY_WINDOW
        )
          fail(
            "Only confirmed retryable failures inside the 60-minute send window can be retried.",
          );
        const failed = await tx.get(ref.collection("recipients").where("status", "==", "failed"));
        const retryable = failed.docs.filter(
          (d) => d.get("retryable") === true && d.get("attempts") < 3,
        );
        if (!retryable.length)
          fail(
            "There are no confirmed retryable failures. Unknown submissions must be reconciled against provider events; they are never resent automatically.",
          );
        retryable.forEach((d) => tx.update(d.ref, { status: "pending", error: "" }));
        tx.update(ref, { status: "sending", revision: ed.revision + 1, updatedBy: uid });
        return;
      }
      if (action === "reschedule") {
        const scheduledAt = data.scheduledAt;
        if (
          ed.audienceFrozen ||
          !["draft", "ready", "held", "skipped"].includes(ed.status) ||
          typeof scheduledAt !== "number" ||
          !Number.isFinite(scheduledAt) ||
          scheduledAt <= Date.now() + LOCK_WINDOW ||
          scheduledAt > Date.now() + 84 * DAY
        )
          fail(
            "Only an unsent, unlocked edition can be rescheduled, between 15 minutes and 12 weeks from now.",
          );
        tx.update(ref, {
          scheduledAt,
          status: ed.status === "skipped" ? "skipped" : "draft",
          revision: ed.revision + 1,
          error: "",
          updatedBy: uid,
          updatedAt: nowStamp(),
        });
        return;
      }
      if (action === "reopen") {
        if (ed.status !== "locked" || ed.scheduledAt <= Date.now() || ed.audienceFrozen)
          fail("Only an unsent locked edition can be reopened before send time.");
        // Reopening pauses the whole program to prevent the scheduler immediately locking it again.
        const config = await tx.get(configRef());
        tx.set(
          configRef(),
          { enabled: false, revision: (config.get("revision") || 0) + 1, updatedBy: uid },
          { merge: true },
        );
        tx.update(ref, {
          status: "held",
          error:
            "Reopened by admin. Automation is paused. Reschedule this edition to at least 15 minutes in the future before editing.",
          revision: ed.revision + 1,
          updatedBy: uid,
        });
        return;
      }
      if (!editable(ed))
        fail(
          "This edition is locked or already dispatched. Changes require a future editable edition.",
        );
      const patch: Record<string, unknown> = {
        revision: ed.revision + 1,
        updatedBy: uid,
        updatedAt: nowStamp(),
        error: "",
      };
      if (action === "skip") patch.status = "skipped";
      else {
        const type =
          data.type === "collection" ? "collection" : data.type === "prompt" ? "prompt" : ed.type;
        const source =
          action === "automatic" ? "auto" : data.source === "manual" ? "manual" : "auto";
        const reservations = await tx.get(editionsRef().where("scheduledAt", ">", Date.now()));
        const reserved = new Set(
          reservations.docs
            .map(editionFrom)
            .filter(
              (e) => e.id !== ed.id && e.scheduledAt < ed.scheduledAt && e.status !== "skipped",
            )
            .flatMap((e) =>
              e.feature
                ? [
                    `${e.feature.type}:${e.feature.id}`,
                    ...e.feature.promptIds.map((pid) => `prompt:${pid}`),
                  ]
                : [],
            ),
        );
        const available = catalog.map((f) => ({
          ...f,
          automaticEligible:
            f.automaticEligible &&
            !reserved.has(`${f.type}:${f.id}`) &&
            !f.promptIds.some((pid) => reserved.has(`prompt:${pid}`)),
        }));
        const feature =
          source === "manual"
            ? catalog.find((f) => f.type === type && f.id === data.featureId)
            : (ed.source === "auto"
                ? available.find(
                    (f) => f.type === type && f.id === ed.featureId && f.automaticEligible,
                  )
                : null) || chooseFeature(available, type);
        if (!feature)
          fail(
            source === "manual"
              ? "Choose a public, accessible feature."
              : "There is no qualifying automatic feature. Choose an admin override.",
          );
        Object.assign(patch, {
          type,
          source,
          featureId: feature.id,
          feature,
          copy: action === "save" ? validateCopy(data.copy) : defaultCopy(feature),
          copyEdited: action === "save",
          status: "ready",
        });
      }
      tx.update(ref, patch);
    });
    if (action === "retry") await enqueue(data.editionId);
    return { success: true };
  });
  const previewWeeklyEmail = adminCall(async (data) => {
    if (!validId(data.editionId)) fail("Choose an edition.");
    const [doc, s] = await Promise.all([editionsRef().doc(data.editionId).get(), settings()]);
    if (!doc.exists) fail("Edition not found.");
    const ed = editionFrom(doc);
    let feature = ed.feature;
    if (
      editable(ed) &&
      data.featureId &&
      data.type &&
      (ed.feature?.id !== data.featureId || ed.feature?.type !== data.type)
    )
      feature =
        (await loadCatalog()).find((f) => f.id === data.featureId && f.type === data.type) || null;
    if (!feature || !(await featureStillPublic(feature)))
      fail("Choose a public feature before previewing.");
    return renderWeeklyEmail({
      feature,
      copy: editable(ed) && data.copy ? validateCopy(data.copy) : ed.copy || defaultCopy(feature),
      settings: ed.renderSettings || s,
      editionId: ed.id,
      scheduledAt: ed.scheduledAt,
      firstName: "Alex",
      hasPrompts: data.hasPrompts !== false,
      unsubscribeUrl: `${APP_ORIGIN}/email-preferences`,
      test: true,
    });
  });
  const testWeeklyEmail = adminCall(async (data, uid, context) => {
    if (
      !validId(data.editionId) ||
      typeof data.email !== "string" ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email) ||
      data.email.length > 320
    )
      fail("Choose an edition and a valid test email address.");
    const s = await settings();
    const savedSettings = await configRef().get();
    if (!savedSettings.get("fromEmail"))
      fail(
        "Save sender settings in Schedule & audience before sending a test. Defaults displayed in the form have not been saved yet.",
      );
    if (!process.env.SENDGRID_API_KEY) fail("SendGrid is not configured.");
    const doc = await editionsRef().doc(data.editionId).get();
    if (!doc.exists) fail("Edition not found.");
    const ed = editionFrom(doc);
    if (!ed.feature || !ed.copy || !(await featureStillPublic(ed.feature)))
      fail("Save an edition with a public feature before sending a test.");
    const rendered = renderWeeklyEmail({
      feature: ed.feature,
      copy: ed.copy,
      settings: ed.renderSettings || s,
      editionId: ed.id,
      scheduledAt: ed.scheduledAt,
      firstName: "there",
      hasPrompts: true,
      unsubscribeUrl: `${APP_ORIGIN}/email-preferences`,
      test: true,
    });
    const ref = db().collection("weeklyEmailTests").doc();
    await ref.set({
      fromEmail: s.fromEmail,
      webhookKeyHash: hash(s.webhookPublicKey),
      createdAt: nowStamp(),
      createdBy: uid,
      emailHash: emailHash(data.email),
      editionId: ed.id,
      status: "submitting",
    });
    try {
      const result = await sendMessage(process.env.SENDGRID_API_KEY, {
        from: { email: s.fromEmail, name: s.senderName },
        reply_to: { email: s.replyTo, name: s.senderName },
        personalizations: [{ to: [{ email: data.email }], custom_args: { weeklyTestId: ref.id } }],
        subject: rendered.subject,
        content: [
          { type: "text/plain", value: rendered.text },
          { type: "text/html", value: rendered.html },
        ],
      });
      await ref.update({
        status: result.status >= 200 && result.status < 300 ? "accepted" : "failed",
        providerStatus: result.status,
      });
      if (result.status < 200 || result.status >= 300)
        fail(
          `SendGrid rejected the test (HTTP ${result.status}). Check the sender identity and API key.`,
        );
      await db().runTransaction(async (tx) => {
        const config = await tx.get(configRef());
        if (
          config.get("fromEmail") === s.fromEmail &&
          config.get("webhookPublicKey") === s.webhookPublicKey
        )
          tx.set(configRef(), { lastTestAt: Date.now(), lastTestBy: uid }, { merge: true });
      });
      return {
        success: true,
        message: `Test accepted by SendGrid for ${data.email}. Check the inbox and verified delivery event.`,
        adminEmail: context.auth?.token.email || "",
      };
    } catch (error) {
      await ref.update({ error: errorText(error) });
      throw error;
    }
  });
  const getWeeklyEmailRecipients = adminCall(async (data) => {
    if (!validId(data.editionId)) fail("Choose an edition.");
    const jobs = await editionsRef().doc(data.editionId).collection("recipients").limit(5000).get();
    return {
      recipients: jobs.docs.map((d) => ({
        id: d.id,
        email: d.get("email"),
        status: d.get("status"),
        delivered: !!d.get("deliveredAt"),
        bounced: !!d.get("bouncedAt"),
        error: d.get("error") || "",
        attempts: d.get("attempts") || 0,
      })),
    };
  });

  const getWeeklyEmailPreference = functions
    .region("us-central1")
    .https.onCall(async (data, context) => {
      if (typeof data?.token === "string") {
        if (!/^[a-f0-9]{64}$/.test(data.token)) fail("This email preference link is invalid.");
        const doc = await db().collection("weeklyEmailTokens").doc(hash(data.token)).get();
        if (!doc.exists) fail("This email preference link is invalid.");
        const [suppressed, sub] = await Promise.all([
          db().collection("weeklyEmailSuppressions").doc(doc.get("emailHash")).get(),
          db().collection("weeklyEmailSubscribers").doc(doc.get("userId")).get(),
        ]);
        return {
          subscribed: weeklyPreferenceAllows(
            (await settings()).audienceMode,
            doc.get("emailHash"),
            sub.data(),
            suppressed.data(),
          ),
          tokenOnly: true,
        };
      }
      if (!context.auth)
        throw new functions.https.HttpsError("unauthenticated", "Sign in to manage weekly emails.");
      const [sub, auth] = await Promise.all([
        db().collection("weeklyEmailSubscribers").doc(context.auth.uid).get(),
        admin.auth().getUser(context.auth.uid),
      ]);
      const suppression = await db()
        .collection("weeklyEmailSuppressions")
        .doc(emailHash(auth.email || ""))
        .get();
      return {
        subscribed: weeklyPreferenceAllows(
          (await settings()).audienceMode,
          emailHash(auth.email || ""),
          sub.data(),
          suppression.data(),
        ),
        tokenOnly: false,
        email: auth.email || "",
        verified: auth.emailVerified,
      };
    });
  const setWeeklyEmailPreference = functions
    .region("us-central1")
    .https.onCall(async (data, context) => {
      if (typeof data?.subscribed !== "boolean") fail("Choose whether to receive weekly emails.");
      if (typeof data?.token === "string") {
        if (data.subscribed || !(await unsubscribe(data.token)))
          fail("This unsubscribe link is invalid. Sign in to manage your preferences.");
        return { success: true };
      }
      if (!context.auth)
        throw new functions.https.HttpsError("unauthenticated", "Sign in to manage weekly emails.");
      const auth = await admin.auth().getUser(context.auth.uid);
      if (!auth.email || (data.subscribed && (!auth.emailVerified || auth.disabled)))
        fail("Verify your email address before subscribing.");
      const key = emailHash(auth.email);
      await db().runTransaction(async (tx) => {
        const suppressionRef = db().collection("weeklyEmailSuppressions").doc(key);
        const suppression = await tx.get(suppressionRef);
        if (data.subscribed && (suppression.get("bounce") || suppression.get("complaint")))
          fail(
            "This email address is suppressed after a delivery problem. Contact support before resubscribing.",
          );
        tx.set(
          db().collection("weeklyEmailSubscribers").doc(auth.uid),
          {
            emailHash: key,
            subscribed: data.subscribed,
            consentSource: "email-preferences",
            updatedAt: nowStamp(),
            ...(data.subscribed ? { consentAt: nowStamp() } : { unsubscribedAt: nowStamp() }),
          },
          { merge: true },
        );
        tx.set(
          suppressionRef,
          { weeklyUnsubscribed: !data.subscribed, updatedAt: nowStamp() },
          { merge: true },
        );
      });
      return { success: true };
    });
  const unsubscribeWeeklyEmail = functions
    .region("us-central1")
    .https.onRequest(async (req, res) => {
      res.set("Cache-Control", "no-store");
      res.set("Referrer-Policy", "no-referrer");
      const token = typeof req.query.token === "string" ? req.query.token : "";
      if (req.method === "POST") {
        const ok = await unsubscribe(token);
        res
          .status(ok ? 200 : 400)
          .send(ok ? "You are unsubscribed from The Weekly Prompt." : "Invalid unsubscribe link.");
        return;
      }
      if (req.method !== "GET") {
        res.status(405).send("Method not allowed");
        return;
      }
      // GET never changes preferences: link scanners may follow every email URL.
      res
        .status(200)
        .type("html")
        .send(
          `<html><body style="font-family:Arial;padding:40px;max-width:520px;margin:auto"><h1>The Weekly Prompt</h1><p>Confirm to stop receiving weekly emails.</p><form method="post"><button style="padding:14px 20px" type="submit">Unsubscribe</button></form></body></html>`,
        );
    });

  const weeklyEmailScheduler = onSchedule(
    {
      schedule: "every 1 minutes",
      region: "us-central1",
      timeZone: "UTC",
      timeoutSeconds: 300,
      memory: "512MiB",
      maxInstances: 1,
    },
    async () => {
      const s = await settings();
      if (!s.enabled) return;
      await ensureSlots(s);
      const docs = await editionsRef()
        .where("scheduledAt", ">=", Date.now() - 8 * DAY)
        .get();
      let catalog: WeeklyFeature[] | undefined;
      for (const doc of docs.docs) {
        let ed = editionFrom(doc);
        const now = Date.now();
        if (
          finalStatuses.includes(ed.status) ||
          ed.status === "skipped" ||
          ed.scheduledAt > now + DAY
        )
          continue;
        if (ed.scheduledAt + RECOVERY_WINDOW < now) {
          await expireEdition(ed);
          continue;
        }
        if (!["locked", "sending"].includes(ed.status)) {
          catalog ||= await loadCatalog();
          ed = await prepareEdition(ed.id, catalog);
        }
        if (ed.status === "ready" && ed.scheduledAt <= now + LOCK_WINDOW) {
          if (!ed.feature || !(await featureStillPublic(ed.feature))) {
            await doc.ref.update({
              status: "held",
              error: "The selected feature is no longer public.",
            });
            continue;
          }
          await db().runTransaction(async (tx) => {
            const fresh = editionFrom(await tx.get(doc.ref));
            if (fresh.status === "ready" && fresh.revision === ed.revision)
              tx.update(doc.ref, {
                status: "locked",
                renderSettings: s,
                lockedAt: nowStamp(),
                revision: fresh.revision + 1,
              });
          });
          ed = editionFrom(await doc.ref.get());
        }
        if (["locked", "sending"].includes(ed.status) && ed.scheduledAt <= now) {
          try {
            await enqueue(ed.id);
            if (ed.error) await doc.ref.update({ error: "" });
          } catch (error) {
            // Keep the frozen edition intact and make infrastructure failures
            // visible to the administrator while the scheduler retries.
            await doc.ref.update({
              error:
                `Delivery queue is unavailable. Check Cloud Tasks configuration and runtime permissions. The scheduler will retry within the send window. ${errorText(error)}`.slice(
                  0,
                  800,
                ),
            });
            functions.logger.error("Weekly email queue unavailable", {
              editionId: ed.id,
              error: errorText(error),
            });
          }
        }
      }
    },
  );

  const deliverWeeklyEmail = onTaskDispatched(
    {
      region: "us-central1",
      secrets: ["SENDGRID_API_KEY"],
      timeoutSeconds: 300,
      memory: "512MiB",
      retryConfig: { maxAttempts: 5, minBackoffSeconds: 30 },
      rateLimits: { maxConcurrentDispatches: 1, maxDispatchesPerSecond: 1 },
    },
    async (request) => {
      const id = request.data?.editionId;
      if (!validId(id)) return;
      const ref = editionsRef().doc(id);
      let ed = editionFrom(await ref.get());
      const s = await settings();
      if (
        !s.enabled ||
        !["locked", "sending"].includes(ed.status) ||
        ed.scheduledAt > Date.now() ||
        ed.scheduledAt + RECOVERY_WINDOW < Date.now()
      )
        return;
      if (
        !process.env.SENDGRID_API_KEY ||
        !ed.feature ||
        !ed.copy ||
        !(await featureStillPublic(ed.feature))
      ) {
        await ref.update({
          status: "held",
          error: "Delivery held: provider configuration or public feature is unavailable.",
        });
        return;
      }
      const frozenFeature = ed.feature;
      const frozenCopy = ed.copy;
      const frozenSettings = ed.renderSettings || s;
      // Use the saved audience policy and the same account/opt-out safeguards as manual campaigns.
      const audience = await deps.loadAudience();
      const { eligible } = await weeklyAudience(audience.directory, s.audienceMode);
      if (!ed.audienceFrozen) {
        // A persisted lock makes audience snapshot creation resumable after crashes.
        await db().runTransaction(async (tx) => {
          const fresh = editionFrom(await tx.get(ref));
          if (["locked", "sending"].includes(fresh.status)) tx.update(ref, { status: "sending" });
        });
        for (const user of eligible) {
          const job = ref.collection("recipients").doc(emailHash(user.email));
          await db().runTransaction(async (tx) => {
            if (!(await tx.get(job)).exists)
              tx.create(job, {
                userId: user.id,
                email: user.email,
                firstName: user.firstName,
                hasPrompts: user.hasPrompts,
                status: "pending",
                attempts: 0,
                error: "",
                createdAt: nowStamp(),
              });
          });
        }
        await ref.update({ audienceFrozen: true, audienceMode: s.audienceMode });
        ed = editionFrom(await ref.get());
        if (!eligible.length) {
          await ref.update({
            status: "held",
            error: "No eligible weekly recipients at dispatch time.",
          });
          return;
        }
      }
      const jobs = await ref
        .collection("recipients")
        .where("status", "in", ["pending", "submitting"])
        .limit(20)
        .get();
      for (const doc of jobs.docs) {
        const job = doc.data();
        if (job.status === "submitting") {
          if (dateMillis(job.attemptedAt) < Date.now() - 5 * 60_000)
            await db().runTransaction(async (tx) => {
              const current = await tx.get(doc.ref);
              if (current.get("status") !== "submitting") return;
              tx.update(doc.ref, {
                status: "unknown",
                error:
                  "Submission was interrupted. Wait for provider events; do not resend blindly.",
              });
            });
          continue;
        }
        const current = await settings();
        if (!current.enabled || Date.now() > ed.scheduledAt + RECOVERY_WINDOW) break;
        const user = eligible.find((u) => u.id === job.userId && emailHash(u.email) === doc.id);
        if (!user || !(await recipientEligibility(user))[current.audienceMode]) {
          await doc.ref.update({ status: "excluded", error: "Recipient is no longer eligible." });
          continue;
        }
        const [auth, profile] = await Promise.all([
          admin
            .auth()
            .getUser(user.id)
            .catch(() => null),
          db().collection("users").doc(user.id).get(),
        ]);
        const profileData = profile.data();
        if (
          profileData?.emailMarketingOptOut === true ||
          profileData?.marketingEmailsOptOut === true ||
          profileData?.preferences?.marketingEmails === false
        ) {
          await doc.ref.update({
            status: "excluded",
            error: "Recipient opted out of marketing emails.",
          });
          continue;
        }
        if (
          !auth ||
          auth.disabled ||
          !auth.emailVerified ||
          emailHash(auth.email || "") !== doc.id
        ) {
          await doc.ref.update({
            status: "excluded",
            error: "Account or email eligibility changed.",
          });
          continue;
        }
        if (!(await featureStillPublic(frozenFeature))) {
          await ref.update({
            status: "held",
            error: "The feature became unavailable. Remaining deliveries stopped.",
          });
          return;
        }
        const attemptId = randomBytes(16).toString("hex");
        const claimed = await db().runTransaction(async (tx) => {
          const fresh = await tx.get(doc.ref);
          if (fresh.get("status") !== "pending") return false;
          tx.update(doc.ref, {
            status: "submitting",
            attemptedAt: nowStamp(),
            attemptId,
            attempts: admin.firestore.FieldValue.increment(1),
          });
          return true;
        });
        if (!claimed) continue;
        const token = randomBytes(32).toString("hex");
        await db()
          .collection("weeklyEmailTokens")
          .doc(hash(token))
          .set({ userId: user.id, emailHash: doc.id, createdAt: nowStamp() });
        const unsubscribeUrl = `${APP_ORIGIN}/email-preferences?token=${token}`;
        const oneClickUrl = `${APP_ORIGIN}/api/weekly-email/unsubscribe?token=${token}`;
        const rendered = renderWeeklyEmail({
          feature: frozenFeature,
          copy: frozenCopy,
          settings: { ...frozenSettings, timezone: ed.timezone },
          editionId: id,
          scheduledAt: ed.scheduledAt,
          firstName: user.firstName,
          hasPrompts: user.hasPrompts,
          unsubscribeUrl,
        });
        try {
          const result = await sendMessage(process.env.SENDGRID_API_KEY!, {
            from: { email: frozenSettings.fromEmail, name: frozenSettings.senderName },
            reply_to: { email: frozenSettings.replyTo, name: frozenSettings.senderName },
            personalizations: [
              {
                to: [{ email: user.email }],
                custom_args: {
                  weeklyEditionId: id,
                  weeklyRecipientId: doc.id,
                  weeklyAttemptId: attemptId,
                },
              },
            ],
            subject: rendered.subject,
            headers: {
              "List-Unsubscribe": `<${oneClickUrl}>`,
              "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            },
            content: [
              { type: "text/plain", value: rendered.text },
              { type: "text/html", value: rendered.html },
            ],
          });
          await settleSubmission(doc.ref, attemptId, {
            status: result.status >= 200 && result.status < 300 ? "accepted" : "failed",
            providerStatus: result.status,
            providerMessageId: result.messageId,
            retryable: result.status === 429,
            error:
              result.status >= 200 && result.status < 300
                ? ""
                : `Provider rejected request (HTTP ${result.status}).`,
          });
        } catch (error) {
          await settleSubmission(doc.ref, attemptId, {
            status: "unknown",
            error: errorText(error),
            retryable: false,
          });
        }
      }
      const counts = await summary(id);
      if (counts.pending)
        await enqueue(id, jobs.docs.some((d) => d.get("status") === "submitting") ? 30 : 0);
      else
        await ref.update({
          status: counts.failed || counts.unknown ? "needs-attention" : "sent",
          dispatchedAt: nowStamp(),
          revision: admin.firestore.FieldValue.increment(1),
        });
    },
  );

  const weeklyEmailEvents = functions.region("us-central1").https.onRequest(async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("Method not allowed");
      return;
    }
    const s = await settings();
    if (!s.webhookPublicKey) {
      res.status(503).send("Signed webhook is not configured");
      return;
    }
    try {
      const timestamp = req.get("X-Twilio-Email-Event-Webhook-Timestamp") || "";
      const signature = req.get("X-Twilio-Email-Event-Webhook-Signature") || "";
      const age = Date.now() / 1000 - Number(timestamp);
      const key = createPublicKey({
        key: Buffer.from(s.webhookPublicKey, "base64"),
        format: "der",
        type: "spki",
      });
      if (
        !timestamp ||
        !signature ||
        !Number.isFinite(age) ||
        age < -300 ||
        age > 3 * 86400 ||
        !verify(
          "sha256",
          Buffer.concat([Buffer.from(timestamp), req.rawBody]),
          key,
          Buffer.from(signature, "base64"),
        )
      ) {
        res.status(401).send("Invalid signature");
        return;
      }
      if (!Array.isArray(req.body) || req.body.length > 1000) {
        res.status(400).send("Invalid events");
        return;
      }
      const changed = new Set<string>();
      for (const event of req.body as Array<Record<string, unknown>>) {
        if (typeof event.email !== "string") continue;
        if (validId(event.weeklyTestId)) {
          const test = await db().collection("weeklyEmailTests").doc(event.weeklyTestId).get();
          if (
            test.exists &&
            test.get("emailHash") === emailHash(event.email) &&
            test.get("fromEmail") === s.fromEmail &&
            test.get("webhookKeyHash") === hash(s.webhookPublicKey)
          ) {
            await configRef().set({ lastWebhookAt: Date.now() }, { merge: true });
            await test.ref.set(
              { lastEvent: event.event, verifiedEventAt: nowStamp() },
              { merge: true },
            );
          }
          continue;
        }
        if (
          !validId(event.weeklyEditionId) ||
          !validId(event.weeklyRecipientId) ||
          typeof event.sg_event_id !== "string"
        )
          continue;
        const ref = editionsRef()
          .doc(event.weeklyEditionId)
          .collection("recipients")
          .doc(event.weeklyRecipientId);
        const eventRef = db().collection("weeklyEmailEvents").doc(hash(event.sg_event_id));
        await db().runTransaction(async (tx) => {
          const [job, seen] = await Promise.all([tx.get(ref), tx.get(eventRef)]);
          if (
            !job.exists ||
            seen.exists ||
            emailHash(event.email as string) !== event.weeklyRecipientId ||
            job.get("attemptId") !== event.weeklyAttemptId
          )
            return;
          const patch: Record<string, unknown> = {
            lastEvent: event.event,
            lastEventAt: nowStamp(),
          };
          if (
            [
              "processed",
              "delivered",
              "deferred",
              "bounce",
              "dropped",
              "spamreport",
              "open",
              "click",
            ].includes(String(event.event))
          ) {
            patch.processedAt = nowStamp();
            patch.status = "accepted";
          }
          if (event.event === "delivered") patch.deliveredAt = nowStamp();
          if (event.event === "bounce" || event.event === "dropped") {
            patch.bouncedAt = nowStamp();
            patch.deliveryError = String(event.reason || event.response || event.event).slice(
              0,
              500,
            );
          }
          if (
            (event.event === "bounce" && event.type !== "blocked") ||
            event.event === "spamreport"
          )
            tx.set(
              db()
                .collection("weeklyEmailSuppressions")
                .doc(event.weeklyRecipientId as string),
              {
                [event.event === "spamreport" ? "complaint" : "bounce"]: true,
                updatedAt: nowStamp(),
              },
              { merge: true },
            );
          if (["unsubscribe", "group_unsubscribe"].includes(String(event.event)))
            tx.set(
              db()
                .collection("weeklyEmailSuppressions")
                .doc(event.weeklyRecipientId as string),
              { weeklyUnsubscribed: true, updatedAt: nowStamp() },
              { merge: true },
            );
          tx.update(ref, patch);
          tx.create(eventRef, {
            editionId: event.weeklyEditionId,
            event: event.event,
            receivedAt: nowStamp(),
          });
        });
        changed.add(event.weeklyEditionId);
      }
      for (const id of changed) await summary(id);
      res.status(200).send("OK");
    } catch (error) {
      functions.logger.error("Weekly email webhook failed", { error: errorText(error) });
      res.status(500).send("Event processing failed");
    }
  });
  const snapshotWeeklyEmailEngagement = onSchedule(
    {
      schedule: "every day 02:00",
      region: "us-central1",
      timeZone: "UTC",
      timeoutSeconds: 300,
      memory: "512MiB",
    },
    async () => {
      const [prompts, existing] = await Promise.all([
        db().collection("prompts").get(),
        db().collection("weeklyEmailMetrics").get(),
      ]);
      const old = new Map(existing.docs.map((d) => [d.id, d.data().days || {}]));
      const today = new Date().toISOString().slice(0, 10);
      let batch = db().batch(),
        size = 0;
      for (const doc of prompts.docs) {
        if (!isPublicFeature(doc.data())) continue;
        const days: Record<string, number> = {
          ...old.get(doc.id),
          [today]: adjustedEngagement(doc.data()),
        };
        const bounded = Object.fromEntries(
          Object.entries(days)
            .sort(([a], [b]) => b.localeCompare(a))
            .slice(0, 31),
        );
        batch.set(db().collection("weeklyEmailMetrics").doc(doc.id), { days: bounded });
        if (++size === 400) {
          await batch.commit();
          batch = db().batch();
          size = 0;
        }
      }
      if (size) await batch.commit();
    },
  );
  const recordWeeklyEmailAction = functions
    .region("us-central1")
    .https.onCall(async (data, context) => {
      if (
        !context.auth ||
        !validId(data?.editionId) ||
        !validId(data?.promptId) ||
        !["launch", "copy", "created"].includes(data?.action)
      )
        return { recorded: false };
      const doc = await editionsRef().doc(data.editionId).get();
      if (!doc.exists) return { recorded: false };
      const ed = editionFrom(doc);
      if (Date.now() < ed.scheduledAt || Date.now() > ed.scheduledAt + 7 * DAY)
        return { recorded: false };
      const email = context.auth.token.email;
      if (typeof email !== "string") return { recorded: false };
      const recipient = await doc.ref.collection("recipients").doc(emailHash(email)).get();
      if (!recipient.exists || recipient.get("status") !== "accepted") return { recorded: false };
      if (data.action === "created") {
        const created = await db().collection("prompts").doc(data.promptId).get();
        if (
          !created.exists ||
          created.get("authorId") !== context.auth.uid ||
          dateMillis(created.get("createdAt")) < ed.scheduledAt
        )
          return { recorded: false };
      } else if (!ed.feature?.promptIds.includes(data.promptId)) return { recorded: false };
      const actionRef = doc.ref
        .collection("actions")
        .doc(hash(`${context.auth.uid}:${data.action}:${data.promptId}`));
      return db().runTransaction(async (tx) => {
        if ((await tx.get(actionRef)).exists) return { recorded: false };
        tx.create(actionRef, {
          userId: context.auth!.uid,
          action: data.action,
          promptId: data.promptId,
          createdAt: nowStamp(),
        });
        tx.update(doc.ref, { [`actions.${data.action}`]: admin.firestore.FieldValue.increment(1) });
        return { recorded: true };
      });
    });
  return {
    getWeeklyEmailWorkspace,
    saveWeeklyEmailSettings,
    configureWeeklyEmailProvider,
    saveWeeklyEmailEdition,
    previewWeeklyEmail,
    testWeeklyEmail,
    getWeeklyEmailRecipients,
    getWeeklyEmailPreference,
    setWeeklyEmailPreference,
    unsubscribeWeeklyEmail,
    weeklyEmailScheduler,
    deliverWeeklyEmail,
    weeklyEmailEvents,
    snapshotWeeklyEmailEngagement,
    recordWeeklyEmailAction,
  };
}
