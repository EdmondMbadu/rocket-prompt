/** Runs only against explicit local emulators. SendGrid and Cloud Tasks are stubbed. */
const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const crypto = require("node:crypto");
if (
  !process.env.FIRESTORE_EMULATOR_HOST ||
  !process.env.FIREBASE_AUTH_EMULATOR_HOST ||
  process.env.GCLOUD_PROJECT !== "demo-rocket-weekly"
)
  throw new Error(
    "Run with the demo-rocket-weekly Auth and Firestore emulators. Production is forbidden.",
  );
process.env.SENDGRID_API_KEY = "local-test-key-never-sent";
const queued = [],
  sent = [];
const setupRequests = [];
let setupMode = 200;
let providerHooks = [{ id: "other-hook", url: "https://other.example.test/events", enabled: true }];
let providerMode = 202;
let providerBeforeResponse = null;
const https = require("node:https");
mock.method(https, "request", (options, callback) => {
  assert.equal(options.hostname, "api.sendgrid.com", "Unexpected outbound request");
  const req = new EventEmitter();
  req.setTimeout = () => req;
  req.destroy = (error) => req.emit("error", error);
  req.end = (body) => {
    if (options.path !== "/v3/mail/send") {
      const request = {
        method: options.method,
        path: options.path,
        body: body ? JSON.parse(body) : null,
      };
      setupRequests.push(request);
      let result;
      if (request.path === "/v3/verified_senders")
        result = {
          results: [
            {
              from_email: core.DEFAULT_SETTINGS.fromEmail,
              verified: true,
              address: "123 Verified Street",
              city: "Test City",
              country: "USA",
            },
          ],
        };
      else if (request.path.endsWith("/settings/all"))
        result = { max_allowed: 2, webhooks: providerHooks };
      else if (request.method === "POST") {
        const hook = { ...request.body, id: "weekly-hook" };
        providerHooks.push(hook);
        result = hook;
      } else if (request.path.includes("/signed/")) {
        assert.equal(request.method, "PATCH");
        providerHooks.find((h) => h.id === "weekly-hook").public_key = publicKeyBase64;
        result = { public_key: publicKeyBase64 };
      } else if (request.method === "PATCH") {
        Object.assign(
          providerHooks.find((h) => h.id === "weekly-hook"),
          request.body,
        );
        result = {};
      } else throw new Error("Unexpected setup request");
      queueMicrotask(() => {
        const res = new EventEmitter();
        res.statusCode = setupMode;
        callback(res);
        res.emit("data", Buffer.from(JSON.stringify(result)));
        res.emit("end");
      });
      return;
    }
    sent.push(JSON.parse(body));
    queueMicrotask(async () => {
      if (providerBeforeResponse) await providerBeforeResponse(sent.at(-1));
      if (providerMode === "unknown") {
        req.emit("error", new Error("Simulated ambiguous timeout"));
        return;
      }
      const res = new EventEmitter();
      res.headers = { "x-message-id": "test-provider-id" };
      res.statusCode = providerMode;
      res.resume = () => {};
      callback(res);
      res.emit("end");
    });
  };
  return req;
});
mock.method(require("firebase-admin/functions"), "getFunctions", () => ({
  taskQueue: () => ({
    enqueue: async (job) => {
      queued.push(job);
    },
  }),
}));
const api = require("../lib/index.js");
const admin = require("firebase-admin");
const db = admin.firestore();
const core = require("../lib/weekly-email-core.js");
const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const publicKeyBase64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
let reader, adminContext, readerContext, readerToken, adminToken;
async function login(email) {
  const r = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=local-test`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "test-password-only", returnSecureToken: true }),
    },
  );
  assert.equal(r.status, 200);
  return (await r.json()).idToken;
}
async function user(uid, email, isAdmin = false) {
  await admin
    .auth()
    .createUser({ uid, email, emailVerified: true, password: "test-password-only" });
  await db.doc(`users/${uid}`).set({
    userId: uid,
    firstName: uid,
    lastName: "Test",
    email,
    ...(isAdmin ? { role: "admin" } : {}),
  });
  return { auth: { uid, token: { email, email_verified: true } } };
}
function response() {
  return {
    code: 200,
    body: "",
    status(code) {
      this.code = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
    set() {
      return this;
    },
    type() {
      return this;
    },
  };
}
async function eventWebhook(events, valid = true) {
  const rawBody = Buffer.from(JSON.stringify(events));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = valid
    ? crypto
        .sign("sha256", Buffer.concat([Buffer.from(timestamp), rawBody]), privateKey)
        .toString("base64")
    : "invalid";
  const req = {
    method: "POST",
    rawBody,
    body: events,
    get: (name) => (name.includes("Timestamp") ? timestamp : signature),
  };
  const res = response();
  await api.weeklyEmailEvents(req, res);
  return res;
}
async function stage(edition, feature, id = edition.id) {
  await db.doc(`weeklyEmailEditions/${id}`).set({
    ...edition,
    id,
    scheduledAt: Date.now() - 1000,
    status: "locked",
    featureId: feature.id,
    feature,
    copy: core.defaultCopy(feature),
    audienceFrozen: false,
    error: "",
    counts: {},
    revision: 1,
  });
}
async function rest(path, token, method = "GET", fields) {
  return fetch(
    `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/demo-rocket-weekly/databases/(default)/documents/${path}`,
    {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
      ...(fields ? { body: JSON.stringify({ fields }) } : {}),
    },
  );
}
function profileFields(uid, extra = {}) {
  return {
    userId: { stringValue: uid },
    firstName: { stringValue: uid },
    lastName: { stringValue: "Test" },
    email: { stringValue: `${uid}@example.test` },
    ...extra,
  };
}

test("weekly email end-to-end lifecycle in isolated emulators", async (t) => {
  await fetch(
    `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-rocket-weekly/databases/(default)/documents`,
    { method: "DELETE" },
  );
  await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/emulator/v1/projects/demo-rocket-weekly/accounts`,
    { method: "DELETE" },
  );
  adminContext = await user("weekly-admin", "weekly-admin@example.test", true);
  readerContext = await user("weekly-reader", "weekly-reader@example.test");
  reader = readerContext.auth.uid;
  readerToken = await login("weekly-reader@example.test");
  adminToken = await login("weekly-admin@example.test");
  for (let i = 0; i < 6; i++)
    await db.doc(`prompts/weekly-prompt-${i}`).set({
      title: `Weekly planning example ${i}`,
      imageUrl: `https://images.example.test/prompt-${i}.png`,
      tag: `topic-${i}`,
      content:
        "Act as my planning partner. Ask me for my goals and unfinished work. Then return a list of three priorities and one first step for each. Ask clarifying questions instead of inventing missing details.",
      authorId: "weekly-admin",
      createdAt: admin.firestore.Timestamp.now(),
      launchGpt: i,
    });
  for (const [id, flags] of [
    ["private", { isPrivate: true }],
    ["hidden", { isInvisible: true }],
    ["organization", { organizationId: "team" }],
  ])
    await db.doc(`prompts/${id}`).set({
      title: "Excluded resource",
      content:
        "Ask me to create a useful list of tasks with enough context to produce a clear result and output. ".repeat(
          3,
        ),
      authorId: "weekly-admin",
      ...flags,
    });
  await db.doc("collections/weekly-kit").set({
    name: "Workflow kit",
    heroImageUrl: "https://images.example.test/collection.png",
    tag: "work",
    promptIds: ["weekly-prompt-0", "weekly-prompt-1", "weekly-prompt-2", "private"],
    authorId: "weekly-admin",
    createdAt: admin.firestore.Timestamp.now(),
  });
  let workspace;
  await t.test("workspace requires an admin; manual templates still load", async () => {
    await assert.rejects(api.getWeeklyEmailWorkspace.run({}, readerContext), /Only administrators/);
    workspace = await api.getWeeklyEmailWorkspace.run({}, adminContext);
    assert.equal(workspace.settings.enabled, false);
    assert.equal(workspace.audience.eligible, 0);
    assert.equal(workspace.editions.length, 4);
    assert.equal(new Set(workspace.editions.map((e) => e.featureId)).size, 4);
    assert.ok(
      workspace.features.every((f) => !["private", "hidden", "organization"].includes(f.id)),
    );
    assert.equal(workspace.features.find((f) => f.id === "weekly-kit").promptIds.length, 3);
    assert.deepEqual((await api.getBulkEmailTemplates.run({}, adminContext)).templates, []);
  });
  await t.test("unchanged refreshes preserve versions for concurrent editors", async () => {
    const first = await api.getWeeklyEmailWorkspace.run({}, adminContext);
    const second = await api.getWeeklyEmailWorkspace.run({}, adminContext);
    assert.deepEqual(
      second.editions.map((e) => [e.id, e.revision]),
      first.editions.map((e) => [e.id, e.revision]),
    );
  });
  await t.test("profile rules preserve normal updates and prevent role escalation", async () => {
    let r = await rest(
      `users/${reader}`,
      readerToken,
      "PATCH",
      profileFields(reader, { username: { stringValue: "reader-name" } }),
    );
    assert.equal(r.status, 200, await r.text());
    r = await rest(
      `users/${reader}`,
      readerToken,
      "PATCH",
      profileFields(reader, { role: { stringValue: "admin" } }),
    );
    assert.equal(r.status, 403);
    r = await rest("users/weekly-admin", readerToken, "PATCH", profileFields("weekly-admin"));
    assert.equal(r.status, 403);
    r = await rest(
      "users/client-created",
      readerToken,
      "PATCH",
      profileFields("client-created", { admin: { booleanValue: true } }),
    );
    assert.equal(r.status, 403);
  });
  await t.test(
    "all weekly documents and subcollections deny direct reads/writes, including admins",
    async () => {
      await db
        .doc("weeklyEmailEditions/private-fixture/recipients/r")
        .set({ email: "private@example.test" });
      for (const path of [
        "weeklyEmailSettings/default",
        "weeklyEmailEditions/private-fixture/recipients/r",
        "weeklyEmailSubscribers/s",
        "weeklyEmailSuppressions/h",
        "weeklyEmailTokens/t",
        "weeklyEmailEvents/e",
        "weeklyEmailMetrics/p",
        "weeklyEmailTests/t",
      ]) {
        for (const token of [undefined, readerToken, adminToken]) {
          let r = await rest(path, token);
          assert.equal(r.status, 403, path);
          r = await rest(path, token, "PATCH", { enabled: { booleanValue: true } });
          assert.equal(r.status, 403, path);
        }
      }
      await db.doc("weeklyEmailEditions/private-fixture").delete();
    },
  );
  await t.test(
    "explicit subscription creates permission and updates audience; unsubscribe is honored",
    async () => {
      await api.setWeeklyEmailPreference.run({ subscribed: true }, readerContext);
      assert.equal((await api.getWeeklyEmailPreference.run({}, readerContext)).subscribed, true);
      assert.equal((await api.getWeeklyEmailWorkspace.run({}, adminContext)).audience.eligible, 1);
      await api.setWeeklyEmailPreference.run({ subscribed: false }, readerContext);
      assert.equal((await api.getWeeklyEmailWorkspace.run({}, adminContext)).audience.eligible, 0);
      await api.setWeeklyEmailPreference.run({ subscribed: true }, readerContext);
    },
  );
  await t.test("global marketing opt-outs remain authoritative over weekly consent", async () => {
    await db.doc(`users/${reader}`).update({ "preferences.marketingEmails": false });
    assert.equal((await api.getWeeklyEmailWorkspace.run({}, adminContext)).audience.eligible, 0);
    await db
      .doc(`users/${reader}`)
      .update({ "preferences.marketingEmails": admin.firestore.FieldValue.delete() });
    assert.equal((await api.getWeeklyEmailWorkspace.run({}, adminContext)).audience.eligible, 1);
  });
  await t.test("activation refuses incomplete setup", async () => {
    await assert.rejects(
      api.saveWeeklyEmailSettings.run(
        { settings: { ...workspace.settings, enabled: true } },
        adminContext,
      ),
      /Complete these steps/,
    );
  });
  await t.test("test sends require saved sender settings before contacting SendGrid", async () => {
    const count = sent.length;
    await assert.rejects(
      api.testWeeklyEmail.run(
        { editionId: workspace.editions[0].id, email: "weekly-admin@example.test" },
        adminContext,
      ),
      /Save sender settings/,
    );
    assert.equal(sent.length, count);
  });
  await t.test(
    "guided setup is admin-only, imports verified sender details, and preserves unrelated webhooks",
    async () => {
      await assert.rejects(
        api.configureWeeklyEmailProvider.run({ settings: workspace.settings }, readerContext),
        /Only administrators/,
      );
      await api.configureWeeklyEmailProvider.run({ settings: workspace.settings }, adminContext);
      const saved = (await db.doc("weeklyEmailSettings/default").get()).data();
      assert.equal(saved.enabled, false);
      assert.equal(saved.postalAddress, "123 Verified Street\nTest City\nUSA");
      assert.equal(saved.senderName, workspace.settings.senderName);
      assert.equal(saved.webhookPublicKey, publicKeyBase64);
      assert.equal(providerHooks.length, 2);
      assert.deepEqual(providerHooks[0], {
        id: "other-hook",
        url: "https://other.example.test/events",
        enabled: true,
      });
      assert.equal(providerHooks[1].enabled, true);
      const before = setupRequests.length;
      await assert.rejects(
        api.configureWeeklyEmailProvider.run({ settings: workspace.settings }, adminContext),
        /changed/,
      );
      assert.equal(setupRequests.length, before, "stale edits must not mutate provider settings");
      const updated = await api.getWeeklyEmailWorkspace.run({}, adminContext);
      await api.configureWeeklyEmailProvider.run({ settings: updated.settings }, adminContext);
      assert.equal(providerHooks.length, 2, "reconnect reuses only the exact endpoint");
      assert.equal(
        setupRequests.filter((r) => r.path.includes("/signed/")).length,
        1,
        "existing signing keys are preserved",
      );
      setupMode = 403;
      const latest = await api.getWeeklyEmailWorkspace.run({}, adminContext);
      await assert.rejects(
        api.configureWeeklyEmailProvider.run({ settings: latest.settings }, adminContext),
        /denied setup access/,
      );
      setupMode = 200;
    },
  );
  await t.test(
    "saved admin override is scoped and stale revisions cannot overwrite it",
    async () => {
      const edition = workspace.editions[1];
      const feature = workspace.features.find((f) => f.type === "collection");
      await api.saveWeeklyEmailEdition.run(
        {
          editionId: edition.id,
          revision: edition.revision,
          action: "save",
          type: "collection",
          source: "manual",
          featureId: feature.id,
          copy: core.defaultCopy(feature),
        },
        adminContext,
      );
      assert.equal(
        (await db.doc(`weeklyEmailEditions/${edition.id}`).get()).get("source"),
        "manual",
      );
      assert.equal(
        (await db.doc(`weeklyEmailEditions/${workspace.editions[0].id}`).get()).get("source"),
        "auto",
      );
      await assert.rejects(
        api.saveWeeklyEmailEdition.run(
          { editionId: edition.id, revision: edition.revision, action: "skip" },
          adminContext,
        ),
        /changed/,
      );
    },
  );
  await t.test(
    "preview uses canonical escaped HTML; test sends use only the test recipient",
    async () => {
      const current = await api.getWeeklyEmailWorkspace.run({}, adminContext);
      await api.saveWeeklyEmailSettings.run(
        {
          settings: {
            ...current.settings,
            postalAddress: "123 Test Street",
            webhookPublicKey: publicKeyBase64,
          },
        },
        adminContext,
      );
      const edition = current.editions[0];
      const preview = await api.previewWeeklyEmail.run(
        {
          editionId: edition.id,
          copy: { ...edition.copy, introduction: "<script>alert(1)</script>" },
          hasPrompts: false,
        },
        adminContext,
      );
      assert.match(preview.html, /&lt;script&gt;/);
      assert.match(preview.html, /Create your first prompt/);
      assert.match(preview.html, /rocket-logo.png/);
      assert.match(preview.html, /images.example.test\/prompt-/);
      assert.ok(edition.feature.imageUrl);
      assert.equal(
        current.features.find((f) => f.id === "weekly-kit").imageUrl,
        "https://images.example.test/collection.png",
      );
      const before = sent.length;
      await api.testWeeklyEmail.run(
        { editionId: edition.id, email: "weekly-admin@example.test" },
        adminContext,
      );
      assert.equal(sent.length, before + 1);
      assert.equal(sent.at(-1).personalizations[0].to[0].email, "weekly-admin@example.test");
      assert.match(sent.at(-1).subject, /^\[TEST\]/);
      assert.match(
        sent.at(-1).content.find((c) => c.type === "text/html").value,
        /images.example.test\/prompt-/,
      );
      assert.equal(
        (await db.doc(`weeklyEmailEditions/${edition.id}`).get()).get("status"),
        "ready",
      );
      const testId = sent.at(-1).personalizations[0].custom_args.weeklyTestId;
      assert.equal(
        (
          await eventWebhook(
            [{ weeklyTestId: testId, email: "weekly-admin@example.test", event: "delivered" }],
            false,
          )
        ).code,
        401,
      );
      assert.equal(
        (
          await eventWebhook([
            { weeklyTestId: testId, email: "weekly-admin@example.test", event: "delivered" },
          ])
        ).code,
        200,
      );
      workspace = await api.getWeeklyEmailWorkspace.run({}, adminContext);
      await api.saveWeeklyEmailSettings.run(
        { settings: { ...workspace.settings, enabled: true } },
        adminContext,
      );
      assert.equal((await db.doc("weeklyEmailSettings/default").get()).get("enabled"), true);
    },
  );
  await t.test("skip/restore and per-edition rescheduling preserve other weeks", async () => {
    const current = await api.getWeeklyEmailWorkspace.run({}, adminContext);
    const e = current.editions[3];
    await api.saveWeeklyEmailEdition.run(
      { editionId: e.id, revision: e.revision, action: "skip" },
      adminContext,
    );
    let saved = await db.doc(`weeklyEmailEditions/${e.id}`).get();
    assert.equal(saved.get("status"), "skipped");
    await api.saveWeeklyEmailEdition.run(
      {
        editionId: e.id,
        revision: saved.get("revision"),
        action: "restore",
        type: e.type,
        source: e.source,
        featureId: e.featureId,
      },
      adminContext,
    );
    saved = await saved.ref.get();
    const newTime = saved.get("scheduledAt") + 3600000;
    await api.saveWeeklyEmailEdition.run(
      {
        editionId: e.id,
        revision: saved.get("revision"),
        action: "reschedule",
        scheduledAt: newTime,
      },
      adminContext,
    );
    assert.equal((await saved.ref.get()).get("scheduledAt"), newTime);
  });
  await t.test("pausing preserves custom edition dates and manual feature types", async () => {
    let current = await api.getWeeklyEmailWorkspace.run({}, adminContext);
    const custom = current.editions[3];
    const customTime = custom.scheduledAt;
    await api.saveWeeklyEmailSettings.run(
      { settings: { ...current.settings, enabled: false } },
      adminContext,
    );
    assert.equal(
      (await db.doc(`weeklyEmailEditions/${custom.id}`).get()).get("scheduledAt"),
      customTime,
    );
    current = await api.getWeeklyEmailWorkspace.run({}, adminContext);
    await api.saveWeeklyEmailSettings.run(
      { settings: { ...current.settings, enabled: true } },
      adminContext,
    );
    assert.equal(
      (await db.doc(`weeklyEmailEditions/${current.editions[1].id}`).get()).get("type"),
      "collection",
    );
  });
  await t.test("locked editions require a pause and reschedule before editing", async () => {
    let current = await api.getWeeklyEmailWorkspace.run({}, adminContext);
    const e = current.editions[3];
    await db
      .doc(`weeklyEmailEditions/${e.id}`)
      .update({ status: "locked", scheduledAt: Date.now() + 10 * 60000 });
    let saved = await db.doc(`weeklyEmailEditions/${e.id}`).get();
    await assert.rejects(
      api.saveWeeklyEmailEdition.run(
        { editionId: e.id, revision: saved.get("revision"), action: "save", copy: e.copy },
        adminContext,
      ),
      /locked/,
    );
    await api.saveWeeklyEmailEdition.run(
      { editionId: e.id, revision: saved.get("revision"), action: "reopen" },
      adminContext,
    );
    assert.equal((await db.doc("weeklyEmailSettings/default").get()).get("enabled"), false);
    saved = await saved.ref.get();
    await api.saveWeeklyEmailEdition.run(
      {
        editionId: e.id,
        revision: saved.get("revision"),
        action: "reschedule",
        scheduledAt: Date.now() + 86400000,
      },
      adminContext,
    );
    current = await api.getWeeklyEmailWorkspace.run({}, adminContext);
    await api.saveWeeklyEmailSettings.run(
      { settings: { ...current.settings, enabled: true } },
      adminContext,
    );
  });
  const feature = (await api.getWeeklyEmailWorkspace.run({}, adminContext)).features.find(
    (f) => f.type === "prompt",
  );
  await t.test(
    "queued delivery submits each recipient once across repeated worker calls",
    async () => {
      const e = workspace.editions[0];
      await stage(e, feature);
      const before = sent.length;
      await api.deliverWeeklyEmail.run({ data: { editionId: e.id } });
      await api.deliverWeeklyEmail.run({ data: { editionId: e.id } });
      assert.equal(sent.length, before + 1);
      const saved = await db.doc(`weeklyEmailEditions/${e.id}`).get();
      assert.equal(saved.get("counts").accepted, 1);
      assert.equal(saved.get("counts").delivered, 0);
      assert.equal(saved.get("status"), "sent");
      assert.equal(sent.at(-1).headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
      const args = sent.at(-1).personalizations[0].custom_args;
      const event = {
        ...args,
        email: "weekly-reader@example.test",
        event: "delivered",
        sg_event_id: "delivered-once",
      };
      assert.equal((await eventWebhook([event, event])).code, 200);
      assert.equal((await saved.ref.get()).get("counts").delivered, 1);
    },
  );
  await t.test("one-click GET does not unsubscribe, while POST does", async () => {
    const token = sent.at(-1).headers["List-Unsubscribe"].match(/token=([a-f0-9]+)/)[1];
    const r = response();
    await api.unsubscribeWeeklyEmail({ method: "GET", query: { token } }, r);
    assert.equal((await api.getWeeklyEmailPreference.run({}, readerContext)).subscribed, true);
    const post = response();
    await api.unsubscribeWeeklyEmail({ method: "POST", query: { token } }, post);
    assert.equal(post.code, 200);
    assert.equal((await api.getWeeklyEmailPreference.run({}, readerContext)).subscribed, false);
    await api.setWeeklyEmailPreference.run({ subscribed: true }, readerContext);
  });
  await t.test("an old unsubscribe token cannot disable a changed email address", async () => {
    const token = sent.at(-1).headers["List-Unsubscribe"].match(/token=([a-f0-9]+)/)[1];
    await admin
      .auth()
      .updateUser(reader, { email: "changed-reader@example.test", emailVerified: true });
    await api.setWeeklyEmailPreference.run({ subscribed: true }, readerContext);
    const post = response();
    await api.unsubscribeWeeklyEmail({ method: "POST", query: { token } }, post);
    assert.equal((await api.getWeeklyEmailPreference.run({}, readerContext)).subscribed, true);
    await admin
      .auth()
      .updateUser(reader, { email: "weekly-reader@example.test", emailVerified: true });
    await api.setWeeklyEmailPreference.run({ subscribed: true }, readerContext);
  });
  await t.test(
    "signed-in actions are deduplicated and checked against delivered editions",
    async () => {
      const e = workspace.editions[0];
      const payload = { editionId: e.id, promptId: feature.id, action: "copy" };
      assert.equal((await api.recordWeeklyEmailAction.run(payload, readerContext)).recorded, true);
      assert.equal((await api.recordWeeklyEmailAction.run(payload, readerContext)).recorded, false);
      assert.equal(
        (await api.recordWeeklyEmailAction.run({ ...payload, promptId: "private" }, readerContext))
          .recorded,
        false,
      );
    },
  );
  await t.test("ambiguous provider outcomes are held and never automatically resent", async () => {
    const e = workspace.editions[1];
    await stage(e, feature);
    providerMode = "unknown";
    const before = sent.length;
    await api.deliverWeeklyEmail.run({ data: { editionId: e.id } });
    await api.deliverWeeklyEmail.run({ data: { editionId: e.id } });
    assert.equal(sent.length, before + 1);
    const saved = await db.doc(`weeklyEmailEditions/${e.id}`).get();
    assert.equal(saved.get("counts").unknown, 1);
    assert.equal(saved.get("status"), "needs-attention");
    await assert.rejects(
      api.saveWeeklyEmailEdition.run(
        { editionId: e.id, revision: saved.get("revision"), action: "retry" },
        adminContext,
      ),
      /no confirmed retryable/,
    );
  });
  await t.test("an early delivery webhook wins over a later provider timeout", async () => {
    const id = "early-event-race";
    await stage(workspace.editions[0], feature, id);
    providerMode = "unknown";
    providerBeforeResponse = async (payload) => {
      const args = payload.personalizations[0].custom_args;
      const response = await eventWebhook([
        {
          ...args,
          email: "weekly-reader@example.test",
          event: "delivered",
          sg_event_id: "early-race-event",
        },
      ]);
      assert.equal(response.code, 200);
    };
    await api.deliverWeeklyEmail.run({ data: { editionId: id } });
    providerBeforeResponse = null;
    const result = await db.doc(`weeklyEmailEditions/${id}`).get();
    assert.equal(result.get("counts").accepted, 1);
    assert.equal(result.get("counts").delivered, 1);
    assert.equal(result.get("counts").unknown, 0);
    assert.equal(result.get("status"), "sent");
  });
  await t.test(
    "confirmed rate-limit rejection can retry without resending accepted recipients",
    async () => {
      const e = workspace.editions[2];
      await stage(e, feature);
      providerMode = 429;
      await api.deliverWeeklyEmail.run({ data: { editionId: e.id } });
      const saved = await db.doc(`weeklyEmailEditions/${e.id}`).get();
      assert.equal(saved.get("counts").failed, 1);
      await api.saveWeeklyEmailEdition.run(
        { editionId: e.id, revision: saved.get("revision"), action: "retry" },
        adminContext,
      );
      providerMode = 202;
      await api.deliverWeeklyEmail.run({ data: { editionId: e.id } });
      assert.equal((await saved.ref.get()).get("counts").accepted, 1);
      const job = (await saved.ref.collection("recipients").get()).docs[0];
      assert.equal(job.get("attempts"), 2);
    },
  );
  await t.test("paused automation and private feature changes stop new submissions", async () => {
    const e = workspace.editions[3];
    await stage(e, feature);
    const before = sent.length;
    await db.doc("weeklyEmailSettings/default").update({ enabled: false });
    await api.deliverWeeklyEmail.run({ data: { editionId: e.id } });
    assert.equal(sent.length, before);
    await db.doc("weeklyEmailSettings/default").update({ enabled: true });
    await db.doc(`prompts/${feature.id}`).update({ isPrivate: true });
    await api.deliverWeeklyEmail.run({ data: { editionId: e.id } });
    assert.equal(sent.length, before);
    assert.equal((await db.doc(`weeklyEmailEditions/${e.id}`).get()).get("status"), "held");
    await db.doc(`prompts/${feature.id}`).update({ isPrivate: false });
  });
  await t.test("scheduler skips missed windows instead of sending retrospectively", async () => {
    const e = workspace.editions[3];
    await db
      .doc(`weeklyEmailEditions/${e.id}`)
      .update({ scheduledAt: Date.now() - 2 * 3600000, status: "ready" });
    await api.weeklyEmailScheduler.run({});
    assert.equal((await db.doc(`weeklyEmailEditions/${e.id}`).get()).get("status"), "missed");
  });
  await t.test(
    "all-users can activate and deliver without separate opt-ins, with opt-outs and account exclusions preserved",
    async () => {
      await user("not-verified", "unverified@example.test");
      await admin.auth().updateUser("not-verified", { emailVerified: false });
      await user("disabled-account", "disabled@example.test");
      await admin.auth().updateUser("disabled-account", { disabled: true });
      await user("marketing-opt-out", "optout@example.test");
      await db.doc("users/marketing-opt-out").update({ emailMarketingOptOut: true });
      await admin
        .auth()
        .createUser({ uid: "no-profile", email: "no-profile@example.test", emailVerified: true });
      let current = await api.getWeeklyEmailWorkspace.run({}, adminContext);
      await assert.rejects(
        api.saveWeeklyEmailSettings.run(
          { settings: { ...current.settings, audienceMode: "all-users" } },
          adminContext,
        ),
        /Pause automation/,
      );
      await api.saveWeeklyEmailSettings.run(
        { settings: { ...current.settings, enabled: false } },
        adminContext,
      );
      current = await api.getWeeklyEmailWorkspace.run({}, adminContext);
      await api.saveWeeklyEmailSettings.run(
        { settings: { ...current.settings, audienceMode: "all-users" } },
        adminContext,
      );
      current = await api.getWeeklyEmailWorkspace.run({}, adminContext);
      assert.equal(current.audience.eligible, 2);
      assert.equal(current.audience.allUsersEligible, 2);
      assert.equal(current.audience.subscriberEligible, 1);
      assert.equal((await api.getWeeklyEmailPreference.run({}, adminContext)).subscribed, true);
      assert.equal(
        (await db.doc("weeklyEmailSubscribers/weekly-admin").get()).exists,
        false,
        "audience policy does not forge a consent record",
      );
      await api.saveWeeklyEmailSettings.run(
        { settings: { ...current.settings, enabled: true } },
        adminContext,
      );
      providerMode = 202;
      const id = "all-users-test";
      await stage(workspace.editions[0], feature, id);
      const before = sent.length;
      await api.deliverWeeklyEmail.run({ data: { editionId: id } });
      await api.deliverWeeklyEmail.run({ data: { editionId: id } });
      const messages = sent.slice(before);
      assert.equal(messages.length, 2);
      assert.deepEqual(
        new Set(messages.map((m) => m.personalizations[0].to[0].email)),
        new Set(["weekly-admin@example.test", "weekly-reader@example.test"]),
      );
      assert.equal(
        (await db.doc(`weeklyEmailEditions/${id}`).get()).get("audienceMode"),
        "all-users",
      );
      const adminMessage = messages.find(
        (m) => m.personalizations[0].to[0].email === "weekly-admin@example.test",
      );
      const token = adminMessage.headers["List-Unsubscribe"].match(/token=([a-f0-9]+)/)[1];
      assert.equal((await api.getWeeklyEmailPreference.run({ token }, {})).subscribed, true);
      const result = response();
      await api.unsubscribeWeeklyEmail({ method: "POST", query: { token } }, result);
      assert.equal(result.code, 200);
      assert.equal((await api.getWeeklyEmailPreference.run({}, adminContext)).subscribed, false);
      assert.equal((await api.getWeeklyEmailWorkspace.run({}, adminContext)).audience.eligible, 1);
      await stage(workspace.editions[0], feature, "all-users-after-unsubscribe");
      const afterUnsubscribe = sent.length;
      await api.deliverWeeklyEmail.run({ data: { editionId: "all-users-after-unsubscribe" } });
      assert.equal(sent.length, afterUnsubscribe + 1);
      assert.equal(sent.at(-1).personalizations[0].to[0].email, "weekly-reader@example.test");
    },
  );
  await admin.app().delete();
  mock.restoreAll();
});
