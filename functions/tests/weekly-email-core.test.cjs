const { test } = require("node:test");
const assert = require("node:assert/strict");
const core = require("../lib/weekly-email-core.js");
const settings = { ...core.DEFAULT_SETTINGS };
const feature = {
  id: "prompt1",
  type: "prompt",
  title: "Plan your week",
  tag: "Productivity",
  description: "",
  author: "A Creator",
  content:
    "Act as my planning partner. Ask me for my unfinished tasks, what matters most, and my available time. Then return a list of three priorities, first steps, and a realistic plan. Ask questions if details are missing.",
  url: "https://rocketprompt.io/prompt/prompt1",
  promptIds: ["prompt1"],
  prompts: [],
  score: 0,
  reasons: [],
  automaticEligible: false,
  updatedAt: Date.parse("2026-11-29"),
};

test("defaults are paused at Friday 1pm Pacific", () => {
  assert.equal(settings.enabled, false);
  assert.equal(settings.dayOfWeek, 5);
  assert.equal(settings.time, "13:00");
  assert.equal(settings.timezone, "America/Los_Angeles");
});
test("computes Friday in winter and summer using the named timezone", () => {
  assert.equal(
    new Date(core.sendTimeForWeek("2026-11-30", settings)).toISOString(),
    "2026-12-04T21:00:00.000Z",
  );
  assert.equal(
    new Date(core.sendTimeForWeek("2026-06-01", settings)).toISOString(),
    "2026-06-05T20:00:00.000Z",
  );
});
test("resolves missing DST times to the first valid minute", () => {
  assert.equal(
    new Date(core.localTimeToUtc("2026-03-08", "02:30", settings.timezone)).toISOString(),
    "2026-03-08T10:00:00.000Z",
  );
});
test("uses the first occurrence of repeated DST times", () => {
  assert.equal(
    new Date(core.localTimeToUtc("2026-11-01", "01:30", settings.timezone)).toISOString(),
    "2026-11-01T08:30:00.000Z",
  );
});
test("creates four future slots and never schedules a past occurrence", () => {
  const slots = core.upcomingSlots(new Date("2026-12-04T21:00:01Z"), settings);
  assert.equal(slots.length, 4);
  assert.equal(slots[0].id, "2026-12-07");
  assert.ok(slots.every((s) => s.scheduledAt > Date.parse("2026-12-04T21:00:01Z")));
});
test("week boundaries use the configured local date", () => {
  assert.equal(core.weekKey(new Date("2026-12-07T02:00Z"), settings.timezone), "2026-11-30");
});
test("validates time, timezone, feature type and email header injection", () => {
  for (const invalid of [
    { time: "25:00" },
    { timezone: "Not/AZone" },
    { defaultType: "html" },
    { fromEmail: "a@example.com\nBcc:x@y.com" },
    { dayOfWeek: 1.5 },
  ])
    assert.throws(() => core.validateSettings({ ...settings, ...invalid }));
  assert.deepEqual(core.validateSettings(settings), settings);
});
test("public eligibility excludes hidden, private and organization resources", () => {
  assert.ok(core.isPublicFeature({}));
  for (const privateData of [{ isPrivate: true }, { isInvisible: true }, { organizationId: "org" }])
    assert.equal(core.isPublicFeature(privateData), false);
});
test("engagement removes imported baselines and clamps negative counts", () => {
  assert.equal(
    core.adjustedEngagement({
      launchGpt: 100,
      initialLaunchGpt: 100,
      launchRocket: 20,
      initialLaunchRocket: 15,
      likes: 10,
      initialLikes: 30,
    }),
    5,
  );
});
test("quality rules permit complete prompts and reject image-only/short content", () => {
  assert.equal(core.qualityPoints(feature.content), 40);
  assert.ok(core.qualityPoints("An image") < 32);
});
test("cooldown applies to featured prompts and collections containing one", () => {
  const ranked = core.rankFeature(feature, 50, ["prompt:prompt1"], [], Date.now());
  assert.equal(ranked.automaticEligible, false);
  const collection = {
    ...feature,
    type: "collection",
    id: "c",
    prompts: [feature, feature, feature],
  };
  assert.equal(
    core.rankFeature(collection, 50, ["prompt:prompt1"], [], Date.now()).automaticEligible,
    false,
  );
});
test("fresh complete prompts can qualify without any engagement", () => {
  assert.equal(
    core.rankFeature(feature, 0, [], [], feature.updatedAt + core.DAY).automaticEligible,
    true,
  );
});
test("selection is deterministic and type-specific", () => {
  const candidates = ["b", "a"].map((id) => ({
    ...feature,
    id,
    automaticEligible: true,
    score: 70,
  }));
  assert.equal(core.chooseFeature(candidates, "prompt").id, "a");
  assert.equal(core.chooseFeature(candidates, "collection"), null);
});
test("collection selection requires at least three usable prompts", () => {
  const f = { ...feature, type: "collection", prompts: [feature] };
  assert.equal(core.rankFeature(f, 0, [], [], Date.now()).automaticEligible, false);
});
test("only unsent editions more than 15 minutes away are editable", () => {
  const now = Date.now();
  assert.equal(
    core.canEditEdition({ status: "ready", scheduledAt: now + 16 * core.MINUTE }, now),
    true,
  );
  for (const status of ["locked", "sending", "sent", "needs-attention"])
    assert.equal(core.canEditEdition({ status, scheduledAt: now + core.DAY }, now), false);
  assert.equal(
    core.canEditEdition({ status: "ready", scheduledAt: now + 15 * core.MINUTE }, now),
    false,
  );
});
test("copy validation rejects empty fields and subject header injection", () => {
  const copy = core.defaultCopy(feature);
  assert.equal(core.validateCopy(copy).challenge, copy.challenge);
  assert.throws(() => core.validateCopy({ ...copy, subject: "\nBcc: a@b.com" }));
  assert.throws(() => core.validateCopy({ ...copy, preheader: "" }));
});
function render(overrides = {}) {
  return core.renderWeeklyEmail({
    feature,
    copy: core.defaultCopy(feature),
    settings: { ...settings, postalAddress: "123 Real Street\nCity, ST" },
    editionId: "2026-11-30",
    scheduledAt: Date.parse("2026-12-04T21:00Z"),
    firstName: "Alex",
    hasPrompts: true,
    unsubscribeUrl: "https://rocketprompt.io/email-preferences?token=abc",
    ...overrides,
  });
}
test("renderer uses real links, inline styling, plain text URLs, and no scripts", () => {
  const r = render();
  assert.match(r.html, /style=/);
  assert.match(r.html, /Try this prompt/);
  assert.match(r.text, /https:\/\/rocketprompt.io\/prompt\/prompt1\?utm_source/);
  assert.match(r.html, /List|Unsubscribe/);
  assert.doesNotMatch(r.html, /<script|<form|<button|<iframe/);
});
test("renderer escapes all user-controlled content", () => {
  const r = render({
    feature: {
      ...feature,
      title: "<script>alert(1)</script>",
      author: "<img src=x onerror=boom>",
      content: "<svg onload=boom>",
    },
    firstName: "<Alex>",
  });
  assert.doesNotMatch(r.html, /<script>|<img src=x|<svg/);
  assert.match(r.html, /&lt;script&gt;/);
  assert.match(r.html, /Hello &lt;Alex&gt;/);
});
test("new readers get a first-prompt invitation and remix attribution", () => {
  const r = render({ hasPrompts: false });
  assert.match(r.html, /Create your first prompt/);
  assert.match(r.html, /remix=prompt1/);
  assert.match(r.html, /edition=2026-11-30/);
});
test("long prompts are labeled excerpts and have full-text destinations", () => {
  const r = render({ feature: { ...feature, content: "x".repeat(3000) } });
  assert.match(r.html, /Excerpt/);
  assert.match(r.text, /full prompt at the link/);
  assert.doesNotMatch(r.html, /x{2000}/);
});
test("collection emails include a starting prompt, workflow items, and a collection CTA", () => {
  const r = render({
    feature: {
      ...feature,
      type: "collection",
      prompts: [{ id: "p1", title: "Start here", content: "Ask me for context" }],
    },
  });
  assert.match(r.html, /Explore the collection/);
  assert.match(r.html, /Start with/);
  assert.match(r.html, /remix=p1/);
});
test("test email is visibly labeled and does not imply a subscription", () => {
  const r = render({ test: true });
  assert.match(r.subject, /^\[TEST\]/);
  assert.match(r.html, /Subscription preferences are unchanged/);
  assert.doesNotMatch(r.html, /You're subscribed/);
});

test("email includes the hosted logo and a linked feature image at original proportions", () => {
  const r = render({
    feature: { ...feature, imageUrl: "https://images.example.com/prompt.png?a=1&b=2" },
  });
  assert.match(
    r.html,
    /src="https:\/\/rocketprompt.io\/assets\/rocket-logo.png" alt="RocketPrompt"/,
  );
  assert.match(r.html, /src="https:\/\/images.example.com\/prompt.png\?a=1&amp;b=2"/);
  assert.match(r.html, /width="544" style="display:block;width:100%;max-width:544px;height:auto/);
  const collection = render({
    feature: { ...feature, type: "collection", imageUrl: "/assets/collection.png", prompts: [] },
  });
  assert.match(collection.html, /src="https:\/\/rocketprompt.io\/assets\/collection.png"/);
  assert.equal(
    (render().html.match(/<img /g) || []).length,
    1,
    "features without images still render with the logo",
  );
});
test("image URLs reject unsafe protocols, local hosts, credentials, and malformed values", () => {
  for (const imageUrl of [
    undefined,
    "",
    "not an image URL",
    "http://images.example.com/a.png",
    "javascript:alert(1)",
    "data:image/png;base64,xxx",
    "https://localhost/a.png",
    "https://127.0.0.1/a.png",
    "https://[::1]/a.png",
    "https://user:pass@example.com/a.png",
    "https://bad host/a.png",
  ]) {
    assert.equal(core.emailImageUrl(imageUrl), "");
    assert.equal(
      (render({ feature: { ...feature, imageUrl } }).html.match(/<img /g) || []).length,
      1,
    );
  }
});
test("activation checklist names each missing prerequisite and distinguishes test acceptance from signed events", () => {
  const incomplete = core.weeklySetupChecks(settings, {
    settingsSaved: false,
    sendgrid: true,
    lastTestAt: 0,
    lastWebhookAt: 0,
    eligible: 0,
  });
  assert.deepEqual(
    incomplete.filter((c) => !c.complete).map((c) => c.id),
    ["sender", "address", "webhook", "test", "event", "audience"],
  );
  const ready = core.weeklySetupChecks(
    { ...settings, postalAddress: "A real mailing address", webhookPublicKey: "configured" },
    { settingsSaved: true, sendgrid: true, lastTestAt: 1, lastWebhookAt: 0, eligible: 1 },
  );
  assert.deepEqual(
    ready.filter((c) => !c.complete).map((c) => c.id),
    ["event"],
  );
});

test("audience settings preserve the legacy subscriber default and reject unknown modes", () => {
  const legacy = { ...settings };
  delete legacy.audienceMode;
  assert.equal(core.validateSettings(legacy).audienceMode, "subscribers");
  assert.equal(
    core.validateSettings({ ...settings, audienceMode: "all-users" }).audienceMode,
    "all-users",
  );
  assert.throws(() =>
    core.validateSettings({ ...settings, audienceMode: "everyone-ignoring-opt-outs" }),
  );
});
test("all-users includes missing preferences while subscribers-only requires matching opt-in", () => {
  assert.equal(
    core.weeklyPreferenceAllows("all-users", "current-email", undefined, undefined),
    true,
  );
  assert.equal(
    core.weeklyPreferenceAllows("subscribers", "current-email", undefined, undefined),
    false,
  );
  assert.equal(
    core.weeklyPreferenceAllows(
      "subscribers",
      "current-email",
      { emailHash: "current-email", subscribed: true },
      undefined,
    ),
    true,
  );
  assert.equal(
    core.weeklyPreferenceAllows(
      "subscribers",
      "current-email",
      { emailHash: "old-email", subscribed: true },
      undefined,
    ),
    false,
  );
});
test("explicit unsubscribes and delivery suppressions win in both audience modes", () => {
  for (const mode of ["all-users", "subscribers"]) {
    assert.equal(
      core.weeklyPreferenceAllows(
        mode,
        "email",
        { emailHash: "email", subscribed: false },
        undefined,
      ),
      false,
    );
    for (const suppression of [{ weeklyUnsubscribed: true }, { bounce: true }, { complaint: true }])
      assert.equal(
        core.weeklyPreferenceAllows(
          mode,
          "email",
          { emailHash: "email", subscribed: true },
          suppression,
        ),
        false,
      );
  }
  assert.equal(
    core.weeklyPreferenceAllows(
      "all-users",
      "new-email",
      { emailHash: "old-email", subscribed: false },
      undefined,
    ),
    true,
    "an old email's unsubscribe cannot suppress a changed email address",
  );
});
